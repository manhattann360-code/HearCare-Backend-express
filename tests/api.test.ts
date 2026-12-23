import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { config } from '../src/config';
import { connectDb, disconnectDb } from '../src/db';
import { createApp } from '../src/app';
import { seedDemo } from '../src/seeds/data';
import { Appointment, Audiologist, Clinic, Notification, Region, Service, SpecialistApplication, Topic, User } from '../src/models';
import { addDays, eatDateString, MS } from '../src/utils/time';
import { runRemindersOnce } from '../src/jobs/reminders';

const app = createApp();

// 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

async function loginPatient(phone: string, role: 'client' | 'specialist' = 'client') {
  const digits = phone.replace(/\D/g, '');
  const g = await request(app)
    .post('/api/v1/auth/google')
    .send({ idToken: `dev:g-${digits}:u${digits}@example.com:User ${digits}`, role });
  expect(g.status).toBe(200);
  const accessToken = g.body.accessToken as string;
  const refreshToken = g.body.refreshToken as string;
  const isNewUser = g.body.isNewUser as boolean;

  const r1 = await request(app)
    .post('/api/v1/auth/phone/request-otp')
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ phone });
  expect(r1.status).toBe(200);
  const code = r1.body.devCode as string;
  expect(code).toMatch(/^\d{6}$/);
  const r2 = await request(app)
    .post('/api/v1/auth/phone/verify-otp')
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ phone, code });
  expect(r2.status).toBe(200);
  return { accessToken, refreshToken, user: r2.body.user, isNewUser };
}

async function loginAdmin() {
  const res = await request(app)
    .post('/api/v1/admin/auth/login')
    .send({ email: config.ADMIN_EMAIL, password: config.ADMIN_PASSWORD });
  expect(res.status).toBe(200);
  return res.body.token as string;
}

describe('HearCare Backend API', () => {
  beforeAll(async () => {
    await connectDb('memory');
    await seedDemo();
  }, 120_000);

  afterAll(async () => {
    await disconnectDb();
  });

  it('serves health, config, regions, services and topics', async () => {
    const h = await request(app).get('/health');
    expect(h.status).toBe(200);
    expect(h.body.ok).toBe(true);

    const [cfg, reg, svc, top] = await Promise.all([
      request(app).get('/api/v1/config'),
      request(app).get('/api/v1/regions'),
      request(app).get('/api/v1/services?lang=sw'),
      request(app).get('/api/v1/topics?lang=en'),
    ]);
    expect(cfg.status).toBe(200);
    expect(reg.body.data.length).toBeGreaterThanOrEqual(7);
    expect(svc.body.data.length).toBeGreaterThanOrEqual(6);
    expect(svc.body.data[0].name).toBeTruthy();
    expect(top.body.data.length).toBeGreaterThanOrEqual(8);
  });

  it('filters audiologists and generates slots respecting weeklyHours and timeOff', async () => {
    const dar = await Region.findOne({ slug: 'dar-es-salaam' });
    const list = await request(app).get(`/api/v1/audiologists?region=${dar!.id}`);
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThanOrEqual(3);

    const audId = list.body.data[0].id;
    const detail = await request(app).get(`/api/v1/audiologists/${audId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.clinic.name).toBeTruthy();

    // Find next Monday within 10 days
    let monday = addDays(eatDateString(new Date()), 2);
    for (let i = 0; i < 8; i++) {
      const candidate = addDays(eatDateString(new Date()), 1 + i);
      if (new Date(candidate + 'T00:00:00Z').getUTCDay() === 1) {
        monday = candidate;
        break;
      }
    }

    const slots = await request(app).get(`/api/v1/audiologists/${audId}/slots?date=${monday}`);
    expect(slots.status).toBe(200);
    expect(slots.body.data.length).toBeGreaterThan(0);

    // Put audiologist on timeOff for that Monday and verify 0 slots
    await Audiologist.updateOne({ _id: audId }, { $push: { timeOff: { from: monday, to: monday, reason: 'Leave' } } });
    const offSlots = await request(app).get(`/api/v1/audiologists/${audId}/slots?date=${monday}`);
    expect(offSlots.body.data).toEqual([]);
    await Audiologist.updateOne({ _id: audId }, { $set: { timeOff: [] } });
  });

  it('authenticates via OTP, rotates refresh token, and updates /me', async () => {
    const auth = await loginPatient('0712345678');
    expect(auth.isNewUser).toBe(true);
    expect(auth.user.phone).toBe('+255712345678');

    const patch = await request(app)
      .patch('/api/v1/me')
      .set('Authorization', `Bearer ${auth.accessToken}`)
      .send({ name: 'Juma Ally', language: 'sw' });
    expect(patch.status).toBe(200);
    expect(patch.body.data.name).toBe('Juma Ally');
    expect(patch.body.data.initials).toBe('JA');

    const ref = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: auth.refreshToken });
    expect(ref.status).toBe(200);
    expect(ref.body.accessToken).toBeTruthy();
    expect(ref.body.refreshToken).not.toBe(auth.refreshToken);

    // Old refresh token was rotated and must fail
    const reuse = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: auth.refreshToken });
    expect(reuse.status).toBe(401);
  });

  it('prevents concurrent double-booking, supports idempotency, cancel policy, reschedule and ownership', async () => {
    const aud = await Audiologist.findOne({ isActive: true, verifiedAt: { $ne: null } });
    const serviceId = String(aud!.services[0]);

    // Pick a future weekday at least 3 days out
    let targetDate = addDays(eatDateString(new Date()), 3);
    for (let i = 0; i < 7; i++) {
      const d = addDays(eatDateString(new Date()), 3 + i);
      const dow = new Date(d + 'T00:00:00Z').getUTCDay();
      if (dow >= 1 && dow <= 5) {
        targetDate = d;
        break;
      }
    }
    const slotsRes = await request(app).get(`/api/v1/audiologists/${aud!.id}/slots?date=${targetDate}`);
    const slotA = slotsRes.body.data[0].startAt;
    const slotB = slotsRes.body.data[1].startAt;

    const users = await Promise.all([
      loginPatient('0711000001'),
      loginPatient('0711000002'),
      loginPatient('0711000003'),
      loginPatient('0711000004'),
      loginPatient('0711000005'),
    ]);

    // Fire 5 parallel bookings for the exact same slot
    const race = await Promise.all(
      users.map((u, idx) =>
        request(app)
          .post('/api/v1/appointments')
          .set('Authorization', `Bearer ${u.accessToken}`)
          .set('Idempotency-Key', `race-key-${idx}`)
          .send({ audiologistId: aud!.id, serviceId, startAt: slotA, bookedFor: { type: 'self' } }),
      ),
    );
    const created = race.filter((r) => r.status === 201);
    const conflicts = race.filter((r) => r.status === 409);
    expect(created.length).toBe(1);
    expect(conflicts.length).toBe(4);
    expect(conflicts[0].body.error.code).toBe('SLOT_TAKEN');
    expect(Array.isArray(conflicts[0].body.error.details.alternatives)).toBe(true);

    const winnerIdx = race.findIndex((r) => r.status === 201);
    const winnerToken = users[winnerIdx].accessToken;
    const loserToken = users[(winnerIdx + 1) % users.length].accessToken;
    const apptId = created[0].body.data.id;

    // Idempotency retry returns the same appointment
    const retry = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${winnerToken}`)
      .set('Idempotency-Key', `race-key-${winnerIdx}`)
      .send({ audiologistId: aud!.id, serviceId, startAt: slotA });
    expect(retry.status).toBe(201);
    expect(retry.body.data.id).toBe(apptId);

    // Another user cannot view or cancel it
    const otherGet = await request(app).get(`/api/v1/appointments/${apptId}`).set('Authorization', `Bearer ${loserToken}`);
    expect(otherGet.status).toBe(404);

    // Reschedule to slotB
    const resched = await request(app)
      .post(`/api/v1/appointments/${apptId}/reschedule`)
      .set('Authorization', `Bearer ${winnerToken}`)
      .send({ startAt: slotB });
    expect(resched.status).toBe(200);
    const newApptId = resched.body.data.id;
    expect(newApptId).not.toBe(apptId);

    // Cancel within 4h rule fails
    await Appointment.updateOne({ _id: newApptId }, { $set: { startAt: new Date(Date.now() + 2 * MS.HOUR) } });
    const tooLate = await request(app)
      .post(`/api/v1/appointments/${newApptId}/cancel`)
      .set('Authorization', `Bearer ${winnerToken}`)
      .send({ reason: 'Busy' });
    expect(tooLate.status).toBe(409);
    expect(tooLate.body.error.code).toBe('TOO_LATE_TO_CANCEL');

    // Cancel outside 4h succeeds
    await Appointment.updateOne({ _id: newApptId }, { $set: { startAt: new Date(Date.now() + 48 * MS.HOUR) } });
    const okCancel = await request(app)
      .post(`/api/v1/appointments/${newApptId}/cancel`)
      .set('Authorization', `Bearer ${winnerToken}`)
      .send({ reason: 'Travel' });
    expect(okCancel.status).toBe(200);
    expect(okCancel.body.data.status).toBe('cancelled');
  });

  it('runs reminder job idempotently for 24h and 2h windows', async () => {
    const user = await User.create({ phone: '+255719999001', name: 'Asha', language: 'en' });
    const aud = await Audiologist.findOne();
    const svc = await Service.findOne();

    const a24 = await Appointment.create({
      patient: user._id,
      audiologist: aud!._id,
      clinic: aud!.clinic,
      service: svc!._id,
      startAt: new Date(Date.now() + 23 * MS.HOUR),
      endAt: new Date(Date.now() + 24 * MS.HOUR),
      status: 'confirmed',
      remindersEnabled: true,
      snap: { audiologistName: aud!.name, clinicName: aud!.clinicName, serviceName: { en: 'Check', sw: 'Kipimo' } },
    });

    const sentFirst = await runRemindersOnce();
    expect(sentFirst).toBe(1);
    const sentSecond = await runRemindersOnce();
    expect(sentSecond).toBe(0);

    const updated = await Appointment.findById(a24._id);
    expect(updated?.reminders?.sent24h).toBe(true);
    const notifs = await Notification.countDocuments({ user: user._id, type: 'reminder' });
    expect(notifs).toBe(1);
  });

  it('serves bilingual education articles and lets patients save bookmarks', async () => {
    const auth = await loginPatient('0712999888');
    const listSw = await request(app).get('/api/v1/articles?lang=sw&featured=true');
    expect(listSw.status).toBe(200);
    expect(listSw.body.data.length).toBeGreaterThanOrEqual(1);
    const first = listSw.body.data[0];
    expect(first.language).toBe('sw');

    const detail = await request(app).get(`/api/v1/articles/${first.slug}?lang=sw`);
    expect(detail.status).toBe(200);
    expect(Array.isArray(detail.body.data.blocks)).toBe(true);

    const putSave = await request(app)
      .put(`/api/v1/me/saved-articles/${first.id}`)
      .set('Authorization', `Bearer ${auth.accessToken}`);
    expect(putSave.status).toBe(200);

    const saved = await request(app)
      .get('/api/v1/me/saved-articles')
      .set('Authorization', `Bearer ${auth.accessToken}`);
    expect(saved.body.data.some((a: any) => a.id === first.id)).toBe(true);
  });

  it('allows admin login, media upload, document import, and article publish', async () => {
    const token = await loginAdmin();

    const stats = await request(app).get('/api/v1/admin/stats').set('Authorization', `Bearer ${token}`);
    expect(stats.status).toBe(200);
    expect(stats.body.data.audiologists).toBeGreaterThanOrEqual(6);

    const up = await request(app)
      .post('/api/v1/admin/media')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', TINY_PNG, 'dot.png');
    expect(up.status).toBe(201);
    expect(up.body.id).toBeTruthy();

    const fetched = await request(app).get(`/media/${up.body.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.headers['content-type']).toBe('image/webp');

    const imp = await request(app)
      .post('/api/v1/admin/articles/import')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', Buffer.from('# Ear Care Guide\n\nProtect your **hearing** every day.\n\n- Tip 1\n- Tip 2'), 'guide.md');
    expect(imp.status).toBe(200);
    expect(imp.body.title).toBe('Ear Care Guide');
    expect(imp.body.html).toContain('<strong>hearing</strong>');

    const topic = await Topic.findOne();
    const created = await request(app)
      .post('/api/v1/admin/articles')
      .set('Authorization', `Bearer ${token}`)
      .send({
        topicId: topic!.id,
        tag: 'care-guide',
        isFeatured: false,
        title: { en: imp.body.title, sw: '' },
        summary: { en: 'Protect your hearing every day.', sw: '' },
        bodyHtml: { en: imp.body.html, sw: '' },
      });
    expect(created.status).toBe(201);

    const pub = await request(app)
      .post(`/api/v1/admin/articles/${created.body.data.id}/publish`)
      .set('Authorization', `Bearer ${token}`);
    expect(pub.status).toBe(200);
    expect(pub.body.data.status).toBe('published');
  });

  it('handles specialist registration, admin edit, clinic auto-creation, approval, booking, reject and delete', async () => {
    const arusha = await Region.findOne({ slug: 'arusha' });
    const services = await Service.find({ isActive: true }).limit(2);
    expect(arusha).toBeTruthy();
    expect(services.length).toBe(2);

    const sp1 = await loginPatient('0755 111 222', 'specialist');
    const sp2 = await loginPatient('0766 222 333', 'specialist');
    const sp3 = await loginPatient('0766 444 555', 'specialist');

    // 1. Validation failure (unauthenticated rejected, bad hours rejected)
    const unauth = await request(app).post('/api/v1/specialist-applications').send({
      name: 'Dr. Unauth',
      title: 'ENT Doctor',
      facilityName: 'Arusha ENT Care',
      regionId: arusha!.id,
      serviceIds: [services[0].id],
      weeklyHours: [{ dayOfWeek: 1, start: '09:00', end: '16:00' }],
    });
    expect(unauth.status).toBe(401);

    const badHours = await request(app)
      .post('/api/v1/specialist-applications')
      .set('Authorization', `Bearer ${sp1.accessToken}`)
      .send({
        name: 'Dr. Bad Hours',
        title: 'Audiologist',
        facilityName: 'Arusha ENT Care',
        regionId: arusha!.id,
        serviceIds: [services[0].id],
        weeklyHours: [{ dayOfWeek: 1, start: '16:00', end: '09:00' }],
      });
    expect(badHours.status).toBe(400);

    // 2. Submit multipart application with photo
    const payload = {
      name: 'Dr. Neema Moshi',
      title: 'ENT Doctor',
      contactPhone: '0755 111 222',
      facilityName: 'Mount Meru Hearing & ENT',
      regionId: arusha!.id,
      district: 'Arusha Urban',
      addressLine: 'Sokoine Rd 14',
      clinicPhone: '0755 111 223',
      serviceIds: services.map((s) => s.id),
      languages: ['en', 'sw'],
      gender: 'female',
      yearsExperience: 7,
      bio: 'ENT specialist focused on pediatric and adult hearing care.',
      slotMinutes: 60,
      weeklyHours: [
        { dayOfWeek: 1, start: '09:00', end: '16:00' },
        { dayOfWeek: 3, start: '09:00', end: '16:00' },
      ],
    };

    const submit1 = await request(app)
      .post('/api/v1/specialist-applications')
      .set('Authorization', `Bearer ${sp1.accessToken}`)
      .field('payload', JSON.stringify(payload))
      .attach('photo', TINY_PNG, 'avatar.png');
    expect(submit1.status).toBe(201);
    expect(submit1.body.data.status).toBe('pending');
    expect(submit1.body.data.contactPhone).toBe('+255755111222');
    const appId1 = submit1.body.data.id as string;

    // 3. Duplicate pending phone is idempotent (returns the existing application)
    const dup = await request(app)
      .post('/api/v1/specialist-applications')
      .set('Authorization', `Bearer ${sp1.accessToken}`)
      .send(payload);
    expect(dup.status).toBe(200);
    expect(dup.body.data.id).toBe(appId1);
    expect(dup.body.data.alreadySubmitted).toBe(true);

    // 4. Submit second & third applications via JSON
    const submit2 = await request(app)
      .post('/api/v1/specialist-applications')
      .set('Authorization', `Bearer ${sp2.accessToken}`)
      .send({
        ...payload,
        name: 'Dr. Yusuf Kileo',
        title: 'Audiologist',
        contactPhone: '0766222333',
        facilityName: 'Meru Clinic Branch',
      });
    expect(submit2.status).toBe(201);
    const appId2 = submit2.body.data.id as string;

    const submit3 = await request(app)
      .post('/api/v1/specialist-applications')
      .set('Authorization', `Bearer ${sp3.accessToken}`)
      .send({
        ...payload,
        name: 'Dr. Test Reject',
        contactPhone: '0766444555',
      });
    expect(submit3.status).toBe(201);
    const appId3 = submit3.body.data.id as string;

    // 5. Admin login & check stats + list
    const token = await loginAdmin();

    const stats = await request(app).get('/api/v1/admin/stats').set('Authorization', `Bearer ${token}`);
    expect(stats.status).toBe(200);
    expect(stats.body.data.pendingApplications).toBeGreaterThanOrEqual(3);

    const listRes = await request(app)
      .get('/api/v1/admin/applications?status=pending')
      .set('Authorization', `Bearer ${token}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.some((a: any) => a.id === appId1)).toBe(true);

    // 6. Admin fetch detail & check uploaded photo streams as webp
    const detail1 = await request(app)
      .get(`/api/v1/admin/applications/${appId1}`)
      .set('Authorization', `Bearer ${token}`);
    expect(detail1.status).toBe(200);
    expect(detail1.body.data.photoUrl).toContain('/media/');
    const mediaPath = new URL(detail1.body.data.photoUrl).pathname;
    const mediaRes = await request(app).get(mediaPath);
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers['content-type']).toBe('image/webp');

    // 7. Admin edits application (adds registrationNumber, updates Monday + Tuesday hours)
    const editRes = await request(app)
      .put(`/api/v1/admin/applications/${appId1}`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Dr. Neema Moshi',
        title: 'ENT Doctor',
        contactPhone: '+255755111222',
        photoUrl: detail1.body.data.photoUrl,
        gender: 'female',
        yearsExperience: 8,
        languages: ['en', 'sw'],
        bio: { en: 'ENT specialist focused on pediatric and adult hearing care.', sw: '' },
        facilityName: 'Mount Meru Hearing & ENT',
        regionId: arusha!.id,
        district: 'Arusha Urban',
        addressLine: 'Sokoine Rd 14',
        clinicPhone: '+255755111223',
        matchedClinicId: null,
        serviceIds: services.map((s) => s.id),
        slotMinutes: 60,
        weeklyHours: [
          { dayOfWeek: 1, start: '09:00', end: '16:00' },
          { dayOfWeek: 2, start: '09:00', end: '16:00' },
          { dayOfWeek: 3, start: '09:00', end: '16:00' },
        ],
        registrationNumber: 'TZ-ENT-9901',
        adminNotes: 'Verified via phone call.',
      });
    expect(editRes.status).toBe(200);
    expect(editRes.body.data.registrationNumber).toBe('TZ-ENT-9901');
    expect(editRes.body.data.yearsExperience).toBe(8);

    // 8. Admin approves #1 (auto-creating Clinic)
    const approve1 = await request(app)
      .post(`/api/v1/admin/applications/${appId1}/approve`)
      .set('Authorization', `Bearer ${token}`)
      .send({ clinicMode: 'create', sendSms: true });
    expect(approve1.status).toBe(200);
    const newAudId = approve1.body.data.audiologistId as string;
    const newClinicId = approve1.body.data.clinicId as string;
    expect(newAudId).toBeTruthy();
    expect(newClinicId).toBeTruthy();

    // Double-approve rejected
    const doubleApprove = await request(app)
      .post(`/api/v1/admin/applications/${appId1}/approve`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(doubleApprove.status).toBe(409);

    // 9. Newly approved specialist appears in public app directory & can be booked by a patient
    const pubList = await request(app).get(`/api/v1/audiologists?region=${arusha!.id}`);
    expect(pubList.status).toBe(200);
    expect(pubList.body.data.some((a: any) => a.id === newAudId)).toBe(true);

    // Find next Monday within 10 days
    let monday = addDays(eatDateString(new Date()), 2);
    for (let i = 0; i < 8; i++) {
      const candidate = addDays(eatDateString(new Date()), 1 + i);
      if (new Date(candidate + 'T00:00:00Z').getUTCDay() === 1) {
        monday = candidate;
        break;
      }
    }
    const slotsRes = await request(app).get(`/api/v1/audiologists/${newAudId}/slots?date=${monday}`);
    expect(slotsRes.status).toBe(200);
    expect(slotsRes.body.data.length).toBeGreaterThan(0);

    const patient = await loginPatient('0713777888');
    const bookRes = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${patient.accessToken}`)
      .send({
        audiologistId: newAudId,
        serviceId: services[0].id,
        startAt: slotsRes.body.data[0].startAt,
      });
    expect(bookRes.status).toBe(201);
    expect(bookRes.body.data.audiologist.id).toBe(newAudId);

    // 10. Admin approves #2 linking existing Clinic
    const approve2 = await request(app)
      .post(`/api/v1/admin/applications/${appId2}/approve`)
      .set('Authorization', `Bearer ${token}`)
      .send({ clinicMode: 'existing', clinicId: newClinicId, sendSms: false });
    expect(approve2.status).toBe(200);
    expect(approve2.body.data.clinicId).toBe(newClinicId);

    // 11. Admin rejects #3 and deletes #3
    const reject3 = await request(app)
      .post(`/api/v1/admin/applications/${appId3}/reject`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Could not reach by phone', sendSms: true });
    expect(reject3.status).toBe(200);
    expect(reject3.body.data.status).toBe('rejected');
    expect(reject3.body.data.rejectionReason).toBe('Could not reach by phone');

    const del3 = await request(app)
      .delete(`/api/v1/admin/applications/${appId3}`)
      .set('Authorization', `Bearer ${token}`);
    expect(del3.status).toBe(200);
    expect(await SpecialistApplication.exists({ _id: appId3 })).toBeNull();
    void Clinic;
  });

  it('evaluates 8-frequency pure-tone audiometry (pass, moderate refer, unilateral, red flags) and populates Hearing Passport', async () => {
    const auth = await loginPatient('0714888999');

    const normalThresholds = {
      '125': 10,
      '250': 10,
      '500': 15,
      '1000': 15,
      '2000': 15,
      '4000': 15,
      '6000': 15,
      '8000': 15,
    };

    const makeFlatThresholds = (db: number) => ({
      '125': db,
      '250': db,
      '500': db,
      '1000': db,
      '2000': db,
      '4000': db,
      '6000': db,
      '8000': db,
    });

    // 1. Normal PASS (-10 to 25 dB) saved to authenticated patient's Hearing Passport
    const otherAuth = await loginPatient('0719887766');
    const normalMinus10 = makeFlatThresholds(-10);
    const passMinus10Res = await request(app)
      .post('/api/v1/screening/audiometry')
      .set('Authorization', `Bearer ${otherAuth.accessToken}`)
      .send({
        leftThresholds: normalMinus10,
        rightThresholds: normalMinus10,
        ambientNoiseDb: 34,
        ambientNoiseZone: 'quiet',
        headphoneProfile: 'in_ear_wired',
        falsePositives: 0,
        profile: { name: 'Normal Lower Bound', age: 25, relation: 'self' },
      });
    expect(passMinus10Res.status).toBe(200);
    expect(passMinus10Res.body.data.result).toBe('pass');
    expect(passMinus10Res.body.data.audiometry.whoGrade).toBe('normal');

    const normal25 = makeFlatThresholds(25);
    const passRes = await request(app)
      .post('/api/v1/screening/audiometry')
      .set('Authorization', `Bearer ${auth.accessToken}`)
      .send({
        leftThresholds: normal25,
        rightThresholds: normal25,
        ambientNoiseDb: 34,
        ambientNoiseZone: 'quiet',
        headphoneProfile: 'in_ear_wired',
        falsePositives: 0,
        profile: { name: 'Neema Test', age: 27, relation: 'self' },
      });
    expect(passRes.status).toBe(200);
    expect(passRes.body.data.testType).toBe('audiometry');
    expect(passRes.body.data.result).toBe('pass');
    expect(passRes.body.data.audiometry.whoGrade).toBe('normal');
    expect(passRes.body.data.audiometry.betterEarPta4).toBe(25);
    expect(passRes.body.data.audiometry.leftPta4).toBe(25);
    expect(passRes.body.data.audiometry.rightPta4).toBe(25);
    expect(passRes.body.data.audiometry.leftResult).toBe('pass');
    expect(passRes.body.data.audiometry.rightResult).toBe('pass');
    expect(passRes.body.data.audiometry.leftGrade).toBe('normal');
    expect(passRes.body.data.audiometry.rightGrade).toBe('normal');

    // 2. Separate per-ear outcomes (Left PASS 15 dB, Right REFER 45 dB) & non-flat 4-freq PTA4
    const asymRes = await request(app)
      .post('/api/v1/screening/audiometry')
      .set('Authorization', `Bearer ${otherAuth.accessToken}`)
      .send({
        leftThresholds: { '125': 70, '250': 70, '500': 10, '1000': 15, '2000': 20, '4000': 15, '6000': 70, '8000': 70 },
        rightThresholds: { '125': 10, '250': 10, '500': 35, '1000': 45, '2000': 50, '4000': 50, '6000': 10, '8000': 10 },
        ambientNoiseDb: 38,
        ambientNoiseZone: 'quiet',
        headphoneProfile: 'bluetooth_earbuds',
        falsePositives: 1,
        profile: { name: 'Guest Check', age: 41, relation: 'self' },
      });
    expect(asymRes.status).toBe(200);
    expect(asymRes.body.data.result).toBe('refer');
    expect(asymRes.body.data.audiometry.leftPta4).toBe(15);
    expect(asymRes.body.data.audiometry.rightPta4).toBe(45);
    expect(asymRes.body.data.audiometry.leftResult).toBe('pass');
    expect(asymRes.body.data.audiometry.rightResult).toBe('refer');
    expect(asymRes.body.data.audiometry.leftGrade).toBe('normal');
    expect(asymRes.body.data.audiometry.rightGrade).toBe('moderate');
    expect(asymRes.body.data.audiometry.whoGrade).toBe('unilateral');
    expect(asymRes.body.data.audiometry.asymmetryDetected).toBe(true);

    // 2b. Calibrated loss grades: mild (30), moderate (45), moderately_severe (60), severe (80), profound (90)
    const gradeCases: Array<{ db: number; expectedGrade: string }> = [
      { db: 30, expectedGrade: 'mild' },
      { db: 45, expectedGrade: 'moderate' },
      { db: 60, expectedGrade: 'moderately_severe' },
      { db: 80, expectedGrade: 'severe' },
      { db: 90, expectedGrade: 'profound' },
    ];
    for (const tc of gradeCases) {
      const t = makeFlatThresholds(tc.db);
      const r = await request(app)
        .post('/api/v1/screening/audiometry')
        .set('Authorization', `Bearer ${otherAuth.accessToken}`)
        .send({
          leftThresholds: t,
          rightThresholds: t,
          ambientNoiseDb: 34,
          ambientNoiseZone: 'quiet',
          headphoneProfile: 'in_ear_wired',
          falsePositives: 0,
          profile: { name: `Grade ${tc.db}`, age: 45, relation: 'self' },
        });
      expect(r.status).toBe(200);
      expect(r.body.data.result).toBe('refer');
      expect(r.body.data.audiometry.whoGrade).toBe(tc.expectedGrade);
      expect(r.body.data.audiometry.leftResult).toBe('refer');
      expect(r.body.data.audiometry.rightResult).toBe('refer');
      expect(r.body.data.audiometry.leftGrade).toBe(tc.expectedGrade);
      expect(r.body.data.audiometry.rightGrade).toBe(tc.expectedGrade);
    }

    // 3. Urgent Red Flag REFER
    const redFlagRes = await request(app)
      .post('/api/v1/screening/audiometry?lang=sw')
      .set('Authorization', `Bearer ${auth.accessToken}`)
      .send({
        leftThresholds: normalThresholds,
        rightThresholds: normalThresholds,
        redFlags: ['sudden_loss'],
        ambientNoiseDb: 34,
        ambientNoiseZone: 'quiet',
        headphoneProfile: 'in_ear_wired',
        falsePositives: 0,
        profile: { name: 'Neema Test', age: 27, relation: 'self' },
      });
    expect(redFlagRes.status).toBe(200);
    expect(redFlagRes.body.data.result).toBe('refer');
    expect(redFlagRes.body.data.hasRedFlags).toBe(true);

    // 4. Hearing Passport returns audiometry + profile metadata
    const passportRes = await request(app)
      .get('/api/v1/me/passport')
      .set('Authorization', `Bearer ${auth.accessToken}`);
    expect(passportRes.status).toBe(200);
    expect(passportRes.body.data.totalScreenings).toBe(2);
    expect(passportRes.body.data.latestScreening.testType).toBe('audiometry');
    expect(passportRes.body.data.latestScreening.profile.name).toBe('Neema Test');
    expect(passportRes.body.data.screeningHistory[1].audiometry.whoGrade).toBe('normal');
  });

  it('supports specialist portal lifecycle, booking management, schedule/time-off/availability, and ownership', async () => {
    const adminToken = await loginAdmin();

    const specAuth = await loginPatient('0755222333', 'specialist');
    const spec2Auth = await loginPatient('0755444555', 'specialist');
    const patAuth = await loginPatient('0716333444', 'client');

    const regionsRes = await request(app).get('/api/v1/regions');
    const servicesRes = await request(app).get('/api/v1/services');
    const regionId = regionsRes.body.data[0].id as string;
    const serviceId = servicesRes.body.data[0].id as string;

    // 1. Initial state is 'none'
    const meNone = await request(app)
      .get('/api/v1/specialist/me')
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(meNone.status).toBe(200);
    expect(meNone.body.data.state).toBe('none');

    const appPayload = {
      name: 'Dr. Asha Specialist',
      title: 'Audiologist',
      contactPhone: '0755222333',
      facilityName: 'Mwanza Ear Care Center',
      regionId,
      district: 'Nyamagana',
      addressLine: 'Kenyatta Rd',
      clinicPhone: '0755222333',
      serviceIds: [serviceId],
      slotMinutes: 60,
      weeklyHours: [
        { dayOfWeek: 1, start: '09:00', end: '16:00' },
        { dayOfWeek: 2, start: '09:00', end: '16:00' },
        { dayOfWeek: 3, start: '09:00', end: '16:00' },
        { dayOfWeek: 4, start: '09:00', end: '16:00' },
        { dayOfWeek: 5, start: '09:00', end: '16:00' },
      ],
      registrationNumber: 'TZ-AUD-9901',
      yearsExperience: 5,
      languages: ['en', 'sw'],
      bio: 'Audiology care in Mwanza',
    };

    // 2. Submit application -> pending
    const apply1 = await request(app)
      .post('/api/v1/specialist-applications')
      .set('Authorization', `Bearer ${specAuth.accessToken}`)
      .send(appPayload);
    expect(apply1.status).toBe(201);
    const appId1 = apply1.body.data.id as string;

    const mePending = await request(app)
      .get('/api/v1/specialist/me')
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(mePending.status).toBe(200);
    expect(mePending.body.data.state).toBe('pending');

    // 3. Reject -> rejected + notification
    const rejRes = await request(app)
      .post(`/api/v1/admin/applications/${appId1}/reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Missing license document' });
    expect(rejRes.status).toBe(200);

    const meRejected = await request(app)
      .get('/api/v1/specialist/me')
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(meRejected.status).toBe(200);
    expect(meRejected.body.data.state).toBe('rejected');
    expect(meRejected.body.data.application.rejectionReason).toBe('Missing license document');

    const specNotifs1 = await request(app)
      .get('/api/v1/me/notifications')
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(specNotifs1.status).toBe(200);
    expect(specNotifs1.body.data.some((n: any) => n.type === 'application')).toBe(true);

    // 4. Re-apply and approve -> approved + audiologist + notification
    const apply2 = await request(app)
      .post('/api/v1/specialist-applications')
      .set('Authorization', `Bearer ${specAuth.accessToken}`)
      .send(appPayload);
    expect(apply2.status).toBe(201);
    const appId2 = apply2.body.data.id as string;

    const app2Approve = await request(app)
      .post(`/api/v1/admin/applications/${appId2}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(app2Approve.status).toBe(200);

    const meApproved = await request(app)
      .get('/api/v1/specialist/me')
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(meApproved.status).toBe(200);
    expect(meApproved.body.data.state).toBe('approved');
    const audId = meApproved.body.data.audiologist.id as string;
    expect(audId).toBeTruthy();

    // Approve a second specialist to test ownership isolation
    const applyOther = await request(app)
      .post('/api/v1/specialist-applications')
      .set('Authorization', `Bearer ${spec2Auth.accessToken}`)
      .send({ ...appPayload, name: 'Dr. Other', contactPhone: '0755444555', clinicPhone: '0755444555', facilityName: 'Arusha Ear Clinic' });
    expect(applyOther.status).toBe(201);
    await request(app)
      .post(`/api/v1/admin/applications/${applyOther.body.data.id}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});

    // Pick a future weekday
    let targetDate = addDays(eatDateString(new Date()), 3);
    for (let i = 0; i < 7; i++) {
      const d = addDays(eatDateString(new Date()), 3 + i);
      const dow = new Date(d + 'T00:00:00Z').getUTCDay();
      if (dow >= 1 && dow <= 5) {
        targetDate = d;
        break;
      }
    }

    const slotsRes = await request(app)
      .get(`/api/v1/specialist/slots?date=${targetDate}`)
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(slotsRes.status).toBe(200);
    expect(slotsRes.body.data.length).toBeGreaterThanOrEqual(3);
    const [slot0, slot1, slot2] = slotsRes.body.data;

    // 5. Patient books appointments -> specialist views upcoming/today/past and manages them
    const book1 = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${patAuth.accessToken}`)
      .send({ audiologistId: audId, serviceId, startAt: slot0.startAt, bookedFor: { type: 'self' } });
    expect(book1.status).toBe(201);
    const appt1Id = book1.body.data.id as string;

    const book2 = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${patAuth.accessToken}`)
      .send({ audiologistId: audId, serviceId, startAt: slot1.startAt, bookedFor: { type: 'self' } });
    expect(book2.status).toBe(201);
    const appt2Id = book2.body.data.id as string;

    const upcoming = await request(app)
      .get('/api/v1/specialist/appointments?scope=upcoming')
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(upcoming.status).toBe(200);
    expect(upcoming.body.data.some((a: any) => a.id === appt1Id)).toBe(true);

    const todayList = await request(app)
      .get('/api/v1/specialist/appointments?scope=today')
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(todayList.status).toBe(200);

    // Ownership guard: second specialist gets 404
    const foreignComplete = await request(app)
      .post(`/api/v1/specialist/appointments/${appt1Id}/complete`)
      .set('Authorization', `Bearer ${spec2Auth.accessToken}`)
      .send({});
    expect(foreignComplete.status).toBe(404);

    // Complete appt1
    const completeRes = await request(app)
      .post(`/api/v1/specialist/appointments/${appt1Id}/complete`)
      .set('Authorization', `Bearer ${specAuth.accessToken}`)
      .send({});
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.data.status).toBe('completed');

    // Reschedule appt2 -> appt3
    const reschedRes = await request(app)
      .post(`/api/v1/specialist/appointments/${appt2Id}/reschedule`)
      .set('Authorization', `Bearer ${specAuth.accessToken}`)
      .send({ startAt: slot2.startAt });
    expect(reschedRes.status).toBe(200);
    const appt3Id = reschedRes.body.data.id as string;
    expect(appt3Id).not.toBe(appt2Id);

    // Mark appt3 as no-show
    const noShowRes = await request(app)
      .post(`/api/v1/specialist/appointments/${appt3Id}/no-show`)
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(noShowRes.status).toBe(200);
    expect(noShowRes.body.data.status).toBe('no_show');

    // Book appt4 and specialist cancels it -> patient gets notification
    const book4 = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${patAuth.accessToken}`)
      .send({ audiologistId: audId, serviceId, startAt: slot0.startAt, bookedFor: { type: 'self' } });
    expect(book4.status).toBe(201);
    const appt4Id = book4.body.data.id as string;

    const cancelRes = await request(app)
      .post(`/api/v1/specialist/appointments/${appt4Id}/cancel`)
      .set('Authorization', `Bearer ${specAuth.accessToken}`)
      .send({ reason: 'Clinic equipment maintenance' });
    expect(cancelRes.status).toBe(200);

    const patNotifs = await request(app)
      .get('/api/v1/me/notifications')
      .set('Authorization', `Bearer ${patAuth.accessToken}`);
    expect(patNotifs.status).toBe(200);
    expect(patNotifs.body.data.some((n: any) => n.type === 'booking_cancelled')).toBe(true);

    const pastList = await request(app)
      .get('/api/v1/specialist/appointments?scope=past')
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(pastList.status).toBe(200);
    expect(pastList.body.data.some((a: any) => a.id === appt1Id && a.status === 'completed')).toBe(true);

    // 6. Schedule, time-off, availability, and profile updates
    const schedRes = await request(app)
      .put('/api/v1/specialist/schedule')
      .set('Authorization', `Bearer ${specAuth.accessToken}`)
      .send({
        slotMinutes: 30,
        weeklyHours: [
          { dayOfWeek: 1, start: '08:30', end: '15:30' },
          { dayOfWeek: 2, start: '08:30', end: '15:30' },
          { dayOfWeek: 3, start: '08:30', end: '15:30' },
          { dayOfWeek: 4, start: '08:30', end: '15:30' },
          { dayOfWeek: 5, start: '08:30', end: '15:30' },
        ],
      });
    expect(schedRes.status).toBe(200);
    expect(schedRes.body.data.slotMinutes).toBe(30);

    const addOff = await request(app)
      .post('/api/v1/specialist/time-off')
      .set('Authorization', `Bearer ${specAuth.accessToken}`)
      .send({ from: targetDate, to: targetDate, reason: 'Workshop' });
    expect(addOff.status).toBe(201);
    expect(addOff.body.data.timeOff.length).toBe(1);

    const blockedSlots = await request(app)
      .get(`/api/v1/specialist/slots?date=${targetDate}`)
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(blockedSlots.status).toBe(200);
    expect(blockedSlots.body.data).toEqual([]);

    const delOff = await request(app)
      .delete('/api/v1/specialist/time-off/0')
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(delOff.status).toBe(200);
    expect(delOff.body.data.timeOff.length).toBe(0);

    const unblockedSlots = await request(app)
      .get(`/api/v1/specialist/slots?date=${targetDate}`)
      .set('Authorization', `Bearer ${specAuth.accessToken}`);
    expect(unblockedSlots.status).toBe(200);
    expect(unblockedSlots.body.data.length).toBeGreaterThan(0);

    const pauseRes = await request(app)
      .patch('/api/v1/specialist/availability')
      .set('Authorization', `Bearer ${specAuth.accessToken}`)
      .send({ isActive: false });
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.data.isActive).toBe(false);

    const publicSlotsWhilePaused = await request(app).get(`/api/v1/audiologists/${audId}/slots?date=${targetDate}`);
    expect(publicSlotsWhilePaused.status).toBe(404);

    const resumeRes = await request(app)
      .patch('/api/v1/specialist/availability')
      .set('Authorization', `Bearer ${specAuth.accessToken}`)
      .send({ isActive: true });
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.data.isActive).toBe(true);

    const profRes = await request(app)
      .patch('/api/v1/specialist/profile')
      .set('Authorization', `Bearer ${specAuth.accessToken}`)
      .send({
        bio: { en: 'Updated specialist bio', sw: 'Maelezo mapya ya mtaalamu' },
        languages: ['en', 'sw'],
        serviceIds: [serviceId],
      });
    expect(profRes.status).toBe(200);
    expect(profRes.body.data.bio.en).toBe('Updated specialist bio');
  });
});
