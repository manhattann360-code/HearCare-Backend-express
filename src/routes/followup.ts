import { Router } from 'express';
import multer from 'multer';
import { isValidObjectId } from 'mongoose';
import rateLimit from 'express-rate-limit';
import pdfParse from 'pdf-parse';
import { z } from 'zod';
import { config } from '../config';
import {
  Appointment,
  Audiologist,
  Clinic,
  ClinicalRecord,
  HearingAidCheck,
  HelpRequest,
  PatientCheckIn,
  User,
} from '../models';
import { requireUser, validate } from '../middleware';
import { badRequest, notFound } from '../utils/errors';
import { reqLang } from '../utils/text';
import { appointmentDto } from '../services/dto';
import {
  deletePrivateDocument,
  readPrivateDocumentBuffer,
  savePrivateDocument,
  streamPrivateDocument,
} from '../services/media';
import { notifyUser } from '../services/notify';
import {
  checkAndConsumeAiQuota,
  extractAndExplainClinicalDocument,
  generateClinicalRecordExplanation,
} from '../services/ai';

export const followupRouter = Router();
followupRouter.use(requireUser);

const aiRecordLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: config.NODE_ENV === 'test' ? 1000 : 30,
  standardHeaders: true,
  legacyHeaders: false,
});

const ok = (data: unknown) => ({ data });

const clinicalUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_r, f, cb) =>
    cb(null, f.mimetype === 'application/pdf' || /^image\/(jpeg|jpg|png|webp)$/.test(f.mimetype)),
});

/** Helper: find the User account of an audiologist (matched by contactPhone) so we can send them in-app/push notifications. */
async function findSpecialistUserId(audiologistId: unknown): Promise<string | null> {
  if (!audiologistId || !isValidObjectId(String(audiologistId))) return null;
  const aud = await Audiologist.findById(audiologistId, { contactPhone: 1 }).lean();
  if (!aud?.contactPhone) return null;
  const spUser = await User.findOne({ phone: aud.contactPhone, deletedAt: null }, { _id: 1 }).lean();
  return spUser ? String(spUser._id) : null;
}

/** Helper: find all User accounts of verified specialists belonging to a clinic (or a specific audiologist). */
async function findClinicSpecialistUserIds(clinicId: unknown, audiologistId?: unknown): Promise<string[]> {
  const ids = new Set<string>();
  const phones = new Set<string>();

  if (clinicId && isValidObjectId(String(clinicId))) {
    const auds = await Audiologist.find(
      { clinic: clinicId, verifiedAt: { $ne: null }, isActive: true },
      { contactPhone: 1 },
    ).lean();
    for (const a of auds) {
      if (a.contactPhone) phones.add(a.contactPhone);
    }
  }
  if (audiologistId && isValidObjectId(String(audiologistId))) {
    const aud = await Audiologist.findById(audiologistId, { contactPhone: 1 }).lean();
    if (aud?.contactPhone) phones.add(aud.contactPhone);
  }
  if (!phones.size) return [];

  const users = await User.find({ phone: { $in: [...phones] }, deletedAt: null }, { _id: 1 }).lean();
  for (const u of users) ids.add(String(u._id));
  return [...ids];
}

/** Helper: normalize a clinic name and match it against registered Clinic documents. */
function normalizeClinicName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\b(clinic|hospital|centre|center|ent|audiology|hearing|medical|health|dispensary|polyclinic|tanzania|ltd|limited)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function matchRegisteredClinic(clinicName: string | null | undefined) {
  const cleaned = clinicName?.trim();
  if (!cleaned || cleaned.length < 2) return null;

  // Only match clinics that have at least one active, verified specialist on the platform
  const activeClinicIds = await Audiologist.distinct('clinic', {
    isActive: true,
    verifiedAt: { $ne: null },
    clinic: { $ne: null },
  });
  if (!activeClinicIds.length) return null;

  const clinics = await Clinic.find({ _id: { $in: activeClinicIds } }, { name: 1 }).lean();
  const lower = cleaned.toLowerCase();

  // 1. Exact case-insensitive match
  const exact = clinics.find((c) => c.name.trim().toLowerCase() === lower);
  if (exact) return exact;

  // 2. Direct substring containment (at least 4 chars)
  if (lower.length >= 4) {
    const directSub = clinics.find((c) => {
      const cn = c.name.trim().toLowerCase();
      return cn.length >= 4 && (cn.includes(lower) || lower.includes(cn));
    });
    if (directSub) return directSub;
  }

  // 3. Normalized core-name match
  const normTarget = normalizeClinicName(cleaned);
  if (normTarget.length >= 3) {
    const normMatch = clinics.find((c) => {
      const cn = normalizeClinicName(c.name);
      return cn.length >= 3 && (cn === normTarget || cn.includes(normTarget) || normTarget.includes(cn));
    });
    if (normMatch) return normMatch;
  }

  return null;
}

/** Helper: resolve the patient's most relevant audiologist & clinic (upcoming appointment -> linked clinical record -> latest past appointment). */
async function resolveCareTeam(patientId: string, appointmentId?: string) {
  if (appointmentId && isValidObjectId(appointmentId)) {
    const appt = await Appointment.findOne({ _id: appointmentId, patient: patientId }).lean();
    if (appt) {
      return {
        appointmentId: appt._id,
        audiologistId: appt.audiologist,
        clinicId: appt.clinic,
      };
    }
  }
  const now = new Date();
  const nextAppt = await Appointment.findOne({
    patient: patientId,
    status: 'confirmed',
    startAt: { $gte: now },
  })
    .sort({ startAt: 1 })
    .lean();
  if (nextAppt) {
    return {
      appointmentId: nextAppt._id,
      audiologistId: nextAppt.audiologist,
      clinicId: nextAppt.clinic,
    };
  }
  const linkedRecord = await ClinicalRecord.findOne({
    patient: patientId,
    clinic: { $ne: null },
  })
    .sort({ visitDate: -1, createdAt: -1 })
    .lean();
  if (linkedRecord?.clinic) {
    return {
      appointmentId: null,
      audiologistId: linkedRecord.audiologist ?? null,
      clinicId: linkedRecord.clinic,
    };
  }
  const lastAppt = await Appointment.findOne({ patient: patientId }).sort({ startAt: -1 }).lean();
  if (lastAppt) {
    return {
      appointmentId: null,
      audiologistId: lastAppt.audiologist,
      clinicId: lastAppt.clinic,
    };
  }
  return { appointmentId: null, audiologistId: null, clinicId: null };
}

function serializeCheckIn(doc: any) {
  return {
    id: String(doc._id),
    appointmentId: doc.appointment ? String(doc.appointment) : null,
    audiologistId: doc.audiologist ? String(doc.audiologist) : null,
    hearingStatus: doc.hearingStatus,
    communication: doc.communication,
    symptoms: doc.symptoms ?? [],
    note: doc.note ?? '',
    hasRedFlags: Boolean(doc.hasRedFlags),
    reviewedAt: doc.reviewedAt ? new Date(doc.reviewedAt).toISOString() : null,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date().toISOString(),
  };
}

function serializeHearingAidCheck(doc: any) {
  return {
    id: String(doc._id),
    clinicId: doc.clinic ? String(doc.clinic._id ?? doc.clinic) : null,
    clinicName: doc.clinic?.name ?? '',
    audiologistId: doc.audiologist ? String(doc.audiologist._id ?? doc.audiologist) : null,
    audiologistName: doc.audiologist?.name ?? '',
    dailyHours: doc.dailyHours,
    comfort: doc.comfort,
    sound: doc.sound,
    problems: doc.problems ?? [],
    otherProblemNote: doc.otherProblemNote ?? '',
    status: doc.status,
    clinicResponse: doc.clinicResponse ?? '',
    respondedAt: doc.respondedAt ? new Date(doc.respondedAt).toISOString() : null,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date().toISOString(),
  };
}

function serializeHelpRequest(doc: any) {
  return {
    id: String(doc._id),
    clinicId: doc.clinic ? String(doc.clinic._id ?? doc.clinic) : null,
    clinicName: doc.clinic?.name ?? '',
    audiologistId: doc.audiologist ? String(doc.audiologist._id ?? doc.audiologist) : null,
    audiologistName: doc.audiologist?.name ?? '',
    category: doc.category,
    message: doc.message ?? '',
    preferredContact: doc.preferredContact ?? 'call',
    status: doc.status,
    clinicResponse: doc.clinicResponse ?? '',
    respondedAt: doc.respondedAt ? new Date(doc.respondedAt).toISOString() : null,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date().toISOString(),
  };
}

export function serializeClinicalRecord(doc: any) {
  const clinicObj = doc.clinic && typeof doc.clinic === 'object' ? doc.clinic : null;
  const clinicId = clinicObj?._id ? String(clinicObj._id) : doc.clinic ? String(doc.clinic) : null;
  return {
    id: String(doc._id),
    clinicId,
    clinicMatched: Boolean(clinicId),
    source: doc.source ?? 'patient_upload',
    category: doc.category ?? 'audiogram',
    title: doc.title,
    clinicName: clinicObj?.name || doc.clinicName || '',
    specialistName: doc.specialistName ?? '',
    visitDate: doc.visitDate ? new Date(doc.visitDate).toISOString() : null,
    nextFollowUpDate: doc.nextFollowUpDate ? new Date(doc.nextFollowUpDate).toISOString() : null,
    nextFollowUpReason: doc.nextFollowUpReason ?? '',
    findingsNotes: doc.findingsNotes ?? '',
    managementPlan: doc.managementPlan ?? '',
    remindersEnabled: Boolean(doc.remindersEnabled),
    file: doc.file
      ? {
          fileName: doc.file.fileName,
          mimeType: doc.file.mimeType,
          sizeBytes: doc.file.sizeBytes,
          downloadPath: `/me/clinical-records/${String(doc._id)}/file`,
        }
      : null,
    aiSummary: doc.aiExtraction ?? null,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date().toISOString(),
  };
}

/** Lightweight regex date-hint extractor for digital PDFs (Phase 1 — zero AI cost). */
function extractDateHintsFromText(text: string): {
  suggestedVisitDate: string | null;
  suggestedFollowUpDate: string | null;
  detectedDates: string[];
} {
  const isoDates = new Set<string>();
  const months: Record<string, number> = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
    may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9,
    september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
  };

  const toIso = (y: number, m: number, d: number) => {
    if (y < 2015 || y > 2035 || m < 1 || m > 12 || d < 1 || d > 31) return null;
    return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  };

  // YYYY-MM-DD or YYYY/MM/DD
  for (const m of text.matchAll(/\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/g)) {
    const iso = toIso(Number(m[1]), Number(m[2]), Number(m[3]));
    if (iso) isoDates.add(iso);
  }
  // DD/MM/YYYY or DD-MM-YYYY
  for (const m of text.matchAll(/\b(\d{1,2})[-/](\d{1,2})[-/](20\d{2})\b/g)) {
    const iso = toIso(Number(m[3]), Number(m[2]), Number(m[1]));
    if (iso) isoDates.add(iso);
  }
  // DD Mon YYYY or Mon DD, YYYY
  for (const m of text.matchAll(/\b(\d{1,2})\s+([A-Za-z]{3,9})\s+(20\d{2})\b/g)) {
    const mon = months[m[2].toLowerCase()];
    if (mon) {
      const iso = toIso(Number(m[3]), mon, Number(m[1]));
      if (iso) isoDates.add(iso);
    }
  }

  const sorted = Array.from(isoDates).sort();
  const today = new Date().toISOString().slice(0, 10);
  const pastOrToday = sorted.filter((d) => d <= today);
  const future = sorted.filter((d) => d > today);

  return {
    suggestedVisitDate: pastOrToday[pastOrToday.length - 1] ?? sorted[0] ?? null,
    suggestedFollowUpDate: future[0] ?? null,
    detectedDates: sorted.slice(0, 8),
  };
}

/* ------------------------------ 1. NEXT CARE ------------------------------ */
// GET /api/v1/me/next-care
followupRouter.get('/me/next-care', async (req, res) => {
  const lang = reqLang(req);
  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 3600_000);

  const [upcomingAppt, recentMissed, latestCompleted, upcomingRecord, latestCheckIn, openHelpCount] =
    await Promise.all([
      Appointment.findOne({ patient: req.userId, status: 'confirmed', startAt: { $gte: now } })
        .sort({ startAt: 1 })
        .populate('audiologist', 'name photoUrl'),
      Appointment.findOne({
        patient: req.userId,
        status: 'no_show',
        startAt: { $gte: thirtyDaysAgo },
      })
        .sort({ startAt: -1 })
        .populate('audiologist', 'name photoUrl'),
      Appointment.findOne({ patient: req.userId, status: 'completed' })
        .sort({ startAt: -1 })
        .populate('audiologist', 'name photoUrl'),
      ClinicalRecord.findOne({
        patient: req.userId,
        nextFollowUpDate: { $gte: new Date(now.getTime() - 24 * 3600_000) },
      })
        .sort({ nextFollowUpDate: 1 })
        .lean(),
      PatientCheckIn.findOne({ patient: req.userId }).sort({ createdAt: -1 }).lean(),
      HelpRequest.countDocuments({ patient: req.userId, status: { $in: ['open', 'in_progress'] } }),
    ]);

  // Determine the primary Next Care item to show
  const primaryAppointment = upcomingAppt ?? recentMissed ?? latestCompleted ?? null;

  res.json(
    ok({
      nextAppointment: upcomingAppt ? appointmentDto(upcomingAppt, lang) : null,
      missedAppointment: recentMissed ? appointmentDto(recentMissed, lang) : null,
      latestCompletedAppointment: latestCompleted ? appointmentDto(latestCompleted, lang) : null,
      primaryAppointment: primaryAppointment ? appointmentDto(primaryAppointment, lang) : null,
      upcomingRecordFollowUp: upcomingRecord ? serializeClinicalRecord(upcomingRecord) : null,
      latestCheckIn: latestCheckIn ? serializeCheckIn(latestCheckIn) : null,
      openHelpRequestsCount: openHelpCount,
    }),
  );
});

/* ------------------------------ 3. PATIENT CHECK-IN ------------------------------ */
const checkInSchema = z.object({
  appointmentId: z.string().optional(),
  hearingStatus: z.enum(['better', 'same', 'worse']),
  communication: z.enum(['easy', 'some_difficulty', 'very_difficult']),
  symptoms: z
    .array(z.enum(['pain', 'discharge', 'dizziness', 'tinnitus', 'blocked_ear', 'none']))
    .min(1)
    .default(['none']),
  note: z.string().trim().max(400).optional(),
});

// POST /api/v1/me/check-ins
followupRouter.post('/me/check-ins', validate(checkInSchema), async (req, res) => {
  const b = req.body as z.infer<typeof checkInSchema>;
  const symptoms = b.symptoms.includes('none') && b.symptoms.length > 1
    ? b.symptoms.filter((s) => s !== 'none')
    : b.symptoms;
  const hasRedFlags = symptoms.some((s) => s === 'pain' || s === 'discharge' || s === 'dizziness');
  const careTeam = await resolveCareTeam(req.userId!, b.appointmentId);

  const doc = await PatientCheckIn.create({
    patient: req.userId,
    appointment: careTeam.appointmentId,
    audiologist: careTeam.audiologistId,
    clinic: careTeam.clinicId,
    hearingStatus: b.hearingStatus,
    communication: b.communication,
    symptoms,
    note: b.note ?? '',
    hasRedFlags,
  });

  // Notify linked audiologist if they have a HearCare user account
  const spUserId = await findSpecialistUserId(careTeam.audiologistId);
  if (spUserId) {
    const patient = await User.findById(req.userId, { name: 1, phone: 1 }).lean();
    const who = patient?.name || patient?.phone || 'Patient';
    void notifyUser(spUserId, {
      type: 'check_in',
      title: hasRedFlags ? `Urgent check-in: ${who}` : `Patient check-in: ${who}`,
      body: `Hearing: ${b.hearingStatus} · Symptoms: ${symptoms.join(', ')}`,
      data: { checkInId: String(doc._id), appointmentId: careTeam.appointmentId ? String(careTeam.appointmentId) : '' },
      push: true,
    }).catch(() => {});
  }

  res.status(201).json(ok(serializeCheckIn(doc)));
});

// GET /api/v1/me/check-ins
followupRouter.get('/me/check-ins', async (req, res) => {
  const items = await PatientCheckIn.find({ patient: req.userId }).sort({ createdAt: -1 }).limit(30).lean();
  res.json(ok(items.map(serializeCheckIn)));
});

/* ------------------------------ 4. HEARING-AID CHECK ------------------------------ */
// GET /api/v1/me/care-clinic (Auto-detected primary registered clinic & specialists for this patient)
followupRouter.get('/me/care-clinic', async (req, res) => {
  const careTeam = await resolveCareTeam(req.userId!);
  if (!careTeam.clinicId) {
    return res.json(ok(null));
  }
  const [clinic, auds] = await Promise.all([
    Clinic.findById(careTeam.clinicId).populate('region', 'name').lean(),
    Audiologist.find(
      { clinic: careTeam.clinicId, isActive: true, verifiedAt: { $ne: null } },
      { name: 1, title: 1 },
    )
      .sort({ name: 1 })
      .lean(),
  ]);
  if (!clinic || !auds.length) return res.json(ok(null));

  const specialists = auds.map((a: any) => ({
    id: String(a._id),
    name: a.name,
    title: a.title || 'Audiologist',
  }));
  const preferredSpec =
    (careTeam.audiologistId
      ? specialists.find((s) => s.id === String(careTeam.audiologistId))
      : null) ?? specialists[0];

  res.json(
    ok({
      id: String(clinic._id),
      name: clinic.name,
      regionName: (clinic.region as any)?.name ?? '',
      district: clinic.district ?? '',
      addressLine: clinic.addressLine ?? '',
      phone: clinic.phone ?? '',
      whatsapp: clinic.whatsapp ?? '',
      specialists,
      selectedSpecialist: preferredSpec ?? null,
    }),
  );
});

const hearingAidCheckSchema = z.object({
  clinicId: z.string().trim().optional(),
  audiologistId: z.string().trim().optional(),
  dailyHours: z.coerce.number().min(0).max(24),
  comfort: z.enum(['comfortable', 'some_discomfort', 'very_uncomfortable']),
  sound: z.enum(['clear', 'too_loud', 'too_soft', 'distorted', 'uncomfortable']),
  problems: z
    .array(
      z.enum([
        'whistling_feedback',
        'not_working',
        'battery_charging',
        'bluetooth_phone',
        'ear_mould',
        'insertion_removal',
        'other',
      ]),
    )
    .default([]),
  otherProblemNote: z.string().trim().max(400).optional(),
});

// POST /api/v1/me/hearing-aid-checks
followupRouter.post('/me/hearing-aid-checks', validate(hearingAidCheckSchema), async (req, res) => {
  const b = req.body as z.infer<typeof hearingAidCheckSchema>;
  const careTeam = await resolveCareTeam(req.userId!);

  let targetClinicId = careTeam.clinicId ? String(careTeam.clinicId) : null;
  let targetAudiologistId = careTeam.audiologistId ? String(careTeam.audiologistId) : null;

  if (b.clinicId) {
    if (!isValidObjectId(b.clinicId)) throw badRequest('Please select a valid registered clinic.');
    const exists = await Clinic.exists({ _id: b.clinicId });
    if (!exists) throw badRequest('The selected clinic was not found.');
    // If patient explicitly switched to another clinic, don't attach an audiologist from a different clinic
    if (targetClinicId !== b.clinicId) {
      targetAudiologistId = null;
    }
    targetClinicId = b.clinicId;
  }

  if (b.audiologistId && isValidObjectId(b.audiologistId)) {
    targetAudiologistId = b.audiologistId;
  }

  if (!targetClinicId) {
    throw badRequest('Please select a registered clinic to receive your hearing-aid report.');
  }

  // If no specific doctor was chosen and the clinic has a single verified specialist, link them automatically
  if (!targetAudiologistId) {
    const clinicAuds = await Audiologist.find(
      { clinic: targetClinicId, isActive: true, verifiedAt: { $ne: null } },
      { _id: 1 },
    )
      .limit(2)
      .lean();
    if (clinicAuds.length === 1) {
      targetAudiologistId = String(clinicAuds[0]._id);
    }
  }

  // Ensure user is flagged as a hearing-aid user
  await User.updateOne({ _id: req.userId }, { $set: { usesHearingAid: true } });

  const doc = await HearingAidCheck.create({
    patient: req.userId,
    audiologist: targetAudiologistId,
    clinic: targetClinicId,
    dailyHours: b.dailyHours,
    comfort: b.comfort,
    sound: b.sound,
    problems: b.problems,
    otherProblemNote: b.otherProblemNote ?? '',
  });

  const populated = await HearingAidCheck.findById(doc._id)
    .populate('clinic', 'name')
    .populate('audiologist', 'name')
    .lean();

  const specialistUserIds = await findClinicSpecialistUserIds(targetClinicId, targetAudiologistId);
  if (specialistUserIds.length > 0) {
    const patient = await User.findById(req.userId, { name: 1, phone: 1 }).lean();
    const who = patient?.name || patient?.phone || 'Patient';
    const summary = b.problems.length
      ? b.problems.map((p) => p.replace(/_/g, ' ')).join(', ')
      : b.sound !== 'clear'
        ? `Sound: ${b.sound.replace(/_/g, ' ')}`
        : `Comfort: ${b.comfort.replace(/_/g, ' ')}`;
    await Promise.all(
      specialistUserIds.map((spUserId) =>
        notifyUser(spUserId, {
          type: 'hearing_aid_alert',
          title: `Hearing-aid report: ${who}`,
          body: summary,
          data: { hearingAidCheckId: String(doc._id) },
          push: true,
        }).catch(() => {}),
      ),
    );
  }

  res.status(201).json(ok(serializeHearingAidCheck(populated ?? doc)));
});

// GET /api/v1/me/hearing-aid-checks
followupRouter.get('/me/hearing-aid-checks', async (req, res) => {
  const items = await HearingAidCheck.find({ patient: req.userId })
    .sort({ createdAt: -1 })
    .limit(30)
    .populate('clinic', 'name')
    .populate('audiologist', 'name')
    .lean();
  res.json(ok(items.map(serializeHearingAidCheck)));
});

/* ------------------------------ 5. NEED HELP ------------------------------ */
const helpRequestSchema = z.object({
  category: z.enum(['hearing', 'hearing_aid', 'bluetooth_phone', 'ear_problem', 'appointment', 'talk_to_clinic']),
  message: z.string().trim().max(500).optional(),
  preferredContact: z.enum(['call', 'whatsapp', 'in_app']).default('call'),
  clinicId: z.string().optional(),
  audiologistId: z.string().optional(),
});

// POST /api/v1/me/help-requests
followupRouter.post('/me/help-requests', validate(helpRequestSchema), async (req, res) => {
  const b = req.body as z.infer<typeof helpRequestSchema>;
  const careTeam = await resolveCareTeam(req.userId!);

  const clinicId =
    b.clinicId && isValidObjectId(b.clinicId) ? b.clinicId : careTeam.clinicId;
  const audiologistId =
    b.audiologistId && isValidObjectId(b.audiologistId) ? b.audiologistId : careTeam.audiologistId;

  const doc = await HelpRequest.create({
    patient: req.userId,
    clinic: clinicId,
    audiologist: audiologistId,
    category: b.category,
    message: b.message ?? '',
    preferredContact: b.preferredContact,
  });

  const populated = await HelpRequest.findById(doc._id)
    .populate('clinic', 'name')
    .populate('audiologist', 'name')
    .lean();

  const spUserId = await findSpecialistUserId(audiologistId);
  if (spUserId) {
    const patient = await User.findById(req.userId, { name: 1, phone: 1 }).lean();
    const who = patient?.name || patient?.phone || 'Patient';
    void notifyUser(spUserId, {
      type: 'help_request',
      title: `Help request (${b.category.replace(/_/g, ' ')}): ${who}`,
      body: b.message?.trim() || 'Patient requested clinic support.',
      data: { helpRequestId: String(doc._id) },
      push: true,
    }).catch(() => {});
  }

  res.status(201).json(ok(serializeHelpRequest(populated ?? doc)));
});

// GET /api/v1/me/help-requests
followupRouter.get('/me/help-requests', async (req, res) => {
  const items = await HelpRequest.find({ patient: req.userId })
    .sort({ createdAt: -1 })
    .limit(30)
    .populate('clinic', 'name')
    .populate('audiologist', 'name')
    .lean();
  res.json(ok(items.map(serializeHelpRequest)));
});

/* ------------------------------ 7. CLINICAL RECORDS (PASSPORT UPLOADS) ------------------------------ */
const optionalDateField = z
  .preprocess((v) => (v === '' || v === null || v === undefined ? null : v), z.coerce.date().nullable())
  .optional();

const createClinicalRecordSchema = z.object({
  category: z.enum(['audiogram', 'ent_report', 'hearing_aid', 'follow_up_plan', 'other']).optional(),
  title: z.string().trim().max(140).optional(),
  clinicId: z.string().trim().optional(),
  clinicName: z.string().trim().max(140).optional(),
  specialistName: z.string().trim().max(140).optional(),
  visitDate: optionalDateField,
  nextFollowUpDate: optionalDateField,
  nextFollowUpReason: z.string().trim().max(200).optional(),
  findingsNotes: z.string().trim().max(1500).optional(),
  managementPlan: z.string().trim().max(1500).optional(),
  remindersEnabled: z
    .preprocess((v) => (v === 'false' || v === false ? false : true), z.boolean())
    .optional(),
  autoExtract: z
    .preprocess((v) => (v === 'false' || v === false ? false : true), z.boolean())
    .optional(),
});

// POST /api/v1/me/clinical-records/extract-hints (optional PDF date-hint helper)
followupRouter.post('/me/clinical-records/extract-hints', clinicalUpload.single('file'), async (req, res) => {
  if (!req.file) throw badRequest('Please choose a PDF or image file.');
  if (req.file.mimetype !== 'application/pdf') {
    return res.json(ok({ suggestedVisitDate: null, suggestedFollowUpDate: null, detectedDates: [] }));
  }
  try {
    const parsed = await pdfParse(req.file.buffer);
    const hints = extractDateHintsFromText(parsed.text || '');
    res.json(ok(hints));
  } catch {
    res.json(ok({ suggestedVisitDate: null, suggestedFollowUpDate: null, detectedDates: [] }));
  }
});

// POST /api/v1/me/clinical-records
followupRouter.post('/me/clinical-records', clinicalUpload.single('file'), async (req, res) => {
  const parsed = createClinicalRecordSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    throw badRequest(parsed.error.issues[0]?.message || 'Please check the clinical report details.');
  }
  const b = parsed.data;
  const lang = reqLang(req);

  if (!req.file && (!b.title || b.title.trim().length < 2)) {
    throw badRequest('Please attach a report file or enter a report title.');
  }

  let fileMeta = null;
  let aiExtracted = false;
  let extracted: Awaited<ReturnType<typeof extractAndExplainClinicalDocument>>['extracted'] | null = null;
  let initialAiSummary: Record<string, any> | null = null;

  if (req.file) {
    fileMeta = await savePrivateDocument(req.file.buffer, req.file.originalname, req.file.mimetype);

    if (b.autoExtract !== false) {
      try {
        await checkAndConsumeAiQuota(req.userId!);
        const result = await extractAndExplainClinicalDocument(
          {
            buffer: req.file.buffer,
            contentType: req.file.mimetype,
            fileName: req.file.originalname || fileMeta.fileName,
          },
          lang,
        );
        extracted = result.extracted;
        initialAiSummary = { [lang]: result.explanation };
        aiExtracted = true;
      } catch {
        // Never fail the patient's upload if AI is unavailable or quota is reached.
        // Fall back to lightweight PDF date hints if available.
        if (req.file.mimetype === 'application/pdf') {
          try {
            const pdfData = await pdfParse(req.file.buffer);
            const hints = extractDateHintsFromText(pdfData.text || '');
            extracted = {
              title: '',
              category: 'audiogram',
              clinicName: '',
              specialistName: '',
              visitDate: hints.suggestedVisitDate,
              nextFollowUpDate: hints.suggestedFollowUpDate,
              nextFollowUpReason: '',
              findingsNotes: '',
              managementPlan: '',
            };
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  const fallbackTitle = req.file?.originalname
    ? req.file.originalname.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 120)
    : '';
  const finalTitle =
    b.title?.trim() ||
    extracted?.title?.trim() ||
    fallbackTitle ||
    (lang === 'sw' ? 'Ripoti ya Kliniki ya Usikivu' : 'Hearing Clinic Report');

  const parsedExtractedVisit = extracted?.visitDate ? new Date(`${extracted.visitDate}T00:00:00Z`) : null;
  const parsedExtractedNext = extracted?.nextFollowUpDate
    ? new Date(`${extracted.nextFollowUpDate}T00:00:00Z`)
    : null;

  const addUtcMonths = (base: Date, months: number) => {
    const year = base.getUTCFullYear();
    const month = base.getUTCMonth() + months;
    const day = base.getUTCDate();
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return new Date(Date.UTC(year, month, Math.min(day, lastDay)));
  };

  const finalVisitDate =
    b.visitDate ??
    (parsedExtractedVisit && !Number.isNaN(parsedExtractedVisit.getTime()) ? parsedExtractedVisit : new Date());
  const finalNextFollowUpDate =
    b.nextFollowUpDate !== undefined
      ? b.nextFollowUpDate
      : parsedExtractedNext && !Number.isNaN(parsedExtractedNext.getTime())
        ? parsedExtractedNext
        : addUtcMonths(finalVisitDate, 3);

  let matchedClinic: { _id: any; name: string } | null = null;
  if (b.clinicId && isValidObjectId(b.clinicId)) {
    matchedClinic = await Clinic.findById(b.clinicId, { name: 1 }).lean();
  }
  const rawClinicName = b.clinicName?.trim() || extracted?.clinicName || '';
  if (!matchedClinic && rawClinicName) {
    matchedClinic = await matchRegisteredClinic(rawClinicName);
  }

  const doc = await ClinicalRecord.create({
    patient: req.userId,
    clinic: matchedClinic?._id ?? null,
    source: 'patient_upload',
    category: b.category ?? extracted?.category ?? 'audiogram',
    title: finalTitle,
    clinicName: matchedClinic?.name || rawClinicName,
    specialistName: b.specialistName?.trim() || extracted?.specialistName || '',
    visitDate: finalVisitDate,
    nextFollowUpDate: finalNextFollowUpDate,
    nextFollowUpReason: b.nextFollowUpReason?.trim() || extracted?.nextFollowUpReason || '',
    findingsNotes: b.findingsNotes?.trim() || extracted?.findingsNotes || '',
    managementPlan: b.managementPlan?.trim() || extracted?.managementPlan || '',
    remindersEnabled: b.remindersEnabled ?? true,
    file: fileMeta,
    aiExtraction: initialAiSummary,
  });

  if (matchedClinic && finalNextFollowUpDate) {
    const specialistUserIds = await findClinicSpecialistUserIds(matchedClinic._id);
    if (specialistUserIds.length > 0) {
      const patient = await User.findById(req.userId, { name: 1, phone: 1 }).lean();
      const who = patient?.name || patient?.phone || 'Patient';
      await Promise.all(
        specialistUserIds.map((spUserId) =>
          notifyUser(spUserId, {
            type: 'check_in',
            title: `New client follow-up linked: ${who}`,
            body: `${finalTitle} · Follow-up on ${finalNextFollowUpDate.toISOString().slice(0, 10)}`,
            data: { clinicalRecordId: String(doc._id) },
            push: true,
          }).catch(() => {}),
        ),
      );
    }
  }

  res.status(201).json({ data: serializeClinicalRecord(doc), aiExtracted });
});

// GET /api/v1/me/clinical-records
followupRouter.get('/me/clinical-records', async (req, res) => {
  const items = await ClinicalRecord.find({ patient: req.userId })
    .sort({ visitDate: -1, createdAt: -1 })
    .limit(50)
    .populate('clinic', 'name')
    .lean();
  res.json(ok(items.map(serializeClinicalRecord)));
});

// GET /api/v1/me/clinical-records/:id
followupRouter.get('/me/clinical-records/:id', async (req, res) => {
  if (!isValidObjectId(req.params.id)) throw notFound('Clinical record not found.');
  const doc = await ClinicalRecord.findOne({ _id: req.params.id, patient: req.userId })
    .populate('clinic', 'name')
    .lean();
  if (!doc) throw notFound('Clinical record not found.');
  res.json(ok(serializeClinicalRecord(doc)));
});

// PATCH /api/v1/me/clinical-records/:id
const updateClinicalRecordSchema = z.object({
  title: z.string().trim().min(2).max(140).optional(),
  category: z.enum(['audiogram', 'ent_report', 'hearing_aid', 'follow_up_plan', 'other']).optional(),
  clinicId: z.string().trim().nullable().optional(),
  audiologistId: z.string().trim().nullable().optional(),
  clinicName: z.string().trim().max(140).optional(),
  specialistName: z.string().trim().max(140).optional(),
  visitDate: z.coerce.date().optional(),
  nextFollowUpDate: z.preprocess(
    (v) => (v === '' || v === null ? null : v),
    z.coerce.date().nullable(),
  ).optional(),
  nextFollowUpReason: z.string().trim().max(200).optional(),
  findingsNotes: z.string().trim().max(1500).optional(),
  managementPlan: z.string().trim().max(1500).optional(),
  remindersEnabled: z.boolean().optional(),
});

followupRouter.patch('/me/clinical-records/:id', validate(updateClinicalRecordSchema), async (req, res) => {
  if (!isValidObjectId(req.params.id)) throw notFound('Clinical record not found.');
  const doc = await ClinicalRecord.findOne({ _id: req.params.id, patient: req.userId });
  if (!doc) throw notFound('Clinical record not found.');

  const b = req.body as z.infer<typeof updateClinicalRecordSchema>;
  if (b.nextFollowUpDate !== undefined) {
    doc.nextFollowUpDate = b.nextFollowUpDate;
    doc.set('reminders', { sent7d: false, sent24h: false, sentDayOf: false });
  }
  if (b.clinicId !== undefined) {
    if (b.clinicId === null || b.clinicId === '') {
      doc.clinic = null;
      doc.audiologist = null;
    } else {
      if (!isValidObjectId(b.clinicId)) throw badRequest('Invalid clinic selected.');
      const foundClinic = await Clinic.findById(b.clinicId, { name: 1 }).lean();
      if (!foundClinic) throw notFound('Selected clinic not found.');
      doc.clinic = foundClinic._id;
      doc.clinicName = foundClinic.name;
      if (b.audiologistId && isValidObjectId(b.audiologistId)) {
        const foundAud = await Audiologist.findOne(
          { _id: b.audiologistId, clinic: foundClinic._id, isActive: true, verifiedAt: { $ne: null } },
          { name: 1 },
        ).lean();
        if (foundAud) {
          doc.audiologist = foundAud._id;
          doc.specialistName = foundAud.name;
        }
      } else {
        const clinicAuds = await Audiologist.find(
          { clinic: foundClinic._id, isActive: true, verifiedAt: { $ne: null } },
          { name: 1 },
        )
          .limit(2)
          .lean();
        if (clinicAuds.length === 1) {
          doc.audiologist = clinicAuds[0]._id;
          doc.specialistName = clinicAuds[0].name;
        } else {
          doc.audiologist = null;
        }
      }
    }
  } else if (b.clinicName !== undefined) {
    doc.clinicName = b.clinicName;
    const matched = await matchRegisteredClinic(b.clinicName);
    doc.clinic = matched ? matched._id : null;
  }
  if (b.title !== undefined) doc.title = b.title;
  if (b.category !== undefined) doc.category = b.category;
  if (b.specialistName !== undefined) doc.specialistName = b.specialistName;
  if (b.visitDate !== undefined) doc.visitDate = b.visitDate;
  if (b.nextFollowUpReason !== undefined) doc.nextFollowUpReason = b.nextFollowUpReason;
  if (b.findingsNotes !== undefined) doc.findingsNotes = b.findingsNotes;
  if (b.managementPlan !== undefined) doc.managementPlan = b.managementPlan;
  if (b.remindersEnabled !== undefined) doc.remindersEnabled = b.remindersEnabled;

  await doc.save();
  const populated = await ClinicalRecord.findById(doc._id).populate('clinic', 'name').lean();
  res.json(ok(serializeClinicalRecord(populated ?? doc)));
});

// DELETE /api/v1/me/clinical-records/:id
followupRouter.delete('/me/clinical-records/:id', async (req, res) => {
  if (!isValidObjectId(req.params.id)) throw notFound('Clinical record not found.');
  const doc = await ClinicalRecord.findOneAndDelete({ _id: req.params.id, patient: req.userId });
  if (!doc) throw notFound('Clinical record not found.');
  if (doc.file?.mediaId) {
    await deletePrivateDocument(doc.file.mediaId);
  }
  res.json(ok({ ok: true }));
});

// GET /api/v1/me/clinical-records/:id/file (Authenticated private file stream)
followupRouter.get('/me/clinical-records/:id/file', async (req, res) => {
  if (!isValidObjectId(req.params.id)) throw notFound('Clinical record not found.');
  const doc = await ClinicalRecord.findOne({ _id: req.params.id, patient: req.userId }).lean();
  if (!doc || !doc.file?.mediaId) throw notFound('File not found.');

  const found = await streamPrivateDocument(doc.file.mediaId);
  if (!found) throw notFound('File not found.');

  res.setHeader('Content-Type', found.contentType);
  res.setHeader('Content-Length', String(found.length));
  res.setHeader('Content-Disposition', `inline; filename="${found.fileName}"`);
  res.setHeader('Cache-Control', 'private, max-age=300');
  found.stream.pipe(res);
});

// POST /api/v1/me/clinical-records/:id/explain - On-demand Gemini multimodal report explanation
followupRouter.post('/me/clinical-records/:id/explain', aiRecordLimiter, async (req, res) => {
  if (!isValidObjectId(req.params.id)) throw notFound('Clinical record not found.');
  const lang = reqLang(req);
  const doc = await ClinicalRecord.findOne({ _id: req.params.id, patient: req.userId });
  if (!doc) throw notFound('Clinical record not found.');

  const existing = (doc.aiExtraction as Record<string, any> | null)?.[lang];
  if (existing) {
    return res.json({ data: existing, cached: true });
  }

  await checkAndConsumeAiQuota(req.userId!);

  let fileData: { buffer: Buffer; contentType: string; fileName: string } | null = null;
  if (doc.file?.mediaId) {
    fileData = await readPrivateDocumentBuffer(doc.file.mediaId);
  }

  const explanation = await generateClinicalRecordExplanation(doc.toObject(), fileData, lang);
  const nextExtraction = { ...((doc.aiExtraction as Record<string, any>) ?? {}), [lang]: explanation };
  doc.aiExtraction = nextExtraction;
  doc.markModified('aiExtraction');
  await doc.save();

  res.json({ data: explanation, cached: false });
});
