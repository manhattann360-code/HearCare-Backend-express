import { Router } from 'express';
import { isValidObjectId } from 'mongoose';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config';
import { Appointment, ScreeningResult, User } from '../models';
import { requirePhoneVerified, requireUser, validate } from '../middleware';
import { notFound } from '../utils/errors';
import { reqLang } from '../utils/text';
import { appointmentDto } from '../services/dto';
import { checkAndConsumeAiQuota, generateScreeningExplanation } from '../services/ai';

export const screeningRouter = Router();

const aiLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: config.NODE_ENV === 'test' ? 1000 : 30,
  standardHeaders: true,
  legacyHeaders: false,
});

const SCREENING_QUESTIONS = [
  {
    id: 'phone',
    text: {
      en: 'Does a hearing problem cause you to use the phone less often than you would like?',
      sw: 'Je, tatizo la kusikia linakusababishia utumie simu mara chache kuliko unavyopenda?',
    },
    category: 'social',
  },
  {
    id: 'embarrass',
    text: {
      en: 'Does a hearing problem cause you to feel embarrassed when meeting new people?',
      sw: 'Je, tatizo la kusikia linakufanya ujisikie vibaya au kuona aibu unapokutana na watu wapya?',
    },
    category: 'emotional',
  },
  {
    id: 'frustrated',
    text: {
      en: 'Do you feel frustrated when talking to family members because you struggle to hear?',
      sw: 'Je, unajisikia kukata tamaa unapoongea na wanafamilia kwa sababu ya shida ya kusikia?',
    },
    category: 'emotional',
  },
  {
    id: 'whispers',
    text: {
      en: 'Do you have difficulty hearing whispers or soft sounds?',
      sw: 'Je, unapata shida kusikia sauti za kunong’ona au sauti za chini?',
    },
    category: 'functional',
  },
  {
    id: 'visits',
    text: {
      en: 'Does a hearing difficulty cause problems when visiting friends, relatives, or neighbors?',
      sw: 'Je, changamoto ya kusikia inakupa ugumu unapotembelea marafiki, ndugu au majirani?',
    },
    category: 'social',
  },
  {
    id: 'repeat',
    text: {
      en: 'Do you frequently find yourself asking people to repeat what they said?',
      sw: 'Je, unajikuta mara kwa mara ukiwaomba watu warudie kile walichosema?',
    },
    category: 'functional',
  },
  {
    id: 'tv_volume',
    text: {
      en: 'Do you need the TV or radio louder than others in the room find comfortable?',
      sw: 'Je, unahitaji kupandisha sauti ya runinga au redio zaidi ya wengine wanavyoona inatosha?',
    },
    category: 'functional',
  },
  {
    id: 'noisy_places',
    text: {
      en: 'Do you have difficulty following a conversation in noisy environments or restaurants?',
      sw: 'Je, unapata shida kuelewa mazungumzo kwenye maeneo yenye kelele au mkusanyiko?',
    },
    category: 'functional',
  },
  {
    id: 'tinnitus',
    text: {
      en: 'Do you experience ringing, buzzing, or hissing sounds in your ears (tinnitus)?',
      sw: 'Je, unahisi mlio, kelele au mluzi masikioni mwako (tinnitus)?',
    },
    category: 'symptom',
  },
  {
    id: 'noise_exposure',
    text: {
      en: 'Have you been exposed to loud noise regularly (e.g. factory, construction, loud music, traffic)?',
      sw: 'Je, umekuwa ukikabiliwa na kelele kubwa mara kwa mara (mfano viwandani, ujenzi, muziki mnene)?',
    },
    category: 'occupational',
  },
];

const RED_FLAGS = [
  {
    id: 'sudden_loss',
    text: {
      en: 'Have you experienced sudden loss of hearing in one or both ears in the last few days?',
      sw: 'Je, umepoteza uwezo wa kusikia ghafla katika sikio moja au yote mawili siku chache zilizopita?',
    },
  },
  {
    id: 'pain_discharge',
    text: {
      en: 'Are you currently experiencing severe ear pain, bleeding, or fluid drainage?',
      sw: 'Je, unahisi maumivu makali, damu au usaha/maji yakitoka masikioni hivi sasa?',
    },
  },
];

// GET /api/v1/screening/questions
screeningRouter.get('/screening/questions', (req, res) => {
  const lang = reqLang(req);
  res.json({
    data: {
      disclaimer: {
        en: 'Screening is not the same as a diagnostic hearing assessment. It identifies potential hearing risk and helps you take the right next steps.',
        sw: 'Uchunguzi huu wa awali (screening) si sawa na kipimo rasmi cha uchunguzi wa kimatibabu. Unakusaidia kutambua viashiria vya changamoto ya kusikia na hatua stahiki za kuchukua.',
      }[lang],
      questions: SCREENING_QUESTIONS.map((q) => ({
        id: q.id,
        text: q.text[lang],
        category: q.category,
      })),
      redFlags: RED_FLAGS.map((rf) => ({
        id: rf.id,
        text: rf.text[lang],
      })),
      options: [
        { label: { en: 'No', sw: 'Hapana' }[lang], value: 'no', score: 0 },
        { label: { en: 'Sometimes', sw: 'Wakati mwingine' }[lang], value: 'sometimes', score: 2 },
        { label: { en: 'Yes', sw: 'Ndiyo' }[lang], value: 'yes', score: 4 },
      ],
    },
  });
});

const evaluateSchema = z.object({
  answers: z.array(
    z.object({
      questionId: z.string(),
      answer: z.enum(['no', 'sometimes', 'yes']),
    }),
  ),
  redFlags: z.array(z.string()).optional(),
  guestId: z.string().optional(),
});

type EvaluateBody = z.infer<typeof evaluateSchema>;

// POST /api/v1/screening/evaluate
screeningRouter.post('/screening/evaluate', requireUser, requirePhoneVerified, validate(evaluateSchema), async (req, res) => {
  const lang = reqLang(req);
  const { answers, redFlags = [], guestId } = req.body as EvaluateBody;

  let totalScore = 0;
  const scoredAnswers = answers.map((a) => {
    let score = 0;
    if (a.answer === 'yes') score = 4;
    else if (a.answer === 'sometimes') score = 2;
    totalScore += score;
    return { questionId: a.questionId, answer: a.answer, score };
  });

  const hasRedFlags = redFlags.length > 0;
  const isRefer = totalScore >= 10 || hasRedFlags;
  const result: 'pass' | 'refer' = isRefer ? 'refer' : 'pass';

  let severity: 'low_risk' | 'mild_moderate' | 'significant' = 'low_risk';
  if (totalScore >= 26 || hasRedFlags) {
    severity = 'significant';
  } else if (totalScore >= 10) {
    severity = 'mild_moderate';
  }

  const recommendations: string[] = [];
  if (lang === 'sw') {
    if (hasRedFlags) {
      recommendations.push('Una dalili za dharura (kupoteza kusikia ghafla au maumivu). Tafadhali muone daktari wa masikio/audiologist haraka iwezekanavyo leo.');
    } else if (severity === 'significant') {
      recommendations.push('Matokeo yanaonyesha dalili za changamoto kubwa ya kusikia. Tunapendekeza upime vipimo rasmi vya kitaalamu (PTA) kwa mtaalamu wa kusikia.');
    } else if (severity === 'mild_moderate') {
      recommendations.push('Kuna viashiria vya ugumu wa kusikia katika mazingira ya kawaida au mikusanyiko. Ni vyema kuonana na mtaalamu kwa tathmini zaidi.');
    } else {
      recommendations.push('Uwezo wako wa kusikia uko vizuri kulingana na majibu yako. Dumisha usafi salama wa masikio na epuka sauti kubwa sana.');
      recommendations.push('Fanya uchunguzi wa kawaida mara moja kila mwaka.');
    }
  } else {
    if (hasRedFlags) {
      recommendations.push('You indicated urgent symptoms (sudden hearing loss or pain). Please visit an audiologist or ENT specialist immediately today.');
    } else if (severity === 'significant') {
      recommendations.push('Your responses indicate noticeable hearing difficulty. We strongly recommend booking a comprehensive diagnostic assessment (PTA) with an audiologist.');
    } else if (severity === 'mild_moderate') {
      recommendations.push('You show mild-to-moderate indicators of hearing strain in conversations or noise. An assessment by an audiologist is recommended.');
    } else {
      recommendations.push('Your hearing risk score is within healthy limits. Keep protecting your ears from loud noise and avoid cotton swabs.');
      recommendations.push('Consider periodic routine checks once a year.');
    }
  }

  const doc = await ScreeningResult.create({
    user: req.userId || null,
    guestId: guestId || null,
    answers: scoredAnswers,
    totalScore,
    result,
    severity,
    recommendations,
    hasRedFlags,
    completedAt: new Date(),
  });

  res.json({
    data: {
      id: doc._id.toString(),
      totalScore,
      maxScore: 40,
      result,
      severity,
      hasRedFlags,
      disclaimer: {
        en: 'Screening is not the same as a diagnostic hearing assessment. Please consult an audiologist for full medical evaluation.',
        sw: 'Uchunguzi huu wa awali (screening) si sawa na kipimo rasmi cha uchunguzi wa kimatibabu. Wasiliana na mtaalamu wa afya ya masikio kwa uchunguzi kamili.',
      }[lang],
      recommendations,
      completedAt: doc.completedAt.toISOString(),
      canBookDirectly: result === 'refer',
    },
  });
});

const AUDIOGRAM_FREQS = [125, 250, 500, 1000, 2000, 4000, 6000, 8000] as const;
const PTA4_FREQS = ['500', '1000', '2000', '4000'] as const;
const NORMAL_HEARING_MAX_DB = 25;

const thresholdsSchema = z.object({
  '125': z.number().min(-10).max(120),
  '250': z.number().min(-10).max(120),
  '500': z.number().min(-10).max(120),
  '1000': z.number().min(-10).max(120),
  '2000': z.number().min(-10).max(120),
  '4000': z.number().min(-10).max(120),
  '6000': z.number().min(-10).max(120),
  '8000': z.number().min(-10).max(120),
});

const audiometryBodySchema = z.object({
  leftThresholds: thresholdsSchema,
  rightThresholds: thresholdsSchema,
  leftNoResponse: z.record(z.boolean()).optional(),
  rightNoResponse: z.record(z.boolean()).optional(),
  redFlags: z.array(z.string()).optional(),
  ambientNoiseDb: z.number().min(10).max(120),
  ambientNoiseZone: z.enum(['quiet', 'moderate', 'noisy']),
  headphoneProfile: z.enum(['in_ear_wired', 'bluetooth_earbuds', 'over_ear']),
  falsePositives: z.number().min(0).max(100).default(0),
  profile: z
    .object({
      name: z.string().max(100).default(''),
      age: z.number().int().min(1).max(120).nullable().optional(),
      relation: z.enum(['self', 'family', 'child']).default('self'),
    })
    .optional(),
  guestId: z.string().optional(),
});

type AudiometryBody = z.infer<typeof audiometryBodySchema>;

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function calcPta4(t: Record<string, number>): number {
  const sum = PTA4_FREQS.reduce((acc, k) => acc + (t[k] ?? 0), 0);
  return round1(sum / PTA4_FREQS.length);
}

type EarHearingGrade =
  | 'normal'
  | 'mild'
  | 'moderate'
  | 'moderately_severe'
  | 'severe'
  | 'profound';

function classifyEarGrade(pta4: number): EarHearingGrade {
  if (pta4 <= 25) return 'normal';
  if (pta4 <= 40) return 'mild';
  if (pta4 <= 55) return 'moderate';
  if (pta4 <= 70) return 'moderately_severe';
  if (pta4 < 90) return 'severe';
  return 'profound';
}

function getWhoGrade(better: number, worse: number) {
  if (better <= 25 && worse > 40) return 'unilateral' as const;
  if (better <= 25) return 'normal' as const;
  if (better <= 40) return 'mild' as const;
  if (better <= 55) return 'moderate' as const;
  if (better <= 70) return 'moderately_severe' as const;
  if (better < 90) return 'severe' as const;
  return 'profound' as const;
}

type CalibratedGrade = ReturnType<typeof getWhoGrade>;

function getGradeLabel(grade: CalibratedGrade, lang: 'en' | 'sw'): string {
  const labels: Record<CalibratedGrade, { en: string; sw: string }> = {
    normal: { en: 'Normal Hearing (-10 to 25 dB)', sw: 'Usikivu wa Kawaida (-10 hadi 25 dB)' },
    unilateral: { en: 'Unilateral Hearing Loss', sw: 'Upungufu wa Sikio Moja' },
    mild: { en: 'Mild Hearing Loss (26–40 dB)', sw: 'Upungufu Mdogo (26–40 dB)' },
    moderate: { en: 'Moderate Hearing Loss (41–55 dB)', sw: 'Upungufu wa Wastani (41–55 dB)' },
    moderately_severe: {
      en: 'Moderately Severe Hearing Loss (56–70 dB)',
      sw: 'Upungufu Mkubwa Kiasi (56–70 dB)',
    },
    severe: { en: 'Severe Hearing Loss (71–90 dB)', sw: 'Upungufu Mkubwa (71–90 dB)' },
    profound: { en: 'Profound Hearing Loss (90+ dB)', sw: 'Upungufu Mkubwa Sana (90+ dB)' },
  };
  return labels[grade][lang];
}

// POST /api/v1/screening/audiometry
screeningRouter.post('/screening/audiometry', requireUser, requirePhoneVerified, validate(audiometryBodySchema), async (req, res) => {
  const lang = reqLang(req);
  const body = req.body as AudiometryBody;
  const redFlags = body.redFlags ?? [];
  const hasRedFlags = redFlags.length > 0;

  const leftPta4 = calcPta4(body.leftThresholds);
  const rightPta4 = calcPta4(body.rightThresholds);
  const leftGrade = classifyEarGrade(leftPta4);
  const rightGrade = classifyEarGrade(rightPta4);
  const leftResult: 'pass' | 'refer' = !hasRedFlags && leftPta4 <= NORMAL_HEARING_MAX_DB ? 'pass' : 'refer';
  const rightResult: 'pass' | 'refer' = !hasRedFlags && rightPta4 <= NORMAL_HEARING_MAX_DB ? 'pass' : 'refer';

  const betterEarPta4 = round1(Math.min(leftPta4, rightPta4));
  const worseEarPta4 = round1(Math.max(leftPta4, rightPta4));
  const whoGrade = getWhoGrade(betterEarPta4, worseEarPta4);

  const asymmetryDetected =
    Math.abs(leftPta4 - rightPta4) >= 15 ||
    AUDIOGRAM_FREQS.some(
      (hz) => Math.abs((body.leftThresholds[String(hz) as keyof typeof body.leftThresholds] ?? 0) - (body.rightThresholds[String(hz) as keyof typeof body.rightThresholds] ?? 0)) >= 25,
    );

  const highFreqDropDetected = (['4000', '6000', '8000'] as const).some(
    (k) => body.leftThresholds[k] >= 30 || body.rightThresholds[k] >= 30,
  );

  const reliability =
    body.falsePositives >= 5
      ? 'low'
      : body.falsePositives >= 2 || body.ambientNoiseZone !== 'quiet'
        ? 'moderate'
        : 'high';

  const isPass = !hasRedFlags && leftResult === 'pass' && rightResult === 'pass';

  const result: 'pass' | 'refer' = isPass ? 'pass' : 'refer';

  let severity: 'low_risk' | 'mild_moderate' | 'significant' = 'low_risk';
  if (hasRedFlags || worseEarPta4 > 40 || asymmetryDetected) {
    severity = 'significant';
  } else if (!isPass || highFreqDropDetected) {
    severity = 'mild_moderate';
  }

  const recommendations: string[] = [];
  if (lang === 'sw') {
    if (hasRedFlags) {
      recommendations.push('Una dalili za dharura (kupoteza kusikia ghafla au maumivu/usaha). Tafadhali muone daktari wa ENT au mtaalamu wa kusikia leo haraka iwezekanavyo.');
    } else {
      recommendations.push(
        rightResult === 'pass'
          ? `Sikio la Kulia: FAULU — ${getGradeLabel(rightGrade, 'sw')} (PTA ${rightPta4} dB HL).`
          : `Sikio la Kulia: RUFAA — ${getGradeLabel(rightGrade, 'sw')} (PTA ${rightPta4} dB HL). Uchunguzi wa mtaalamu unapendekezwa.`,
      );
      recommendations.push(
        leftResult === 'pass'
          ? `Sikio la Kushoto: FAULU — ${getGradeLabel(leftGrade, 'sw')} (PTA ${leftPta4} dB HL).`
          : `Sikio la Kushoto: RUFAA — ${getGradeLabel(leftGrade, 'sw')} (PTA ${leftPta4} dB HL). Uchunguzi wa mtaalamu unapendekezwa.`,
      );
      if (asymmetryDetected) {
        recommendations.push('Kuna tofauti kubwa ya usikivu kati ya sikio la kushoto na la kulia. Ni muhimu kufanyiwa uchunguzi wa kliniki na mtaalamu wa ENT au audiologist.');
      }
      if (isPass && !highFreqDropDetected) {
        recommendations.push('Endelea kulinda masikio yako dhidi ya sauti kubwa kupita kiasi na fanya uchunguzi wa kawaida mara moja kwa mwaka.');
      }
      if (highFreqDropDetected) {
        recommendations.push('Kuna kupungua kwa usikivu kwenye sauti za juu (4000–8000 Hz), jambo linaloweza kusababishwa na kelele au uchovu wa sikio la ndani.');
      }
    }
    if (reliability === 'low') {
      recommendations.push('Kiwango cha uhakika kilikuwa cha chini kutokana na kubonyeza kabla ya sauti au kelele ya mazingira. Jaribu tena kwenye chumba tulivu.');
    }
  } else {
    if (hasRedFlags) {
      recommendations.push('You reported urgent ear symptoms (sudden hearing loss or severe ear pain/drainage). Please see an ENT doctor or audiologist immediately today.');
    } else {
      recommendations.push(
        rightResult === 'pass'
          ? `Right Ear: PASS — ${getGradeLabel(rightGrade, 'en')} (PTA ${rightPta4} dB HL).`
          : `Right Ear: REFER — ${getGradeLabel(rightGrade, 'en')} (PTA ${rightPta4} dB HL). Clinical assessment recommended.`,
      );
      recommendations.push(
        leftResult === 'pass'
          ? `Left Ear: PASS — ${getGradeLabel(leftGrade, 'en')} (PTA ${leftPta4} dB HL).`
          : `Left Ear: REFER — ${getGradeLabel(leftGrade, 'en')} (PTA ${leftPta4} dB HL). Clinical assessment recommended.`,
      );
      if (asymmetryDetected) {
        recommendations.push('A noticeable difference was detected between your left and right ears. Prompt clinical evaluation by an audiologist or ENT specialist is recommended.');
      }
      if (isPass && !highFreqDropDetected) {
        recommendations.push('Keep protecting your ears from loud noise and repeat a routine check once a year.');
      }
      if (highFreqDropDetected) {
        recommendations.push('Reduced sensitivity was noted at high pitches (4000–8000 Hz), which can affect clarity in noisy rooms and warrants ear protection and professional review.');
      }
    }
    if (reliability === 'low') {
      recommendations.push('Test reliability was marked low due to early taps or background noise. Consider re-testing in a quieter room.');
    }
  }

  const disclaimer = {
    en: 'Screening estimates hearing level using consumer transducers (Estimated Screening dB HL) and does not replace a diagnostic clinical audiogram.',
    sw: 'Kipimo hiki cha awali kinatumia makadirio ya dB HL kupitia spika za kawaida na si mbadala wa kipimo rasmi cha kliniki.',
  }[lang];

  const profileInfo = {
    name: body.profile?.name?.trim() || 'HearCare Patient',
    age: body.profile?.age ?? null,
    relation: body.profile?.relation ?? 'self',
  };

  const audiometryData = {
    frequencies: [...AUDIOGRAM_FREQS],
    leftThresholds: body.leftThresholds,
    rightThresholds: body.rightThresholds,
    leftNoResponse: body.leftNoResponse ?? {},
    rightNoResponse: body.rightNoResponse ?? {},
    leftPta4,
    rightPta4,
    leftGrade,
    rightGrade,
    leftResult,
    rightResult,
    betterEarPta4,
    worseEarPta4,
    whoGrade,
    asymmetryDetected,
    highFreqDropDetected,
    ambientNoiseDb: body.ambientNoiseDb,
    ambientNoiseZone: body.ambientNoiseZone,
    headphoneProfile: body.headphoneProfile,
    reliability,
    falsePositives: body.falsePositives,
    totalSteps: AUDIOGRAM_FREQS.length * 2,
    featureTier: 'free' as const,
  };

  const doc = await ScreeningResult.create({
    user: req.userId || null,
    guestId: body.guestId || null,
    testType: 'audiometry',
    totalScore: Math.round(betterEarPta4),
    result,
    severity,
    recommendations,
    hasRedFlags,
    profile: profileInfo,
    audiometry: audiometryData,
    completedAt: new Date(),
  });

  res.json({
    data: {
      id: doc._id.toString(),
      testType: 'audiometry',
      totalScore: Math.round(betterEarPta4),
      maxScore: 90,
      result,
      severity,
      hasRedFlags,
      profile: profileInfo,
      audiometry: audiometryData,
      disclaimer,
      recommendations,
      completedAt: doc.completedAt.toISOString(),
      canBookDirectly: !isPass,
    },
  });
});

// GET /api/v1/me/passport - The Patient's Hearing Passport
screeningRouter.get('/me/passport', requireUser, async (req, res) => {
  const lang = reqLang(req);
  const user = await User.findById(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const [screenings, appointments] = await Promise.all([
    ScreeningResult.find({ user: user._id }).sort({ completedAt: -1 }).limit(10),
    Appointment.find({ patient: user._id })
      .populate('clinic')
      .populate('audiologist')
      .populate('service')
      .sort({ startAt: -1 }),
  ]);

  const passportNumber = `TZ-HC-${user._id.toString().slice(-6).toUpperCase()}`;

  const mapScreeningItem = (s: any) => ({
    id: s._id.toString(),
    testType: s.testType || 'questionnaire',
    result: s.result,
    totalScore: s.totalScore ?? 0,
    maxScore: s.testType === 'audiometry' ? 90 : 40,
    severity: s.severity,
    hasRedFlags: Boolean(s.hasRedFlags),
    completedAt: s.completedAt.toISOString(),
    recommendations: s.recommendations ?? [],
    profile: s.profile ?? null,
    audiometry: s.audiometry ?? null,
    aiSummary: s.aiSummary ?? null,
  });

  res.json({
    data: {
      passportNumber,
      holderName: user.name || 'HearCare Patient',
      phone: user.phone,
      totalScreenings: screenings.length,
      latestScreening: screenings[0] ? mapScreeningItem(screenings[0]) : null,
      screeningHistory: screenings.map(mapScreeningItem),
      appointments: appointments.map((a) => appointmentDto(a, lang)),
      medicalNotice: {
        en: 'Your hearing history travels with you. Show this digital passport to your audiologist or ENT specialist during appointments.',
        sw: 'Historia yako ya kusikia inasafiri nawe. Onyesha kitambulisho hiki cha kidijitali kwa mtaalamu wako wa afya ya masikio unapotembelea kliniki.',
      }[lang],
    },
  });
});

// POST /api/v1/screening/:id/explain - On-demand Gemini plain-language explanation (cached per language)
screeningRouter.post('/screening/:id/explain', requireUser, aiLimiter, async (req, res) => {
  if (!isValidObjectId(req.params.id)) throw notFound('Screening result not found.');
  const lang = reqLang(req);
  const doc = await ScreeningResult.findOne({ _id: req.params.id, user: req.userId });
  if (!doc) throw notFound('Screening result not found.');

  const existing = (doc.aiSummary as Record<string, any> | null)?.[lang];
  if (existing) {
    return res.json({ data: existing, cached: true });
  }

  await checkAndConsumeAiQuota(req.userId!);
  const explanation = await generateScreeningExplanation(doc.toObject(), lang);

  const nextSummary = { ...((doc.aiSummary as Record<string, any>) ?? {}), [lang]: explanation };
  doc.aiSummary = nextSummary;
  doc.markModified('aiSummary');
  await doc.save();

  res.json({ data: explanation, cached: false });
});
