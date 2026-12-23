import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { connectDb, disconnectDb } from '../src/db';
import { createApp } from '../src/app';
import { seedDemo } from '../src/seeds/data';
import { Audiologist, RefreshToken, Region, Service, User } from '../src/models';

const app = createApp();
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

describe('Google Sign-In, 30-Day Refresh Sessions & Phone Verification Gates', () => {
  beforeAll(async () => {
    await connectDb('memory');
    await seedDemo();
  }, 120_000);

  afterAll(async () => {
    await disconnectDb();
  });

  it('signs in a new client with Google without phone, allows browsing /me, and gates screening & booking until phone OTP is verified', async () => {
    const g = await request(app)
      .post('/api/v1/auth/google')
      .send({ idToken: 'dev:google-client-1:amina@gmail.com:Amina Hassan' });
    expect(g.status).toBe(200);
    expect(g.body.isNewUser).toBe(true);
    expect(g.body.needsRoleSelection).toBe(true);
    expect(g.body.user.email).toBe('amina@gmail.com');
    expect(g.body.user.phone).toBeNull();
    expect(g.body.user.phoneVerified).toBe(false);

    const token = g.body.accessToken as string;

    // Choose client role
    const roleRes = await request(app)
      .post('/api/v1/auth/role')
      .set('Authorization', `Bearer ${token}`)
      .send({ role: 'client' });
    expect(roleRes.status).toBe(200);
    expect(roleRes.body.data.role).toBe('client');

    // Screening evaluation blocked with 403 PHONE_VERIFICATION_REQUIRED
    const screenBlocked = await request(app)
      .post('/api/v1/screening/evaluate')
      .set('Authorization', `Bearer ${token}`)
      .send({ answers: [{ questionId: 'phone', answer: 'no' }] });
    expect(screenBlocked.status).toBe(403);
    expect(screenBlocked.body.error.code).toBe('PHONE_VERIFICATION_REQUIRED');

    // Appointment booking blocked with 403 PHONE_VERIFICATION_REQUIRED
    const aud = await Audiologist.findOne({ isActive: true, verifiedAt: { $ne: null } });
    const bookBlocked = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${token}`)
      .send({
        audiologistId: aud!.id,
        serviceId: String(aud!.services[0]),
        startAt: new Date(Date.now() + 72 * 3600_000).toISOString(),
      });
    expect(bookBlocked.status).toBe(403);
    expect(bookBlocked.body.error.code).toBe('PHONE_VERIFICATION_REQUIRED');

    // Verify phone once via OTP
    const reqOtp = await request(app)
      .post('/api/v1/auth/phone/request-otp')
      .set('Authorization', `Bearer ${token}`)
      .send({ phone: '0711223344' });
    expect(reqOtp.status).toBe(200);

    const verOtp = await request(app)
      .post('/api/v1/auth/phone/verify-otp')
      .set('Authorization', `Bearer ${token}`)
      .send({ phone: '0711223344', code: reqOtp.body.devCode });
    expect(verOtp.status).toBe(200);
    expect(verOtp.body.user.phone).toBe('+255711223344');
    expect(verOtp.body.user.phoneVerified).toBe(true);

    // Screening now succeeds permanently
    const screenOk = await request(app)
      .post('/api/v1/screening/evaluate')
      .set('Authorization', `Bearer ${token}`)
      .send({ answers: [{ questionId: 'phone', answer: 'no' }] });
    expect(screenOk.status).toBe(200);

    // Strictly 1 role per Google account: re-login as specialist must conflict (409)
    const conflictRes = await request(app)
      .post('/api/v1/auth/google')
      .send({ idToken: 'dev:google-client-1:amina@gmail.com:Amina Hassan', role: 'specialist' });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe('ROLE_CONFLICT');
  });

  it('enforces a fixed 30-day refresh token ceiling and revokes on logout', async () => {
    const g = await request(app)
      .post('/api/v1/auth/google')
      .send({ idToken: 'dev:google-session-1:session@gmail.com:Session User', role: 'client' });
    expect(g.status).toBe(200);

    const rt1 = g.body.refreshToken as string;
    const doc1 = await RefreshToken.findOne({ tokenHash: sha(rt1) });
    expect(doc1).toBeTruthy();
    const originalExpiry = doc1!.expiresAt.getTime();
    const thirtyDaysMs = 30 * 24 * 3600_000;
    expect(originalExpiry - Date.now()).toBeGreaterThan(thirtyDaysMs - 60_000);
    expect(originalExpiry - Date.now()).toBeLessThanOrEqual(thirtyDaysMs + 5_000);

    // Rotate refresh token — expiresAt must stay identical (fixed 30-day ceiling, NOT extended)
    const ref = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: rt1 });
    expect(ref.status).toBe(200);
    const rt2 = ref.body.refreshToken as string;
    const doc2 = await RefreshToken.findOne({ tokenHash: sha(rt2) });
    expect(doc2).toBeTruthy();
    expect(doc2!.expiresAt.getTime()).toBe(originalExpiry);

    // Simulate 30 days passing -> refresh must fail with 401
    doc2!.expiresAt = new Date(Date.now() - 1000);
    await doc2!.save();
    const expiredRef = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: rt2 });
    expect(expiredRef.status).toBe(401);

    // Login again and test explicit logout
    const g2 = await request(app)
      .post('/api/v1/auth/google')
      .send({ idToken: 'dev:google-session-1:session@gmail.com:Session User' });
    expect(g2.status).toBe(200);
    expect(g2.body.isNewUser).toBe(false);
    expect(g2.body.needsRoleSelection).toBe(false);

    const lo = await request(app).post('/api/v1/auth/logout').send({ refreshToken: g2.body.refreshToken });
    expect(lo.status).toBe(200);

    const afterLogout = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: g2.body.refreshToken });
    expect(afterLogout.status).toBe(401);
  });

  it('requires phone verification for specialist applications, enforces unique phones, and auto-links legacy records', async () => {
    const region = await Region.findOne();
    const service = await Service.findOne({ isActive: true });

    // Create a legacy phone-only User (pre-Google migration)
    const legacyUser = await User.create({
      phone: '+255788990011',
      name: 'Legacy Doctor',
      consentAcceptedAt: new Date(),
    });
    const existingAud = await Audiologist.findOne({ isActive: true, verifiedAt: { $ne: null } });
    existingAud!.contactPhone = '+255788990011';
    existingAud!.user = null;
    await existingAud!.save();

    // New specialist signs in with Google
    const gSp = await request(app)
      .post('/api/v1/auth/google')
      .send({ idToken: 'dev:google-spec-1:dr.legacy@gmail.com:Dr Legacy', role: 'specialist' });
    expect(gSp.status).toBe(200);
    expect(gSp.body.user.role).toBe('specialist');
    expect(gSp.body.user.phoneVerified).toBe(false);

    // Specialist application blocked before phone verification
    const blocked = await request(app)
      .post('/api/v1/specialist-applications')
      .set('Authorization', `Bearer ${gSp.body.accessToken}`)
      .send({
        name: 'Dr Legacy',
        title: 'ENT Doctor',
        facilityName: 'Dar Hearing Clinic',
        regionId: region!.id,
        serviceIds: [service!.id],
        weeklyHours: [{ dayOfWeek: 1, start: '09:00', end: '16:00' }],
      });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PHONE_VERIFICATION_REQUIRED');

    // Verify phone -> auto-links legacy User & Audiologist!
    const otp1 = await request(app)
      .post('/api/v1/auth/phone/request-otp')
      .set('Authorization', `Bearer ${gSp.body.accessToken}`)
      .send({ phone: '0788990011' });
    expect(otp1.status).toBe(200);

    const ver1 = await request(app)
      .post('/api/v1/auth/phone/verify-otp')
      .set('Authorization', `Bearer ${gSp.body.accessToken}`)
      .send({ phone: '0788990011', code: otp1.body.devCode });
    expect(ver1.status).toBe(200);
    expect(ver1.body.linkedExistingSpecialist).toBe(true);

    const refreshedLegacy = await User.findById(legacyUser._id);
    expect(refreshedLegacy?.deletedAt).toBeTruthy();

    const spMe = await request(app)
      .get('/api/v1/specialist/me')
      .set('Authorization', `Bearer ${gSp.body.accessToken}`);
    expect(spMe.status).toBe(200);
    expect(spMe.body.data.state).toBe('approved');

    // Another Google user cannot claim the same verified phone (409 PHONE_IN_USE)
    const gOther = await request(app)
      .post('/api/v1/auth/google')
      .send({ idToken: 'dev:google-other-2:other@gmail.com:Other User', role: 'client' });
    const dupOtp = await request(app)
      .post('/api/v1/auth/phone/request-otp')
      .set('Authorization', `Bearer ${gOther.body.accessToken}`)
      .send({ phone: '0788990011' });
    expect(dupOtp.status).toBe(409);
    expect(dupOtp.body.error.code).toBe('PHONE_IN_USE');
  });
});
