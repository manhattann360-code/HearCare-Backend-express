import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { config, isProd, isTest } from '../config';
import {
  AdminUser,
  Appointment,
  Audiologist,
  ClinicalRecord,
  HearingAidCheck,
  HelpRequest,
  Notification,
  OtpCode,
  PatientCheckIn,
  RefreshToken,
  ScreeningResult,
  SpecialistApplication,
  User,
} from '../models';
import { AppError, conflict, unauthorized } from '../utils/errors';
import { initials } from '../utils/text';
import { safeSms } from './sms';
import { signAccess } from '../middleware';

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const OTP_TTL_SEC = 5 * 60;
const REFRESH_TTL_MS = 30 * 24 * 3600_000;

export type UserRole = 'client' | 'specialist';

const googleClient = new OAuth2Client();

function configuredGoogleAudiences(): string[] {
  return [
    config.GOOGLE_WEB_CLIENT_ID,
    config.GOOGLE_ANDROID_CLIENT_ID,
    config.GOOGLE_IOS_CLIENT_ID,
  ]
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface VerifiedGoogleProfile {
  googleId: string;
  email: string;
  name: string;
  photoUrl: string | null;
}

/**
 * Verify a Google ID token issued by native Google Sign-In.
 * In non-production test/dev mode when ALLOW_DEV_GOOGLE_TOKEN=true (or NODE_ENV=test),
 * tokens prefixed with "dev:" (format: "dev:<subId>:<email>:<name>") are accepted for automated tests.
 */
export async function verifyGoogleIdToken(idToken: string): Promise<VerifiedGoogleProfile> {
  if (!isProd && (isTest || config.ALLOW_DEV_GOOGLE_TOKEN) && idToken.startsWith('dev:')) {
    const [, sub = '', email = '', ...nameParts] = idToken.split(':');
    const cleanEmail = email.trim().toLowerCase();
    if (!sub.trim() || !cleanEmail.includes('@')) {
      throw unauthorized('Invalid Google sign-in token.');
    }
    return {
      googleId: sub.trim(),
      email: cleanEmail,
      name: nameParts.join(':').trim() || cleanEmail.split('@')[0],
      photoUrl: null,
    };
  }

  const audiences = configuredGoogleAudiences();
  if (audiences.length === 0) {
    throw new AppError(
      503,
      'GOOGLE_AUTH_NOT_CONFIGURED',
      'Google Sign-In is not configured on the server yet.',
    );
  }

  try {
    const ticket = await googleClient.verifyIdToken({
      idToken,
      audience: audiences,
    });
    const payload = ticket.getPayload();
    if (!payload?.sub || !payload.email) {
      throw unauthorized('Could not verify your Google account. Please try again.');
    }
    if (payload.email_verified === false) {
      throw unauthorized('Please use a Google account with a verified email address.');
    }
    return {
      googleId: payload.sub,
      email: payload.email.toLowerCase().trim(),
      name: (payload.name ?? '').trim(),
      photoUrl: payload.picture ?? null,
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw unauthorized('Google sign-in could not be verified. Please try again.');
  }
}

export async function loginWithGoogle(idToken: string, requestedRole?: UserRole) {
  const profile = await verifyGoogleIdToken(idToken);

  let user = await User.findOne({
    $or: [{ googleId: profile.googleId }, { email: profile.email }],
  });

  if (user?.deletedAt) {
    throw new AppError(403, 'FORBIDDEN', 'This account was deleted.');
  }

  let isNewUser = false;
  let needsRoleSelection = false;

  if (user) {
    // Strictly one role per Google account: block role-switching attempts on existing accounts.
    if (requestedRole && user.roleSelectedAt && user.role !== requestedRole) {
      const msg =
        user.role === 'client'
          ? 'This Google account is already registered as a Client. Please use a different Google account to register a Clinic or Specialist.'
          : 'This Google account is already registered as a Clinic / Specialist. Please use a different Google account for a Client account.';
      throw conflict('ROLE_CONFLICT', msg, { existingRole: user.role });
    }

    let dirty = false;
    if (!user.googleId) {
      user.googleId = profile.googleId;
      dirty = true;
    }
    if (!user.email) {
      user.email = profile.email;
      dirty = true;
    }
    if (!user.name && profile.name) {
      user.name = profile.name;
      dirty = true;
    }
    if (!user.photoUrl && profile.photoUrl) {
      user.photoUrl = profile.photoUrl;
      dirty = true;
    }
    if (requestedRole && !user.roleSelectedAt) {
      user.role = requestedRole;
      user.roleSelectedAt = new Date();
      dirty = true;
    }
    if (dirty) await user.save();

    needsRoleSelection = !user.roleSelectedAt;
  } else {
    isNewUser = true;
    const role: UserRole = requestedRole ?? 'client';
    needsRoleSelection = !requestedRole;
    user = await User.create({
      googleId: profile.googleId,
      email: profile.email,
      name: profile.name,
      photoUrl: profile.photoUrl,
      role,
      roleSelectedAt: requestedRole ? new Date() : null,
      consentAcceptedAt: new Date(),
    });
  }

  const tokens = await issueTokens(user.id);
  return {
    ...tokens,
    user: await userDto(user.id),
    isNewUser,
    needsRoleSelection,
  };
}

export async function selectUserRole(userId: string, role: UserRole) {
  const user = await User.findById(userId);
  if (!user || user.deletedAt) throw unauthorized('Please sign in again.');

  if (user.roleSelectedAt && user.role !== role) {
    throw conflict(
      'ROLE_CONFLICT',
      'Your account role is already set. Use a different Google account for another role.',
      { existingRole: user.role },
    );
  }

  user.role = role;
  user.roleSelectedAt = user.roleSelectedAt ?? new Date();
  await user.save();
  return userDto(user.id);
}

export async function requestOtp(phone: string) {
  const since = new Date(Date.now() - 10 * 60_000);
  const recent = await OtpCode.countDocuments({ phone, createdAt: { $gte: since } });
  if (recent >= 3) {
    throw new AppError(429, 'RATE_LIMITED', 'Too many codes requested. Please wait a few minutes and try again.');
  }
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await OtpCode.create({
    phone,
    codeHash: sha(`${phone}:${code}:${config.JWT_SECRET}`),
    expiresAt: new Date(Date.now() + OTP_TTL_SEC * 1000),
  });
  safeSms(phone, `Your HearCare code is ${code}. It expires in 5 minutes. Do not share it.`);
  const exposeDev = isTest || (config.NODE_ENV !== 'production' && config.SMS_PROVIDER === 'console');
  return { ok: true, expiresInSec: OTP_TTL_SEC, ...(exposeDev ? { devCode: code } : {}) };
}

async function consumeOtpCode(phone: string, code: string) {
  const isReview = !!config.REVIEW_PHONE && phone === config.REVIEW_PHONE && code === config.REVIEW_OTP;
  if (isReview) return;

  const otp = await OtpCode.findOne({ phone, consumedAt: null }).sort({ createdAt: -1 });
  if (!otp || otp.expiresAt.getTime() < Date.now()) {
    throw new AppError(400, 'OTP_EXPIRED', 'That code has expired. Please request a new one.');
  }
  if (otp.attempts >= 5) {
    throw new AppError(400, 'OTP_EXPIRED', 'Too many wrong attempts. Please request a new code.');
  }
  const expected = Buffer.from(sha(`${phone}:${code}:${config.JWT_SECRET}`));
  const actual = Buffer.from(otp.codeHash);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    otp.attempts += 1;
    await otp.save();
    throw new AppError(400, 'OTP_INVALID', "That code didn't work. Please try again.");
  }
  otp.consumedAt = new Date();
  await otp.save();
}

export async function requestPhoneVerificationOtp(userId: string, phone: string) {
  const existingGoogleOwner = await User.findOne({
    phone,
    _id: { $ne: userId },
    googleId: { $type: 'string', $gt: '' },
    deletedAt: null,
  }).lean();
  if (existingGoogleOwner) {
    throw conflict(
      'PHONE_IN_USE',
      'This phone number is already verified on another HearCare account.',
    );
  }
  return requestOtp(phone);
}

/**
 * Verifies an OTP for an authenticated Google user, enforces 1 unique phone per Google account,
 * and auto-links any legacy phone-only User / Audiologist / SpecialistApplication records.
 */
export async function verifyPhoneForUser(userId: string, phone: string, code: string) {
  await consumeOtpCode(phone, code);

  const user = await User.findById(userId);
  if (!user || user.deletedAt) throw unauthorized('Please sign in again.');

  const otherOwner = await User.findOne({
    phone,
    _id: { $ne: user._id },
    deletedAt: null,
  });

  if (otherOwner) {
    if (otherOwner.googleId) {
      throw conflict(
        'PHONE_IN_USE',
        'This phone number is already verified on another HearCare account.',
      );
    }

    // Legacy phone-only user exists: merge their history into this Google account and free the phone.
    const legacyId = otherOwner._id;
    await Promise.all([
      Appointment.updateMany({ patient: legacyId }, { $set: { patient: user._id } }),
      ScreeningResult.updateMany({ user: legacyId }, { $set: { user: user._id } }),
      Notification.updateMany({ user: legacyId }, { $set: { user: user._id } }),
      PatientCheckIn.updateMany({ patient: legacyId }, { $set: { patient: user._id } }),
      HearingAidCheck.updateMany({ patient: legacyId }, { $set: { patient: user._id } }),
      HelpRequest.updateMany({ patient: legacyId }, { $set: { patient: user._id } }),
      ClinicalRecord.updateMany({ patient: legacyId }, { $set: { patient: user._id } }),
      RefreshToken.deleteMany({ user: legacyId }),
    ]);

    if (!user.name && otherOwner.name) user.name = otherOwner.name;
    if (!user.region && otherOwner.region) user.region = otherOwner.region;
    if (!user.usesHearingAid && otherOwner.usesHearingAid) {
      user.usesHearingAid = otherOwner.usesHearingAid;
    }
    if (otherOwner.savedArticles?.length) {
      const merged = new Set([
        ...user.savedArticles.map(String),
        ...otherOwner.savedArticles.map(String),
      ]);
      user.savedArticles = [...merged] as any;
    }

    otherOwner.phone = undefined;
    otherOwner.deletedAt = new Date();
    await otherOwner.save();
  }

  user.phone = phone;
  user.phoneVerifiedAt = new Date();

  // Auto-link any legacy SpecialistApplication or Audiologist matching this verified phone.
  const [linkedApp, linkedAud] = await Promise.all([
    SpecialistApplication.findOneAndUpdate(
      { contactPhone: phone, $or: [{ user: null }, { user: { $exists: false } }] },
      { $set: { user: user._id } },
      { new: true },
    ),
    Audiologist.findOneAndUpdate(
      { contactPhone: phone, $or: [{ user: null }, { user: { $exists: false } }] },
      { $set: { user: user._id } },
      { new: true },
    ),
  ]);

  if ((linkedAud || linkedApp) && user.role !== 'specialist') {
    user.role = 'specialist';
    user.roleSelectedAt = user.roleSelectedAt ?? new Date();
  }

  await user.save();

  return {
    user: await userDto(user.id),
    linkedExistingSpecialist: Boolean(linkedAud || linkedApp),
  };
}

/**
 * Issues a 15-minute access JWT and an opaque refresh token.
 * When `fixedExpiresAt` is supplied (during rotation), the original 30-day session ceiling is preserved.
 */
export async function issueTokens(userId: string, fixedExpiresAt?: Date) {
  const refreshToken = crypto.randomBytes(48).toString('base64url');
  const expiresAt = fixedExpiresAt ?? new Date(Date.now() + REFRESH_TTL_MS);
  await RefreshToken.create({
    user: userId,
    tokenHash: sha(refreshToken),
    expiresAt,
  });
  return { accessToken: signAccess(userId), refreshToken };
}

export async function rotateRefresh(token: string) {
  const doc = await RefreshToken.findOneAndDelete({ tokenHash: sha(token) });
  if (!doc || doc.expiresAt.getTime() <= Date.now()) {
    throw new AppError(401, 'UNAUTHORIZED', 'Your session has expired. Please sign in again.');
  }
  const user = await User.findById(doc.user, { deletedAt: 1 }).lean();
  if (!user || user.deletedAt) {
    throw new AppError(401, 'UNAUTHORIZED', 'Your session has expired. Please sign in again.');
  }
  // Fixed 30-day session ceiling: inherit exact original expiresAt rather than extending.
  return issueTokens(String(doc.user), doc.expiresAt);
}

export async function revokeRefresh(token: string) {
  await RefreshToken.deleteOne({ tokenHash: sha(token) });
}

export async function userDto(userId: string) {
  const u = await User.findById(userId).populate<{ region: { _id: any; name: string } | null }>('region', 'name');
  if (!u || u.deletedAt) throw new AppError(401, 'UNAUTHORIZED', 'Please sign in again.');
  return {
    id: u.id,
    email: u.email ?? null,
    photoUrl: u.photoUrl ?? null,
    role: (u.role ?? 'client') as UserRole,
    phone: u.phone ?? null,
    phoneVerified: Boolean(u.phone && u.phoneVerifiedAt),
    phoneVerifiedAt: u.phoneVerifiedAt ? u.phoneVerifiedAt.toISOString() : null,
    name: u.name,
    initials: initials(u.name || u.email || 'HC'),
    regionId: u.region ? String(u.region._id) : null,
    regionName: u.region?.name ?? null,
    language: u.language,
    remindersEnabled: u.remindersEnabled,
    usesHearingAid: Boolean(u.usesHearingAid),
    savedArticleIds: u.savedArticles.map(String),
  };
}

export async function loginAdmin(email: string, password: string) {
  const a = await AdminUser.findOne({ email: email.toLowerCase().trim() });
  if (!a || !(await bcrypt.compare(password, a.passwordHash))) {
    throw new AppError(401, 'UNAUTHORIZED', 'Wrong email or password.');
  }
  return a;
}

/** Create the first admin from env if none exist (works on first boot in production). */
export async function ensureAdmin() {
  if ((await AdminUser.estimatedDocumentCount()) > 0) return;
  await AdminUser.create({
    name: config.ADMIN_NAME,
    email: config.ADMIN_EMAIL.toLowerCase(),
    passwordHash: await bcrypt.hash(config.ADMIN_PASSWORD, 10),
  });
}
