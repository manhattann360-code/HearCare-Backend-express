import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { connectDb, disconnectDb } from '../src/db';
import { createApp } from '../src/app';
import { seedDemo } from '../src/seeds/data';
import { Appointment, Audiologist, Notification, User } from '../src/models';
import { MS } from '../src/utils/time';
import { runRemindersOnce } from '../src/jobs/reminders';

const app = createApp();

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

async function login(phone: string, role: 'client' | 'specialist' = 'client') {
  const digits = phone.replace(/\D/g, '');
  const g = await request(app)
    .post('/api/v1/auth/google')
    .send({ idToken: `dev:g-${digits}:u${digits}@example.com:User ${digits}`, role });
  expect(g.status).toBe(200);
  const accessToken = g.body.accessToken as string;

  const r1 = await request(app)
    .post('/api/v1/auth/phone/request-otp')
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ phone });
  expect(r1.status).toBe(200);
  const r2 = await request(app)
    .post('/api/v1/auth/phone/verify-otp')
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ phone, code: r1.body.devCode });
  expect(r2.status).toBe(200);
  return { accessToken, user: r2.body.user };
}

describe('Audiological Follow-Up Care API', () => {
  let patientToken = '';
  let otherPatientToken = '';
  let specialistToken = '';
  let audiologist: any = null;
  let patientId = '';

  beforeAll(async () => {
    await connectDb('memory');
    await seedDemo();

    const p = await login('+255712000111');
    patientToken = p.accessToken;
    patientId = p.user.id;

    const p2 = await login('+255712000222');
    otherPatientToken = p2.accessToken;

    audiologist = await Audiologist.findOne({ isActive: true, verifiedAt: { $ne: null } });
    expect(audiologist).toBeTruthy();
    audiologist.contactPhone = '+255712000999';
    await audiologist.save();

    const sp = await login('+255712000999');
    specialistToken = sp.accessToken;
  }, 120_000);

  afterAll(async () => {
    await disconnectDb();
  });

  it('submits Patient Check-In with red flag detection and surfaces it to specialist', async () => {
    const startAt = new Date(Date.now() + 3 * MS.DAY);
    const endAt = new Date(startAt.getTime() + MS.HOUR);
    const appt = await Appointment.create({
      patient: patientId,
      audiologist: audiologist._id,
      clinic: audiologist.clinic,
      service: audiologist.services[0],
      startAt,
      endAt,
      status: 'confirmed',
      followUpReason: 'Hearing-aid fine-tuning',
      snap: {
        audiologistName: audiologist.name,
        clinicName: audiologist.clinicName || 'HearCare Clinic',
        serviceName: { en: 'Audiology Follow-Up', sw: 'Ufuatiliaji wa Usikivu' },
      },
    });

    const ciRes = await request(app)
      .post('/api/v1/me/check-ins')
      .set('Authorization', `Bearer ${patientToken}`)
      .send({
        appointmentId: appt.id,
        hearingStatus: 'worse',
        communication: 'very_difficult',
        symptoms: ['pain', 'tinnitus'],
        note: 'Left ear feels sore since yesterday',
      });

    expect(ciRes.status).toBe(201);
    expect(ciRes.body.data.hasRedFlags).toBe(true);

    // Next Care returns the upcoming appointment + latest check-in
    const ncRes = await request(app)
      .get('/api/v1/me/next-care')
      .set('Authorization', `Bearer ${patientToken}`);
    expect(ncRes.status).toBe(200);
    expect(ncRes.body.data.primaryAppointment.id).toBe(appt.id);
    expect(ncRes.body.data.primaryAppointment.followUpReason).toBe('Hearing-aid fine-tuning');
    expect(ncRes.body.data.latestCheckIn.hearingStatus).toBe('worse');

    // Specialist sees latestCheckIn attached to upcoming appointment
    const spAppts = await request(app)
      .get('/api/v1/specialist/appointments?scope=upcoming')
      .set('Authorization', `Bearer ${specialistToken}`);
    expect(spAppts.status).toBe(200);
    const found = spAppts.body.data.find((a: any) => a.id === appt.id);
    expect(found?.latestCheckIn?.hasRedFlags).toBe(true);
  });

  it('records Hearing-Aid Check, auto-enables usesHearingAid, and routes Need Help to Care Inbox', async () => {
    const haRes = await request(app)
      .post('/api/v1/me/hearing-aid-checks')
      .set('Authorization', `Bearer ${patientToken}`)
      .send({
        dailyHours: 6,
        comfort: 'some_discomfort',
        sound: 'distorted',
        problems: ['whistling_feedback', 'battery_charging'],
        otherProblemNote: 'Whistles when chewing',
      });

    expect(haRes.status).toBe(201);
    const userDoc = await User.findById(patientId).lean();
    expect(userDoc?.usesHearingAid).toBe(true);

    const helpRes = await request(app)
      .post('/api/v1/me/help-requests')
      .set('Authorization', `Bearer ${patientToken}`)
      .send({
        category: 'hearing_aid',
        message: 'Need quick tubing replacement',
        preferredContact: 'whatsapp',
      });
    expect(helpRes.status).toBe(201);
    const helpId = helpRes.body.data.id;

    // Specialist views Care Inbox and resolves request
    const inboxRes = await request(app)
      .get('/api/v1/specialist/care-inbox')
      .set('Authorization', `Bearer ${specialistToken}`);
    expect(inboxRes.status).toBe(200);
    expect(inboxRes.body.data.helpRequests.some((h: any) => h.id === helpId)).toBe(true);
    expect(inboxRes.body.data.hearingAidChecks.length).toBeGreaterThanOrEqual(1);

    const patchRes = await request(app)
      .patch(`/api/v1/specialist/help-requests/${helpId}`)
      .set('Authorization', `Bearer ${specialistToken}`)
      .send({ status: 'resolved', clinicResponse: 'Please come by tomorrow at 10:00.' });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.status).toBe('resolved');
  });

  it('completes appointment with structured Follow-Up Outcome', async () => {
    const startAt = new Date(Date.now() + 2 * MS.HOUR);
    const appt = await Appointment.create({
      patient: patientId,
      audiologist: audiologist._id,
      clinic: audiologist.clinic,
      service: audiologist.services[0],
      startAt,
      endAt: new Date(startAt.getTime() + MS.HOUR),
      status: 'confirmed',
      snap: {
        audiologistName: audiologist.name,
        clinicName: audiologist.clinicName || 'HearCare Clinic',
        serviceName: { en: 'Audiology Review', sw: 'Ukaguzi' },
      },
    });

    const nextDate = new Date(Date.now() + 30 * MS.DAY).toISOString().slice(0, 10);
    const completeRes = await request(app)
      .post(`/api/v1/specialist/appointments/${appt.id}/complete`)
      .set('Authorization', `Bearer ${specialistToken}`)
      .send({
        interventions: ['assessment_performed', 'hearing_aid_checked', 'fine_tuning_performed'],
        recommendations: 'Wear daily for 8+ hours and keep dry overnight.',
        nextAppointmentDate: nextDate,
        nextCareReason: '1-month hearing-aid review',
      });
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.data.status).toBe('completed');

    const detailRes = await request(app)
      .get(`/api/v1/appointments/${appt.id}`)
      .set('Authorization', `Bearer ${patientToken}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.followUpOutcome.interventions).toContain('fine_tuning_performed');
    expect(detailRes.body.data.followUpOutcome.recommendations).toContain('8+ hours');
  });

  it('uploads a private Clinical Record in Passport and blocks unauthorized access', async () => {
    const uploadRes = await request(app)
      .post('/api/v1/me/clinical-records')
      .set('Authorization', `Bearer ${patientToken}`)
      .field('title', 'Muhimbili Diagnostic Audiogram')
      .field('category', 'audiogram')
      .field('visitDate', '2026-12-01')
      .field('nextFollowUpDate', '2027-01-15')
      .field('clinicName', 'Muhimbili National Hospital')
      .attach('file', TINY_PNG, { filename: 'audiogram.png', contentType: 'image/png' });

    expect(uploadRes.status).toBe(201);
    const recId = uploadRes.body.data.id;
    expect(uploadRes.body.data.file.mimeType).toBe('image/webp');

    // Owner can stream the private file
    const ownerFile = await request(app)
      .get(`/api/v1/me/clinical-records/${recId}/file`)
      .set('Authorization', `Bearer ${patientToken}`);
    expect(ownerFile.status).toBe(200);

    // Another patient CANNOT stream someone else's clinical report
    const otherFile = await request(app)
      .get(`/api/v1/me/clinical-records/${recId}/file`)
      .set('Authorization', `Bearer ${otherPatientToken}`);
    expect(otherFile.status).toBe(404);
  });

  it('fires 7-day, 1-day, day-of, and missed-appointment smart reminders without duplicates', async () => {
    const now = new Date();
    const mk = (offsetMs: number, status: 'confirmed' | 'no_show' = 'confirmed') =>
      Appointment.create({
        patient: patientId,
        audiologist: audiologist._id,
        clinic: audiologist.clinic,
        service: audiologist.services[0],
        startAt: new Date(now.getTime() + offsetMs),
        endAt: new Date(now.getTime() + offsetMs + MS.HOUR),
        status,
        remindersEnabled: true,
        snap: {
          audiologistName: audiologist.name,
          clinicName: 'Reminder Clinic',
          serviceName: { en: 'Follow-Up', sw: 'Ufuatiliaji' },
        },
      });

    await mk(168 * MS.HOUR); // 7 days before
    await mk(24 * MS.HOUR); // 1 day before
    await mk(2 * MS.HOUR); // appointment day (2h before)
    await mk(-5 * MS.HOUR, 'no_show'); // missed appointment

    const sentFirst = await runRemindersOnce(now);
    expect(sentFirst).toBeGreaterThanOrEqual(4);

    // Re-running immediately should not duplicate reminders
    const sentSecond = await runRemindersOnce(now);
    expect(sentSecond).toBe(0);

    const missedNotif = await Notification.findOne({
      user: patientId,
      type: 'missed_appointment',
    }).lean();
    expect(missedNotif).toBeTruthy();
    expect(missedNotif?.title).toContain('reschedule');
  });
});
