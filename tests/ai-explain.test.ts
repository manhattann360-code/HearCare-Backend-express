import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { connectDb, disconnectDb } from '../src/db';
import { createApp } from '../src/app';
import { seedDemo } from '../src/seeds/data';
import { User } from '../src/models';
import { setAiDocumentExtractorForTests, setAiGeneratorForTests } from '../src/services/ai';

const app = createApp();

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

async function createVerifiedUser(sub: string, phone: string) {
  const g = await request(app)
    .post('/api/v1/auth/google')
    .send({ idToken: `dev:${sub}:${sub}@gmail.com:Patient ${sub}`, role: 'client' });
  expect(g.status).toBe(200);
  const token = g.body.accessToken as string;

  const r1 = await request(app)
    .post('/api/v1/auth/phone/request-otp')
    .set('Authorization', `Bearer ${token}`)
    .send({ phone });
  expect(r1.status).toBe(200);

  const r2 = await request(app)
    .post('/api/v1/auth/phone/verify-otp')
    .set('Authorization', `Bearer ${token}`)
    .send({ phone, code: r1.body.devCode });
  expect(r2.status).toBe(200);
  return { token, userId: r2.body.user.id as string };
}

describe('Gemini AI Plain-Language Result & Report Explainer', () => {
  let user1: { token: string; userId: string };
  let user2: { token: string; userId: string };

  beforeAll(async () => {
    await connectDb('memory');
    await seedDemo();
    user1 = await createVerifiedUser('ai-user-1', '0714001122');
    user2 = await createVerifiedUser('ai-user-2', '0714003344');
  }, 120_000);

  afterEach(() => {
    setAiGeneratorForTests(null);
    setAiDocumentExtractorForTests(null);
  });

  afterAll(async () => {
    await disconnectDb();
  });

  it('explains a hearing screening result, caches separately for EN and SW, and enforces ownership', async () => {
    let calls = 0;
    setAiGeneratorForTests(async ({ lang, prompt }) => {
      calls += 1;
      // Verify no PII (name/email/phone) is leaked into the prompt
      expect(prompt).not.toContain('ai-user-1@gmail.com');
      expect(prompt).not.toContain('0714001122');
      return {
        headline: lang === 'sw' ? 'Matokeo yako yanaonyesha usikivu mzuri.' : 'Your screening looks within normal range.',
        whatItMeans:
          lang === 'sw'
            ? 'Sauti za mazungumzo ya kawaida zinasikika vizuri kwenye masikio yote mawili.'
            : 'Everyday speech sounds are within a comfortable range for both ears.',
        keyPoints: ['Point 1', 'Point 2'],
        questionsForDoctor: ['Question 1?', 'Question 2?', 'Question 3?'],
        nextSteps: 'Keep protecting your ears from loud noise and re-check annually.',
        urgentWarning: null,
      };
    });

    const evalRes = await request(app)
      .post('/api/v1/screening/evaluate')
      .set('Authorization', `Bearer ${user1.token}`)
      .send({ answers: [{ questionId: 'phone', answer: 'no' }] });
    expect(evalRes.status).toBe(200);
    const screeningId = evalRes.body.data.id as string;

    // 1. First EN call -> invokes Gemini and caches
    const en1 = await request(app)
      .post(`/api/v1/screening/${screeningId}/explain`)
      .set('Authorization', `Bearer ${user1.token}`)
      .set('Accept-Language', 'en')
      .send({});
    expect(en1.status).toBe(200);
    expect(en1.body.cached).toBe(false);
    expect(en1.body.data.language).toBe('en');
    expect(calls).toBe(1);

    // 2. Second EN call -> served from MongoDB cache (0 extra AI calls)
    const en2 = await request(app)
      .post(`/api/v1/screening/${screeningId}/explain`)
      .set('Authorization', `Bearer ${user1.token}`)
      .set('Accept-Language', 'en')
      .send({});
    expect(en2.status).toBe(200);
    expect(en2.body.cached).toBe(true);
    expect(calls).toBe(1);

    // 3. Switch to Swahili -> generates and caches SW separately
    const sw1 = await request(app)
      .post(`/api/v1/screening/${screeningId}/explain`)
      .set('Authorization', `Bearer ${user1.token}`)
      .set('Accept-Language', 'sw')
      .send({});
    expect(sw1.status).toBe(200);
    expect(sw1.body.cached).toBe(false);
    expect(sw1.body.data.language).toBe('sw');
    expect(calls).toBe(2);

    // 4. Another user cannot explain user1's screening
    const other = await request(app)
      .post(`/api/v1/screening/${screeningId}/explain`)
      .set('Authorization', `Bearer ${user2.token}`)
      .send({});
    expect(other.status).toBe(404);
  });

  it('explains an uploaded clinical report with its private image buffer and enforces the daily quota', async () => {
    let sawFile = false;
    setAiGeneratorForTests(async ({ hasFile }) => {
      sawFile = hasFile;
      return {
        headline: 'Summary of your uploaded audiogram.',
        whatItMeans: 'Your clinic report notes mild high-frequency hearing changes.',
        keyPoints: ['Follow-up recommended in 6 months'],
        questionsForDoctor: ['Do I need a hearing aid?', 'How should I protect my ears?'],
        nextSteps: 'Bring this report to your next audiologist appointment.',
        urgentWarning: null,
      };
    });

    const upload = await request(app)
      .post('/api/v1/me/clinical-records')
      .set('Authorization', `Bearer ${user1.token}`)
      .field('autoExtract', 'false')
      .field('category', 'audiogram')
      .field('title', 'Muhimbili Audiogram')
      .field('visitDate', '2026-12-01')
      .field('findingsNotes', 'Mild high-frequency drop at 4kHz')
      .attach('file', TINY_PNG, 'audiogram.png');
    expect(upload.status).toBe(201);
    const recId = upload.body.data.id as string;

    const exp = await request(app)
      .post(`/api/v1/me/clinical-records/${recId}/explain`)
      .set('Authorization', `Bearer ${user1.token}`)
      .send({});
    expect(exp.status).toBe(200);
    expect(exp.body.cached).toBe(false);
    expect(sawFile).toBe(true);

    // GET record now returns cached aiSummary.en
    const recDetail = await request(app)
      .get(`/api/v1/me/clinical-records/${recId}`)
      .set('Authorization', `Bearer ${user1.token}`);
    expect(recDetail.status).toBe(200);
    expect(recDetail.body.data.aiSummary?.en?.headline).toBe('Summary of your uploaded audiogram.');

    // Simulate daily quota reached -> uncached SW request blocked with 429, while cached EN still succeeds
    await User.updateOne({ _id: user1.userId }, { $set: { aiExplainCount: 10 } });

    const cachedStillOk = await request(app)
      .post(`/api/v1/me/clinical-records/${recId}/explain`)
      .set('Authorization', `Bearer ${user1.token}`)
      .set('Accept-Language', 'en')
      .send({});
    expect(cachedStillOk.status).toBe(200);
    expect(cachedStillOk.body.cached).toBe(true);

    const quotaBlocked = await request(app)
      .post(`/api/v1/me/clinical-records/${recId}/explain`)
      .set('Authorization', `Bearer ${user1.token}`)
      .set('Accept-Language', 'sw')
      .send({});
    expect(quotaBlocked.status).toBe(429);
    expect(quotaBlocked.body.error.code).toBe('AI_QUOTA_EXCEEDED');
  });

  it('auto-extracts clinic, specialist, dates, findings, plan, and plain-language summary on 1-tap file-only upload', async () => {
    await User.updateOne({ _id: user2.userId }, { $set: { aiExplainCount: 0 } });

    setAiDocumentExtractorForTests(async ({ lang }) => ({
      extracted: {
        title: 'Pure-Tone Audiometry & Tympanometry',
        category: 'audiogram',
        clinicName: 'Muhimbili National Hospital ENT',
        specialistName: 'Dr. Asha Mushi',
        visitDate: '2026-12-10',
        nextFollowUpDate: '2027-03-10',
        nextFollowUpReason: 'Repeat PTA check',
        findingsNotes: 'Bilateral mild high-frequency hearing loss; Type A tympanograms.',
        managementPlan: 'Noise protection and 3-month audiology review.',
      },
      explanation: {
        headline: lang === 'sw' ? 'Muhtasari wa kipimo chako.' : 'Your PTA shows mild high-frequency hearing changes.',
        whatItMeans: 'Your middle ear pressure is normal, with mild changes on higher-pitched sounds.',
        keyPoints: ['Normal middle ear (Type A)', 'Mild high-frequency drop'],
        questionsForDoctor: ['Do I need ear protection at work?', 'When should I repeat the test?'],
        nextSteps: 'Return in March 2027 for your follow-up audiometry.',
        urgentWarning: null,
      },
    }));

    // Upload file ONLY — zero manual text fields supplied!
    const upload = await request(app)
      .post('/api/v1/me/clinical-records')
      .set('Authorization', `Bearer ${user2.token}`)
      .attach('file', TINY_PNG, 'pta_tymp_result.png');
    expect(upload.status).toBe(201);
    expect(upload.body.aiExtracted).toBe(true);
    expect(upload.body.data.title).toBe('Pure-Tone Audiometry & Tympanometry');
    expect(upload.body.data.clinicName).toBe('Muhimbili National Hospital ENT');
    expect(upload.body.data.specialistName).toBe('Dr. Asha Mushi');
    expect(upload.body.data.findingsNotes).toContain('Type A tympanograms');
    expect(upload.body.data.managementPlan).toContain('3-month audiology review');
    expect(upload.body.data.nextFollowUpReason).toBe('Repeat PTA check');
    expect(upload.body.data.aiSummary?.en?.headline).toContain('mild high-frequency');

    // Fallback when AI is unavailable: still saves cleanly with smart defaults
    setAiDocumentExtractorForTests(async () => {
      throw new Error('Simulated Gemini outage');
    });
    const fallbackUpload = await request(app)
      .post('/api/v1/me/clinical-records')
      .set('Authorization', `Bearer ${user2.token}`)
      .attach('file', TINY_PNG, 'clinic_scan_dec.png');
    expect(fallbackUpload.status).toBe(201);
    expect(fallbackUpload.body.aiExtracted).toBe(false);
    expect(fallbackUpload.body.data.title).toBe('clinic scan dec');
  });
});
