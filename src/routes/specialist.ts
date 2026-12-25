import { Router } from 'express';
import multer from 'multer';
import { isValidObjectId } from 'mongoose';
import { z } from 'zod';
import {
  Appointment,
  Audiologist,
  ClinicalRecord,
  HearingAidCheck,
  HelpRequest,
  PatientCheckIn,
  Service,
  SpecialistApplication,
  User,
} from '../models';
import { requireUser, validate, zodToError } from '../middleware';
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../utils/errors';
import { loc, reqLang } from '../utils/text';
import { eatDateString, eatDayStartUtc, isDateString, longDateTime, MS } from '../utils/time';
import { cancelAppointment, createAppointment } from '../services/booking';
import { freeSlotsByDate, slotDto } from '../services/slots';
import { absUrl, toRelativeMedia } from '../services/content';
import { saveImage } from '../services/media';
import { notifyUser } from '../services/notify';

export const specialistRouter = Router();
specialistRouter.use(requireUser);

const ok = (data: unknown) => ({ data });
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use time like 09:00');
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use date like 2026-12-01');

const profilePhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_r, f, cb) => cb(null, /^image\/(jpeg|png|webp)$/.test(f.mimetype)),
});

async function resolveSpecialist(userId: string) {
  const user = await User.findById(userId);
  if (!user) throw unauthorized();

  const matchOr: Record<string, unknown>[] = [{ user: user._id }];
  if (user.phone) matchOr.push({ contactPhone: user.phone });

  const application = await SpecialistApplication.findOne({ $or: matchOr })
    .sort({ createdAt: -1 })
    .populate('region', 'name')
    .populate('services', 'name');

  let audiologist = application?.approvedAudiologist
    ? await Audiologist.findById(application.approvedAudiologist)
        .populate('clinic', 'name')
        .populate('services', 'name')
    : null;

  if (!audiologist) {
    audiologist = await Audiologist.findOne({
      $or: matchOr,
      verifiedAt: { $ne: null },
    })
      .populate('clinic', 'name')
      .populate('services', 'name');
  }

  let state: 'none' | 'pending' | 'rejected' | 'approved' = 'none';
  if (audiologist) {
    state = 'approved';
  } else if (application?.status === 'pending') {
    state = 'pending';
  } else if (application?.status === 'rejected') {
    state = 'rejected';
  }

  return { user, application, audiologist, state };
}

function serializeAudiologist(aud: any) {
  if (!aud) return null;
  return {
    id: aud.id,
    name: aud.name,
    title: aud.title || 'Audiologist',
    photoUrl: absUrl(aud.photoUrl),
    bio: { en: aud.bio?.en ?? '', sw: aud.bio?.sw ?? '' },
    clinicName: aud.clinic?.name ?? aud.clinicName ?? '',
    languages: aud.languages ?? ['en', 'sw'],
    services: (aud.services ?? []).map((s: any) => ({
      id: String(s?._id ?? s),
      name: s?.name ? { en: s.name.en ?? '', sw: s.name.sw ?? '' } : undefined,
    })),
    slotMinutes: aud.slotMinutes ?? 60,
    weeklyHours: (aud.weeklyHours ?? []).map((w: any) => ({
      dayOfWeek: w.dayOfWeek,
      start: w.start,
      end: w.end,
    })),
    timeOff: (aud.timeOff ?? []).map((t: any, idx: number) => ({
      index: idx,
      from: t.from,
      to: t.to,
      reason: t.reason ?? '',
    })),
    isActive: Boolean(aud.isActive),
    contactPhone: aud.contactPhone ?? '',
  };
}

function serializeApplication(app: any) {
  if (!app) return null;
  return {
    id: app.id,
    status: app.status,
    name: app.name,
    title: app.title || 'Audiologist',
    facilityName: app.facilityName,
    regionName: app.region?.name ?? '',
    contactPhone: app.contactPhone,
    rejectionReason: app.rejectionReason ?? '',
    adminNotes: app.adminNotes ?? '',
    reviewedAt: app.reviewedAt ? app.reviewedAt.toISOString() : null,
    createdAt: app.createdAt?.toISOString?.() ?? new Date().toISOString(),
  };
}

async function requireApprovedAudiologist(userId: string) {
  const ctx = await resolveSpecialist(userId);
  if (!ctx.audiologist) {
    throw forbidden('Your specialist account is not approved yet.');
  }
  return { user: ctx.user, audiologist: ctx.audiologist };
}

async function ownApptById(apptId: string, audId: any) {
  if (!isValidObjectId(apptId)) throw notFound('Appointment not found.');
  const appt = await Appointment.findOne({ _id: apptId, audiologist: audId });
  if (!appt) throw notFound('Appointment not found.');
  return appt;
}

// GET /api/v1/specialist/me
specialistRouter.get('/me', async (req, res) => {
  const ctx = await resolveSpecialist(req.userId!);
  res.json(
    ok({
      state: ctx.state,
      application: serializeApplication(ctx.application),
      audiologist: serializeAudiologist(ctx.audiologist),
    }),
  );
});

// GET /api/v1/specialist/appointments?scope=today|upcoming|past
specialistRouter.get('/appointments', async (req, res) => {
  const lang = reqLang(req);
  const { audiologist } = await requireApprovedAudiologist(req.userId!);
  const scope = String(req.query.scope ?? 'upcoming');
  const now = new Date();
  const filter: Record<string, any> = { audiologist: audiologist._id };
  let sortDir: 1 | -1 = 1;

  if (scope === 'today') {
    const start = eatDayStartUtc(eatDateString(now));
    filter.startAt = { $gte: start, $lt: new Date(start.getTime() + MS.DAY) };
    sortDir = 1;
  } else if (scope === 'past') {
    filter.$or = [
      { status: { $in: ['completed', 'cancelled', 'no_show'] } },
      { startAt: { $lt: now } },
    ];
    sortDir = -1;
  } else {
    filter.status = 'confirmed';
    filter.startAt = { $gte: now };
    sortDir = 1;
  }

  const items = await Appointment.find(filter)
    .sort({ startAt: sortDir })
    .limit(100)
    .populate('patient', 'name phone usesHearingAid');

  // Attach latest check-in per patient (within 14 days) so audiologist sees pre-visit status
  const patientIds = Array.from(
    new Set(items.map((a: any) => String(a.patient?._id ?? a.patient)).filter(Boolean)),
  );
  const recentCheckIns = patientIds.length
    ? await PatientCheckIn.find({
        patient: { $in: patientIds },
        createdAt: { $gte: new Date(now.getTime() - 14 * MS.DAY) },
      })
        .sort({ createdAt: -1 })
        .lean()
    : [];
  const latestCheckInByPatient = new Map<string, any>();
  for (const ci of recentCheckIns) {
    const pid = String(ci.patient);
    if (!latestCheckInByPatient.has(pid)) latestCheckInByPatient.set(pid, ci);
  }

  res.json(
    ok(
      items.map((a: any) => {
        const pid = String(a.patient?._id ?? a.patient);
        const ci = latestCheckInByPatient.get(pid);
        return {
          id: a.id,
          status: a.status,
          startAt: a.startAt.toISOString(),
          endAt: a.endAt.toISOString(),
          patient: {
            id: pid,
            name: a.patient?.name || '',
            phone: a.patient?.phone || '',
            usesHearingAid: Boolean(a.patient?.usesHearingAid),
          },
          serviceId: String(a.service),
          serviceName: loc(a.snap?.serviceName, lang),
          bookedFor: a.bookedFor ?? { type: 'self', name: '', ageYears: null },
          note: a.note ?? '',
          followUpReason: a.followUpReason ?? '',
          followUpOutcome: a.followUpOutcome
            ? {
                completedAt: a.followUpOutcome.completedAt?.toISOString?.() ?? null,
                interventions: a.followUpOutcome.interventions ?? [],
                otherInterventionNote: a.followUpOutcome.otherInterventionNote ?? '',
                recommendations: a.followUpOutcome.recommendations ?? '',
                nextAppointmentDate: a.followUpOutcome.nextAppointmentDate?.toISOString?.() ?? null,
                nextAppointmentId: a.followUpOutcome.nextAppointmentId
                  ? String(a.followUpOutcome.nextAppointmentId)
                  : null,
                nextCareReason: a.followUpOutcome.nextCareReason ?? '',
              }
            : null,
          latestCheckIn: ci
            ? {
                id: String(ci._id),
                hearingStatus: ci.hearingStatus,
                communication: ci.communication,
                symptoms: ci.symptoms ?? [],
                note: ci.note ?? '',
                hasRedFlags: Boolean(ci.hasRedFlags),
                createdAt: ci.createdAt?.toISOString?.() ?? null,
              }
            : null,
          cancelledBy: a.cancelledBy ?? null,
          cancelReason: a.cancelReason ?? null,
        };
      }),
    ),
  );
});

const followUpOutcomeSchema = z.object({
  interventions: z
    .array(
      z.enum([
        'assessment_performed',
        'hearing_aid_checked',
        'fine_tuning_performed',
        'problem_addressed',
        'counseling_provided',
        'other_intervention',
      ]),
    )
    .optional(),
  otherInterventionNote: z.string().trim().max(300).optional(),
  recommendations: z.string().trim().max(1000).optional(),
  nextAppointmentDate: z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? null : v),
    z.coerce.date().nullable(),
  ).optional(),
  nextCareReason: z.string().trim().max(200).optional(),
  bookNextSlotStartAt: z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? null : v),
    z.coerce.date().nullable(),
  ).optional(),
});

// POST /api/v1/specialist/appointments/:id/complete (with optional structured Follow-Up Outcome)
specialistRouter.post(
  '/appointments/:id/complete',
  validate(followUpOutcomeSchema),
  async (req, res) => {
    const lang = reqLang(req);
    const { audiologist } = await requireApprovedAudiologist(req.userId!);
    const appt = await ownApptById(String(req.params.id), audiologist._id);
    if (appt.status !== 'confirmed') {
      throw conflict('VALIDATION_ERROR', 'Only confirmed appointments can be completed.');
    }

    const b = req.body as z.infer<typeof followUpOutcomeSchema>;
    const hasOutcomePayload = Boolean(
      (b.interventions && b.interventions.length > 0) ||
        b.recommendations?.trim() ||
        b.nextAppointmentDate ||
        b.bookNextSlotStartAt,
    );

    let nextAppointmentId: any = null;
    let nextAppointmentDate = b.nextAppointmentDate ?? null;

    if (b.bookNextSlotStartAt) {
      const nextAppt = await createAppointment(
        String(appt.patient),
        {
          audiologistId: String(audiologist._id),
          serviceId: String(appt.service),
          startAt: b.bookNextSlotStartAt,
          bookedFor: appt.bookedFor as any,
          followUpReason: b.nextCareReason || 'Follow-up review',
          remindersEnabled: appt.remindersEnabled,
        },
        lang,
        { skipLimit: true },
      );
      nextAppointmentId = nextAppt._id;
      nextAppointmentDate = nextAppt.startAt;
    }

    appt.status = 'completed';
    if (hasOutcomePayload) {
      const interventions = b.interventions ?? [];
      appt.set('followUpOutcome', {
        completedAt: new Date(),
        completedBy: audiologist._id,
        interventions,
        otherInterventionNote: b.otherInterventionNote ?? '',
        recommendations: b.recommendations ?? '',
        nextAppointmentDate,
        nextAppointmentId,
        nextCareReason: b.nextCareReason ?? '',
      });

      // Auto-enable hearing-aid mode if audiologist checked/tuned a hearing aid
      if (
        interventions.includes('hearing_aid_checked') ||
        interventions.includes('fine_tuning_performed')
      ) {
        await User.updateOne({ _id: appt.patient }, { $set: { usesHearingAid: true } });
      }

      // Also save a clinic_outcome ClinicalRecord in the patient's Passport if a target follow-up date was set without direct booking
      if (nextAppointmentDate && !nextAppointmentId) {
        await ClinicalRecord.create({
          patient: appt.patient,
          clinic: audiologist.clinic?._id ?? audiologist.clinic ?? null,
          audiologist: audiologist._id,
          source: 'clinic_outcome',
          category: 'follow_up_plan',
          title: b.nextCareReason?.trim() || 'Audiology Follow-Up Summary',
          clinicName: (audiologist.clinic as any)?.name || appt.snap?.clinicName || '',
          specialistName: audiologist.name,
          visitDate: appt.startAt,
          nextFollowUpDate: nextAppointmentDate,
          nextFollowUpReason: b.nextCareReason ?? '',
          findingsNotes: interventions.join(', '),
          managementPlan: b.recommendations ?? '',
          remindersEnabled: true,
        });
      }

      // Notify patient that their follow-up outcome is ready
      const patientDoc = await User.findById(appt.patient, { language: 1 }).lean();
      const pLang = patientDoc?.language === 'sw' ? 'sw' : 'en';
      void notifyUser(String(appt.patient), {
        type: 'follow_up_outcome',
        title:
          pLang === 'sw'
            ? 'Muhtasari wa ufuatiliaji wako uko tayari'
            : 'Your follow-up summary is ready',
        body:
          b.recommendations?.trim() ||
          (pLang === 'sw'
            ? `${audiologist.name} amekamilisha kumbukumbu za ziara yako.`
            : `${audiologist.name} completed your follow-up notes.`),
        data: { appointmentId: String(appt._id) },
        push: true,
      }).catch(() => {});
    }

    await appt.save();
    res.json(
      ok({
        ok: true,
        status: appt.status,
        nextAppointmentId: nextAppointmentId ? String(nextAppointmentId) : null,
      }),
    );
  },
);

// POST /api/v1/specialist/appointments/:id/no-show
specialistRouter.post('/appointments/:id/no-show', async (req, res) => {
  const { audiologist } = await requireApprovedAudiologist(req.userId!);
  const appt = await ownApptById(req.params.id, audiologist._id);
  if (appt.status !== 'confirmed') {
    throw conflict('VALIDATION_ERROR', 'Only confirmed appointments can be updated.');
  }
  appt.status = 'no_show';
  appt.set('reminders.sentMissed', true);
  await appt.save();

  const patientDoc = await User.findById(appt.patient, { language: 1 }).lean();
  const pLang = patientDoc?.language === 'sw' ? 'sw' : 'en';
  void notifyUser(String(appt.patient), {
    type: 'missed_appointment',
    title:
      pLang === 'sw'
        ? 'Ulipitwa na miadi — ungependa kupanga upya?'
        : 'Missed appointment — Would you like to reschedule?',
    body:
      pLang === 'sw'
        ? `Miadi yako na ${audiologist.name} haikufanyika. Gusa kupanga tarehe mpya.`
        : `Your visit with ${audiologist.name} was marked missed. Tap to reschedule.`,
    data: { appointmentId: String(appt._id), action: 'reschedule' },
    push: true,
  }).catch(() => {});

  res.json(ok({ ok: true, status: appt.status }));
});

// GET /api/v1/specialist/care-inbox (Check-ins, Hearing-Aid reports, Need Help requests)
specialistRouter.get('/care-inbox', async (req, res) => {
  const { audiologist } = await requireApprovedAudiologist(req.userId!);
  const clinicId = (audiologist.clinic as any)?._id ?? audiologist.clinic;
  const matchOr = [{ audiologist: audiologist._id }, ...(clinicId ? [{ clinic: clinicId }] : [])];

  const [checkIns, hearingAidChecks, helpRequests] = await Promise.all([
    PatientCheckIn.find({ $or: matchOr })
      .sort({ createdAt: -1 })
      .limit(30)
      .populate('patient', 'name phone')
      .lean(),
    HearingAidCheck.find({ $or: matchOr })
      .sort({ createdAt: -1 })
      .limit(50)
      .populate('patient', 'name phone')
      .lean(),
    HelpRequest.find({
      $or: [...matchOr, { clinic: null, audiologist: null }],
    })
      .sort({ createdAt: -1 })
      .limit(30)
      .populate('patient', 'name phone')
      .lean(),
  ]);

  // Enrich hearing-aid reports with each patient's connected next follow-up & latest clinical record at THIS clinic
  const patientIds = [
    ...new Set(
      hearingAidChecks
        .map((h: any) => (h.patient?._id ? String(h.patient._id) : h.patient ? String(h.patient) : ''))
        .filter(Boolean),
    ),
  ];

  const followUpByPatient = new Map<
    string,
    { date: string | null; reason: string; source: 'appointment' | 'clinical_record' | null; latestRecordTitle: string }
  >();

  if (patientIds.length > 0) {
    const now = new Date();
    const [upcomingAppts, clinicRecords] = await Promise.all([
      Appointment.find({
        patient: { $in: patientIds },
        $or: matchOr,
        status: 'confirmed',
        startAt: { $gte: now },
      })
        .sort({ startAt: 1 })
        .lean(),
      ClinicalRecord.find({
        patient: { $in: patientIds },
        $or: matchOr,
      })
        .sort({ visitDate: -1, createdAt: -1 })
        .lean(),
    ]);

    for (const pid of patientIds) {
      const appt = upcomingAppts.find((a: any) => String(a.patient) === pid);
      const recs = clinicRecords.filter((r: any) => String(r.patient) === pid);
      const latestRec = recs[0];
      const recWithFollowUp = recs.find((r: any) => r.nextFollowUpDate);

      if (appt) {
        const svcName =
          typeof appt.snap?.serviceName === 'string'
            ? appt.snap.serviceName
            : loc(appt.snap?.serviceName as any, reqLang(req));
        followUpByPatient.set(pid, {
          date: new Date(appt.startAt).toISOString(),
          reason: appt.followUpReason || svcName || 'Scheduled appointment',
          source: 'appointment',
          latestRecordTitle: latestRec?.title || '',
        });
      } else if (recWithFollowUp?.nextFollowUpDate) {
        followUpByPatient.set(pid, {
          date: new Date(recWithFollowUp.nextFollowUpDate).toISOString(),
          reason: recWithFollowUp.nextFollowUpReason || recWithFollowUp.title || 'Follow-up visit',
          source: 'clinical_record',
          latestRecordTitle: latestRec?.title || '',
        });
      } else if (latestRec) {
        followUpByPatient.set(pid, {
          date: null,
          reason: '',
          source: null,
          latestRecordTitle: latestRec.title || '',
        });
      }
    }
  }

  res.json(
    ok({
      checkIns: checkIns.map((c: any) => ({
        id: String(c._id),
        patientName: c.patient?.name || 'Patient',
        patientPhone: c.patient?.phone || '',
        hearingStatus: c.hearingStatus,
        communication: c.communication,
        symptoms: c.symptoms ?? [],
        note: c.note ?? '',
        hasRedFlags: Boolean(c.hasRedFlags),
        createdAt: c.createdAt?.toISOString?.() ?? null,
      })),
      hearingAidChecks: hearingAidChecks.map((h: any) => {
        const pid = h.patient?._id ? String(h.patient._id) : h.patient ? String(h.patient) : '';
        const fu = followUpByPatient.get(pid);
        return {
          id: String(h._id),
          patientId: pid,
          patientName: h.patient?.name || 'Patient',
          patientPhone: h.patient?.phone || '',
          dailyHours: h.dailyHours,
          comfort: h.comfort,
          sound: h.sound,
          problems: h.problems ?? [],
          otherProblemNote: h.otherProblemNote ?? '',
          status: h.status,
          clinicResponse: h.clinicResponse ?? '',
          nextFollowUpDate: fu?.date ?? null,
          nextFollowUpReason: fu?.reason ?? '',
          nextFollowUpSource: fu?.source ?? null,
          latestRecordTitle: fu?.latestRecordTitle ?? '',
          createdAt: h.createdAt?.toISOString?.() ?? null,
        };
      }),
      helpRequests: helpRequests.map((r: any) => ({
        id: String(r._id),
        patientName: r.patient?.name || 'Patient',
        patientPhone: r.patient?.phone || '',
        category: r.category,
        message: r.message ?? '',
        preferredContact: r.preferredContact ?? 'call',
        status: r.status,
        clinicResponse: r.clinicResponse ?? '',
        respondedAt: r.respondedAt?.toISOString?.() ?? null,
        createdAt: r.createdAt?.toISOString?.() ?? null,
      })),
    }),
  );
});

// GET /api/v1/specialist/follow-ups (All clients linked to THIS clinic with upcoming/due follow-ups)
specialistRouter.get('/follow-ups', async (req, res) => {
  const { audiologist } = await requireApprovedAudiologist(req.userId!);
  const clinicId = (audiologist.clinic as any)?._id ?? audiologist.clinic;
  const matchOr = [{ audiologist: audiologist._id }, ...(clinicId ? [{ clinic: clinicId }] : [])];

  const now = new Date();
  const [upcomingAppts, recordsWithFollowUp, openAidChecks] = await Promise.all([
    Appointment.find({
      $or: matchOr,
      status: 'confirmed',
      startAt: { $gte: now },
    })
      .sort({ startAt: 1 })
      .limit(100)
      .populate('patient', 'name phone usesHearingAid')
      .lean(),
    ClinicalRecord.find({
      $or: matchOr,
      nextFollowUpDate: { $ne: null },
    })
      .sort({ nextFollowUpDate: 1 })
      .limit(100)
      .populate('patient', 'name phone usesHearingAid')
      .lean(),
    HearingAidCheck.find({
      $or: matchOr,
      status: { $ne: 'resolved' },
    })
      .select('patient')
      .lean(),
  ]);

  const openAidCountByPatient = new Map<string, number>();
  for (const h of openAidChecks) {
    const pid = String(h.patient);
    openAidCountByPatient.set(pid, (openAidCountByPatient.get(pid) ?? 0) + 1);
  }

  // Merge per patient, keeping the earliest upcoming/relevant follow-up for this clinic
  const byPatient = new Map<string, any>();

  const lang = reqLang(req);
  for (const a of upcomingAppts as any[]) {
    const pid = a.patient?._id ? String(a.patient._id) : String(a.patient);
    const svcName =
      typeof a.snap?.serviceName === 'string'
        ? a.snap.serviceName
        : loc(a.snap?.serviceName, lang);
    if (!byPatient.has(pid)) {
      byPatient.set(pid, {
        id: `appt-${String(a._id)}`,
        patientId: pid,
        patientName: a.patient?.name || 'Patient',
        patientPhone: a.patient?.phone || '',
        usesHearingAid: Boolean(a.patient?.usesHearingAid),
        nextFollowUpDate: new Date(a.startAt).toISOString(),
        reason: a.followUpReason || svcName || 'Scheduled appointment',
        source: 'appointment' as const,
        recordTitle: svcName || '',
        openHearingAidReports: openAidCountByPatient.get(pid) ?? 0,
      });
    }
  }

  for (const r of recordsWithFollowUp as any[]) {
    const pid = r.patient?._id ? String(r.patient._id) : String(r.patient);
    const existing = byPatient.get(pid);
    const fuIso = new Date(r.nextFollowUpDate).toISOString();
    if (!existing) {
      byPatient.set(pid, {
        id: `rec-${String(r._id)}`,
        patientId: pid,
        patientName: r.patient?.name || 'Patient',
        patientPhone: r.patient?.phone || '',
        usesHearingAid: Boolean(r.patient?.usesHearingAid),
        nextFollowUpDate: fuIso,
        reason: r.nextFollowUpReason || r.title || 'Follow-up review',
        source: r.source === 'clinic_outcome' ? ('clinic_outcome' as const) : ('patient_upload' as const),
        recordTitle: r.title || '',
        openHearingAidReports: openAidCountByPatient.get(pid) ?? 0,
      });
    } else if (!existing.recordTitle && r.title) {
      existing.recordTitle = r.title;
    }
  }

  const items = [...byPatient.values()].sort(
    (a, b) => Date.parse(a.nextFollowUpDate) - Date.parse(b.nextFollowUpDate),
  );
  res.json(ok(items));
});

// POST /api/v1/specialist/patients/:patientId/follow-up (Set/schedule next follow-up date & reason for a client)
specialistRouter.post(
  '/patients/:patientId/follow-up',
  validate(
    z.object({
      nextFollowUpDate: ymd,
      reason: z.string().trim().max(200).optional(),
    }),
  ),
  async (req, res) => {
    const { audiologist } = await requireApprovedAudiologist(req.userId!);
    const { patientId } = req.params;
    if (!isValidObjectId(patientId)) throw notFound('Patient not found.');

    const patient = await User.findById(patientId, { _id: 1, language: 1 }).lean();
    if (!patient) throw notFound('Patient not found.');

    const clinicId = (audiologist.clinic as any)?._id ?? audiologist.clinic ?? null;
    const clinicName = (audiologist.clinic as any)?.name ?? '';
    const nextDate = new Date(`${req.body.nextFollowUpDate}T09:00:00+03:00`);
    const reason = req.body.reason?.trim() || 'Hearing-aid follow-up review';

    // Update latest follow_up_plan record for this clinic+patient, or create a new one
    let doc = await ClinicalRecord.findOne({
      patient: patientId,
      clinic: clinicId,
      source: 'clinic_outcome',
      category: 'follow_up_plan',
    }).sort({ createdAt: -1 });

    if (doc) {
      doc.nextFollowUpDate = nextDate;
      doc.nextFollowUpReason = reason;
      doc.title = reason;
      doc.specialistName = audiologist.name;
      doc.set('reminders', { sent7d: false, sent24h: false, sentDayOf: false });
      await doc.save();
    } else {
      doc = await ClinicalRecord.create({
        patient: patientId,
        clinic: clinicId,
        audiologist: audiologist._id,
        source: 'clinic_outcome',
        category: 'follow_up_plan',
        title: reason,
        clinicName,
        specialistName: audiologist.name,
        visitDate: new Date(),
        nextFollowUpDate: nextDate,
        nextFollowUpReason: reason,
        remindersEnabled: true,
      });
    }

    const pLang = patient.language === 'sw' ? 'sw' : 'en';
    void notifyUser(String(patientId), {
      type: 'follow_up_outcome',
      title:
        pLang === 'sw'
          ? `Tarehe ya ufuatiliaji kutoka ${clinicName || audiologist.name}`
          : `Follow-up scheduled by ${clinicName || audiologist.name}`,
      body: `${req.body.nextFollowUpDate} · ${reason}`,
      data: { clinicalRecordId: String(doc._id) },
      push: true,
    }).catch(() => {});

    res.status(201).json(
      ok({
        id: String(doc._id),
        nextFollowUpDate: nextDate.toISOString(),
        nextFollowUpReason: reason,
      }),
    );
  },
);

// PATCH /api/v1/specialist/help-requests/:id
specialistRouter.patch(
  '/help-requests/:id',
  validate(
    z.object({
      status: z.enum(['open', 'in_progress', 'resolved']),
      clinicResponse: z.string().trim().max(500).optional(),
    }),
  ),
  async (req, res) => {
    const { audiologist } = await requireApprovedAudiologist(req.userId!);
    if (!isValidObjectId(req.params.id)) throw notFound('Help request not found.');
    const doc = await HelpRequest.findById(req.params.id);
    if (!doc) throw notFound('Help request not found.');

    doc.status = req.body.status;
    if (req.body.clinicResponse !== undefined) doc.clinicResponse = req.body.clinicResponse;
    doc.respondedAt = new Date();
    if (!doc.audiologist) doc.audiologist = audiologist._id;
    await doc.save();

    if (req.body.clinicResponse?.trim() || req.body.status === 'resolved') {
      void notifyUser(String(doc.patient), {
        type: 'help_request',
        title: `Clinic update from ${audiologist.name}`,
        body: req.body.clinicResponse?.trim() || 'Your help request has been updated.',
        data: { helpRequestId: String(doc._id) },
        push: true,
      }).catch(() => {});
    }

    res.json(ok({ id: String(doc._id), status: doc.status, clinicResponse: doc.clinicResponse }));
  },
);

// PATCH /api/v1/specialist/hearing-aid-checks/:id
specialistRouter.patch(
  '/hearing-aid-checks/:id',
  validate(
    z.object({
      status: z.enum(['submitted', 'reviewed', 'resolved']),
      clinicResponse: z.string().trim().max(500).optional(),
    }),
  ),
  async (req, res) => {
    const { audiologist } = await requireApprovedAudiologist(req.userId!);
    if (!isValidObjectId(req.params.id)) throw notFound('Hearing-aid check not found.');
    const clinicId = (audiologist.clinic as any)?._id ?? audiologist.clinic;
    const matchOr = [{ audiologist: audiologist._id }, ...(clinicId ? [{ clinic: clinicId }] : [])];
    const doc = await HearingAidCheck.findOne({ _id: req.params.id, $or: matchOr });
    if (!doc) throw notFound('Hearing-aid check not found.');

    doc.status = req.body.status;
    if (req.body.clinicResponse !== undefined) doc.clinicResponse = req.body.clinicResponse;
    doc.respondedAt = new Date();
    await doc.save();

    if (req.body.clinicResponse?.trim() || req.body.status === 'resolved') {
      void notifyUser(String(doc.patient), {
        type: 'hearing_aid_alert',
        title: `Hearing-aid update from ${audiologist.name}`,
        body: req.body.clinicResponse?.trim() || 'Your audiologist reviewed your hearing-aid check.',
        data: { hearingAidCheckId: String(doc._id) },
        push: true,
      }).catch(() => {});
    }

    res.json(ok({ id: String(doc._id), status: doc.status, clinicResponse: doc.clinicResponse }));
  },
);

// POST /api/v1/specialist/appointments/:id/cancel
specialistRouter.post(
  '/appointments/:id/cancel',
  validate(z.object({ reason: z.string().trim().max(200).optional() })),
  async (req, res) => {
    const { audiologist } = await requireApprovedAudiologist(req.userId!);
    const appt = await ownApptById(String(req.params.id), audiologist._id);
    await cancelAppointment(appt, 'clinic', req.body.reason);
    res.json(ok({ ok: true }));
  },
);

// GET /api/v1/specialist/slots?date=YYYY-MM-DD (works even if paused for public)
specialistRouter.get('/slots', async (req, res) => {
  const { audiologist } = await requireApprovedAudiologist(req.userId!);
  const date = String(req.query.date ?? '');
  if (!isDateString(date)) throw badRequest('Please provide ?date=YYYY-MM-DD');
  const by = await freeSlotsByDate(audiologist as any, date, date);
  res.json(ok((by[date] ?? []).map(slotDto)));
});

// POST /api/v1/specialist/appointments/:id/reschedule
specialistRouter.post(
  '/appointments/:id/reschedule',
  validate(z.object({ startAt: z.coerce.date() })),
  async (req, res) => {
    const lang = reqLang(req);
    const { audiologist } = await requireApprovedAudiologist(req.userId!);
    const old = await ownApptById(String(req.params.id), audiologist._id);
    if (old.status !== 'confirmed') {
      throw conflict('VALIDATION_ERROR', 'Only confirmed appointments can be rescheduled.');
    }

    const created = await createAppointment(
      String(old.patient),
      {
        audiologistId: String(audiologist._id),
        serviceId: String(old.service),
        startAt: req.body.startAt,
        bookedFor: old.bookedFor as any,
        note: old.note,
        remindersEnabled: old.remindersEnabled,
      },
      lang,
      { skipLimit: true },
    );

    old.status = 'rescheduled';
    old.rescheduledTo = created._id;
    old.cancelledBy = 'clinic';
    old.cancelReason = 'Rescheduled by specialist';
    await old.save();

    void notifyUser(String(old.patient), {
      type: 'booking_confirmed',
      title: lang === 'sw' ? 'Muda wa miadi umebadilishwa' : 'Appointment rescheduled',
      body: `${audiologist.name} · ${longDateTime(created.startAt, lang)}`,
      data: { appointmentId: created.id },
      push: true,
    }).catch(() => {});

    res.json(ok({ id: created.id, startAt: created.startAt.toISOString() }));
  },
);

// PUT /api/v1/specialist/schedule
specialistRouter.put(
  '/schedule',
  validate(
    z.object({
      slotMinutes: z.coerce.number().int().min(15).max(120),
      weeklyHours: z
        .array(
          z.object({
            dayOfWeek: z.coerce.number().int().min(0).max(6),
            start: hhmm,
            end: hhmm,
          }),
        )
        .min(1, 'Please keep at least one working day.')
        .refine((a) => a.every((w) => w.start < w.end), 'Opening time must be before closing time.'),
    }),
  ),
  async (req, res) => {
    const { audiologist } = await requireApprovedAudiologist(req.userId!);
    audiologist.set({
      weeklyHours: req.body.weeklyHours,
      slotMinutes: req.body.slotMinutes,
    });
    await audiologist.save();
    res.json(
      ok({
        weeklyHours: audiologist.weeklyHours,
        slotMinutes: audiologist.slotMinutes,
      }),
    );
  },
);

// POST /api/v1/specialist/time-off
specialistRouter.post(
  '/time-off',
  validate(
    z
      .object({
        from: ymd,
        to: ymd,
        reason: z.string().trim().max(120).default(''),
      })
      .refine((v) => isDateString(v.from) && isDateString(v.to) && v.from <= v.to, {
        message: 'End date must be on or after start date.',
      }),
  ),
  async (req, res) => {
    const { audiologist } = await requireApprovedAudiologist(req.userId!);
    audiologist.timeOff.push({
      from: req.body.from,
      to: req.body.to,
      reason: req.body.reason ?? '',
    });
    await audiologist.save();
    res.status(201).json(
      ok({
        timeOff: audiologist.timeOff.map((t: any, idx: number) => ({
          index: idx,
          from: t.from,
          to: t.to,
          reason: t.reason ?? '',
        })),
      }),
    );
  },
);

// DELETE /api/v1/specialist/time-off/:index
specialistRouter.delete('/time-off/:index', async (req, res) => {
  const { audiologist } = await requireApprovedAudiologist(req.userId!);
  const idx = Number(req.params.index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= audiologist.timeOff.length) {
    throw notFound('Time-off entry not found.');
  }
  audiologist.timeOff.splice(idx, 1);
  await audiologist.save();
  res.json(
    ok({
      timeOff: audiologist.timeOff.map((t: any, i: number) => ({
        index: i,
        from: t.from,
        to: t.to,
        reason: t.reason ?? '',
      })),
    }),
  );
});

// PATCH /api/v1/specialist/availability
specialistRouter.patch(
  '/availability',
  validate(z.object({ isActive: z.boolean() })),
  async (req, res) => {
    const { audiologist } = await requireApprovedAudiologist(req.userId!);
    audiologist.isActive = req.body.isActive;
    await audiologist.save();
    res.json(ok({ isActive: audiologist.isActive }));
  },
);

const profilePatchSchema = z.object({
  bio: z
    .union([
      z.string().trim().max(500),
      z.object({
        en: z.string().trim().max(500).default(''),
        sw: z.string().trim().max(500).default(''),
      }),
    ])
    .optional(),
  languages: z.array(z.enum(['en', 'sw'])).min(1).optional(),
  serviceIds: z
    .array(z.string().refine(isValidObjectId, 'Invalid service selection'))
    .min(1, 'Please select at least one service')
    .optional(),
});

// PATCH /api/v1/specialist/profile
specialistRouter.patch(
  '/profile',
  (req, res, next) => {
    if (req.is('multipart/form-data')) {
      return profilePhotoUpload.single('photo')(req, res, next);
    }
    return next();
  },
  async (req, res) => {
    const lang = reqLang(req);
    const { audiologist } = await requireApprovedAudiologist(req.userId!);

    let rawBody: unknown = req.body ?? {};
    if (req.body && typeof req.body.payload === 'string') {
      try {
        rawBody = JSON.parse(req.body.payload);
      } catch {
        throw badRequest('Invalid profile payload.');
      }
    }

    const parsed = profilePatchSchema.safeParse(rawBody);
    if (!parsed.success) throw zodToError(parsed.error);
    const b = parsed.data;

    if (b.serviceIds) {
      const uniqueServices = [...new Set(b.serviceIds)];
      const activeCount = await Service.countDocuments({
        _id: { $in: uniqueServices },
        isActive: true,
      });
      if (activeCount !== uniqueServices.length) {
        throw badRequest('Please choose valid active services.');
      }
      audiologist.set('services', uniqueServices);
    }

    if (b.languages) {
      audiologist.set('languages', [...new Set(b.languages)]);
    }

    if (b.bio !== undefined) {
      if (typeof b.bio === 'string') {
        const nextBio =
          lang === 'sw'
            ? { en: audiologist.bio?.en ?? b.bio, sw: b.bio }
            : { en: b.bio, sw: audiologist.bio?.sw ?? '' };
        audiologist.set('bio', nextBio);
      } else {
        audiologist.set('bio', { en: b.bio.en, sw: b.bio.sw });
      }
    }

    if (req.file) {
      const saved = await saveImage(req.file.buffer, req.file.originalname);
      audiologist.set('photoUrl', toRelativeMedia(saved.url));
    }

    await audiologist.save();
    await audiologist.populate('clinic', 'name');
    await audiologist.populate('services', 'name');
    res.json(ok(serializeAudiologist(audiologist)));
  },
);
