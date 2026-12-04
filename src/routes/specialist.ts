import { Router } from 'express';
import multer from 'multer';
import { isValidObjectId } from 'mongoose';
import { z } from 'zod';
import {
  Appointment,
  Audiologist,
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

  const application = await SpecialistApplication.findOne({ contactPhone: user.phone })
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
      contactPhone: user.phone,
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
    .populate('patient', 'name phone');

  res.json(
    ok(
      items.map((a: any) => ({
        id: a.id,
        status: a.status,
        startAt: a.startAt.toISOString(),
        endAt: a.endAt.toISOString(),
        patient: {
          name: a.patient?.name || '',
          phone: a.patient?.phone || '',
        },
        serviceId: String(a.service),
        serviceName: loc(a.snap?.serviceName, lang),
        bookedFor: a.bookedFor ?? { type: 'self', name: '', ageYears: null },
        note: a.note ?? '',
        cancelledBy: a.cancelledBy ?? null,
        cancelReason: a.cancelReason ?? null,
      })),
    ),
  );
});

// POST /api/v1/specialist/appointments/:id/complete | no-show
for (const [action, nextStatus] of [
  ['complete', 'completed'],
  ['no-show', 'no_show'],
] as const) {
  specialistRouter.post(`/appointments/:id/${action}`, async (req, res) => {
    const { audiologist } = await requireApprovedAudiologist(req.userId!);
    const appt = await ownApptById(req.params.id, audiologist._id);
    if (appt.status !== 'confirmed') {
      throw conflict('VALIDATION_ERROR', 'Only confirmed appointments can be updated.');
    }
    appt.status = nextStatus;
    await appt.save();
    res.json(ok({ ok: true, status: appt.status }));
  });
}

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

    old.status = 'cancelled';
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
