import { GoogleGenAI, Type } from '@google/genai';
import { z } from 'zod';
import { config, isTest } from '../config';
import { User } from '../models';
import { AppError } from '../utils/errors';
import { eatDateString } from '../utils/time';
import { logger } from '../utils/logger';

export type AiLang = 'en' | 'sw';

export interface AiExplanation {
  language: AiLang;
  headline: string;
  whatItMeans: string;
  keyPoints: string[];
  questionsForDoctor: string[];
  nextSteps: string;
  urgentWarning: string | null;
  disclaimer: string;
  generatedAt: string;
  model: string;
}

const aiOutputSchema = z.object({
  headline: z.string().trim().min(3).max(200),
  whatItMeans: z.string().trim().min(10).max(1200),
  keyPoints: z.array(z.string().trim().min(2).max(300)).min(1).max(6),
  questionsForDoctor: z.array(z.string().trim().min(2).max(260)).min(1).max(5),
  nextSteps: z.string().trim().min(5).max(800),
  urgentWarning: z.string().trim().max(400).nullable().optional().default(null),
});

type RawAiOutput = z.infer<typeof aiOutputSchema>;

type TestGenerator = (input: {
  kind: 'screening' | 'clinical_record';
  lang: AiLang;
  prompt: string;
  hasFile: boolean;
}) => Promise<RawAiOutput>;

export interface ExtractedClinicalFields {
  title: string;
  category: 'audiogram' | 'ent_report' | 'hearing_aid' | 'follow_up_plan' | 'other';
  clinicName: string;
  specialistName: string;
  visitDate: string | null;
  nextFollowUpDate: string | null;
  nextFollowUpReason: string;
  findingsNotes: string;
  managementPlan: string;
}

const isoDateOrNull = z
  .string()
  .trim()
  .nullable()
  .optional()
  .transform((v) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null));

const extractAndExplainOutputSchema = z.object({
  extracted: z.object({
    title: z.string().trim().max(140).optional().default(''),
    category: z
      .enum(['audiogram', 'ent_report', 'hearing_aid', 'follow_up_plan', 'other'])
      .optional()
      .default('audiogram'),
    clinicName: z.string().trim().max(140).optional().default(''),
    specialistName: z.string().trim().max(140).optional().default(''),
    visitDate: isoDateOrNull,
    nextFollowUpDate: isoDateOrNull,
    nextFollowUpReason: z.string().trim().max(200).optional().default(''),
    findingsNotes: z.string().trim().max(1500).optional().default(''),
    managementPlan: z.string().trim().max(1500).optional().default(''),
  }),
  explanation: aiOutputSchema,
});

type RawExtractAndExplain = z.infer<typeof extractAndExplainOutputSchema>;

type TestDocumentExtractor = (input: {
  lang: AiLang;
  fileName: string;
  contentType: string;
}) => Promise<RawExtractAndExplain>;

let testGeneratorOverride: TestGenerator | null = null;
let testDocExtractorOverride: TestDocumentExtractor | null = null;

/** Test-only hook for deterministic Vitest assertions without calling live Gemini APIs. */
export function setAiGeneratorForTests(fn: TestGenerator | null) {
  if (!isTest) return;
  testGeneratorOverride = fn;
}

export function setAiDocumentExtractorForTests(fn: TestDocumentExtractor | null) {
  if (!isTest) return;
  testDocExtractorOverride = fn;
}

const DISCLAIMERS: Record<AiLang, string> = {
  en: 'This AI summary is for educational understanding only and is not a medical diagnosis. Always consult a qualified audiologist or ENT doctor for clinical decisions.',
  sw: 'Muhtasari huu wa AI ni kwa uelewa wa kielimu pekee na si uchunguzi rasmi wa kimatibabu. Daima wasiliana na mtaalamu wa kusikia (audiologist) au daktari wa ENT kwa uamuzi wa kimatibabu.',
};

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    headline: {
      type: Type.STRING,
      description: 'One calm, clear sentence summarizing the overall finding.',
    },
    whatItMeans: {
      type: Type.STRING,
      description: '2 to 3 plain-language sentences explaining what this means in everyday life.',
    },
    keyPoints: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '3 to 4 concise, jargon-free bullet points.',
    },
    questionsForDoctor: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '3 practical questions the patient can ask their audiologist or ENT doctor.',
    },
    nextSteps: {
      type: Type.STRING,
      description: 'Clear, supportive next step the patient should take.',
    },
    urgentWarning: {
      type: Type.STRING,
      nullable: true,
      description:
        'Non-null urgent guidance ONLY if red flags (sudden hearing loss, severe pain, bleeding, ear discharge, dizziness, or large asymmetry) are present; otherwise null.',
    },
  },
  required: ['headline', 'whatItMeans', 'keyPoints', 'questionsForDoctor', 'nextSteps', 'urgentWarning'],
};

function systemInstruction(lang: AiLang): string {
  const langRule =
    lang === 'sw'
      ? 'Respond ENTIRELY in natural, warm, clear Tanzanian Kiswahili (avoid stiff literal translations).'
      : 'Respond ENTIRELY in warm, clear, everyday English suitable for a patient with no medical background.';
  return [
    'You are a supportive hearing-health educator for HearCare Tanzania.',
    langRule,
    'Your job is to explain hearing screening numbers or clinic reports in simple, reassuring everyday language.',
    'STRICT SAFETY RULES:',
    '- NEVER diagnose a medical condition or prescribe medication/treatments.',
    '- Always remind the patient that only a qualified audiologist or ENT doctor can perform a full diagnostic assessment.',
    '- If urgent symptoms (sudden hearing loss, ear pain, fluid/blood discharge, severe dizziness, or marked asymmetry between ears) are mentioned, populate urgentWarning advising same-day ENT/clinic care.',
    '- Keep every field concise, calm, and easy to read on a mobile phone.',
  ].join('\n');
}

/**
 * Enforces the per-user daily cap on new (uncached) Gemini calls (EAT calendar day).
 */
export async function checkAndConsumeAiQuota(userId: string): Promise<void> {
  const today = eatDateString(new Date());
  const user = await User.findById(userId, { aiExplainDay: 1, aiExplainCount: 1 });
  if (!user) {
    throw new AppError(401, 'UNAUTHORIZED', 'Please sign in again.');
  }
  const currentCount = user.aiExplainDay === today ? (user.aiExplainCount ?? 0) : 0;
  if (currentCount >= config.AI_DAILY_LIMIT) {
    throw new AppError(
      429,
      'AI_QUOTA_EXCEEDED',
      `You have reached your daily limit of ${config.AI_DAILY_LIMIT} AI explanations. Previously explained results remain available anytime.`,
    );
  }
  user.aiExplainDay = today;
  user.aiExplainCount = currentCount + 1;
  await user.save();
}

async function runGeminiStructured(params: {
  kind: 'screening' | 'clinical_record';
  lang: AiLang;
  prompt: string;
  file?: { buffer: Buffer; contentType: string } | null;
}): Promise<AiExplanation> {
  let raw: RawAiOutput;
  let modelUsed = config.GEMINI_MODEL;

  if (isTest && testGeneratorOverride) {
    raw = aiOutputSchema.parse(
      await testGeneratorOverride({
        kind: params.kind,
        lang: params.lang,
        prompt: params.prompt,
        hasFile: Boolean(params.file),
      }),
    );
    modelUsed = 'test-mock';
  } else {
    const apiKey = config.GEMINI_API_KEY.trim();
    if (!apiKey) {
      throw new AppError(
        503,
        'AI_NOT_CONFIGURED',
        'AI explanations are temporarily unavailable. Please try again later.',
      );
    }

    const ai = new GoogleGenAI({ apiKey });
    const contents: any[] = [];
    if (params.file) {
      contents.push({
        inlineData: {
          mimeType: params.file.contentType,
          data: params.file.buffer.toString('base64'),
        },
      });
    }
    contents.push(params.prompt);

    try {
      const response = await ai.models.generateContent({
        model: config.GEMINI_MODEL,
        contents,
        config: {
          systemInstruction: systemInstruction(params.lang),
          temperature: 0.3,
          responseMimeType: 'application/json',
          responseSchema: RESPONSE_SCHEMA,
        },
      });

      const text = response.text?.trim();
      if (!text) {
        throw new Error('Empty response from Gemini');
      }
      const parsedJson = JSON.parse(text);
      raw = aiOutputSchema.parse(parsedJson);
    } catch (err: any) {
      if (err instanceof AppError) throw err;
      logger.error({ err: err?.message ?? err, kind: params.kind }, 'Gemini AI explanation failed');
      throw new AppError(
        502,
        'AI_UNAVAILABLE',
        'We could not generate an AI explanation right now. Please try again in a moment.',
      );
    }
  }

  return {
    language: params.lang,
    headline: raw.headline,
    whatItMeans: raw.whatItMeans,
    keyPoints: raw.keyPoints,
    questionsForDoctor: raw.questionsForDoctor,
    nextSteps: raw.nextSteps,
    urgentWarning: raw.urgentWarning && raw.urgentWarning.trim() ? raw.urgentWarning.trim() : null,
    disclaimer: DISCLAIMERS[params.lang],
    generatedAt: new Date().toISOString(),
    model: modelUsed,
  };
}

/**
 * Generates an anonymized plain-language explanation of a Hearing Screening result (audiometry or questionnaire).
 * Never includes patient name, phone, email, or user ID.
 */
export async function generateScreeningExplanation(
  screening: any,
  lang: AiLang,
): Promise<AiExplanation> {
  const payload: Record<string, unknown> = {
    testType: screening.testType ?? 'questionnaire',
    result: screening.result,
    severity: screening.severity,
    hasRedFlags: Boolean(screening.hasRedFlags),
    totalScore: screening.totalScore ?? 0,
    relation: screening.profile?.relation ?? 'self',
    ageYears: screening.profile?.age ?? null,
  };

  if (screening.audiometry) {
    payload.audiometry = {
      leftPta4Db: screening.audiometry.leftPta4,
      rightPta4Db: screening.audiometry.rightPta4,
      leftResult: screening.audiometry.leftResult,
      rightResult: screening.audiometry.rightResult,
      leftGrade: screening.audiometry.leftGrade,
      rightGrade: screening.audiometry.rightGrade,
      whoGrade: screening.audiometry.whoGrade,
      asymmetryDetected: Boolean(screening.audiometry.asymmetryDetected),
      highFreqDropDetected: Boolean(screening.audiometry.highFreqDropDetected),
      reliability: screening.audiometry.reliability,
      leftThresholdsDb: screening.audiometry.leftThresholds,
      rightThresholdsDb: screening.audiometry.rightThresholds,
    };
  }

  const prompt = [
    'Explain the following anonymized hearing screening result to the patient in plain, reassuring language.',
    'Do not repeat raw JSON keys; translate clinical terms like PTA dB HL, high-frequency drop, or asymmetry into everyday listening examples.',
    '',
    JSON.stringify(payload, null, 2),
  ].join('\n');

  return runGeminiStructured({ kind: 'screening', lang, prompt });
}

/**
 * Generates an anonymized plain-language explanation of an uploaded clinic report / audiogram (PDF or image)
 * and/or clinical outcome notes. Never includes patient PII.
 */
export async function generateClinicalRecordExplanation(
  record: any,
  file: { buffer: Buffer; contentType: string; fileName: string } | null,
  lang: AiLang,
): Promise<AiExplanation> {
  const metadata = {
    category: record.category ?? 'audiogram',
    source: record.source ?? 'patient_upload',
    title: record.title ?? '',
    findingsNotes: record.findingsNotes ?? '',
    managementPlan: record.managementPlan ?? '',
    nextFollowUpReason: record.nextFollowUpReason ?? '',
    hasAttachedDocument: Boolean(file),
    attachedMimeType: file?.contentType ?? null,
  };

  const prompt = [
    'Explain the following hearing clinic record (and attached audiogram/report document if provided) to the patient in plain, reassuring language.',
    'Summarize any visible hearing test findings, ear-care notes, or follow-up instructions without diagnosing or prescribing.',
    'If the document is blurry or unreadable, gently explain what is visible from the notes and suggest bringing the original paper to their audiologist.',
    '',
    JSON.stringify(metadata, null, 2),
  ].join('\n');

  return runGeminiStructured({
    kind: 'clinical_record',
    lang,
    prompt,
    file: file ? { buffer: file.buffer, contentType: file.contentType } : null,
  });
}

const EXTRACT_AND_EXPLAIN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    extracted: {
      type: Type.OBJECT,
      properties: {
        title: {
          type: Type.STRING,
          description: 'Concise descriptive report title, e.g. "Pure-Tone Audiometry & Tympanometry".',
        },
        category: {
          type: Type.STRING,
          enum: ['audiogram', 'ent_report', 'hearing_aid', 'follow_up_plan', 'other'],
        },
        clinicName: {
          type: Type.STRING,
          description: 'Hospital, health center, or clinic name printed on the report, or empty string if absent.',
        },
        specialistName: {
          type: Type.STRING,
          description: 'Audiologist or ENT doctor name printed on the report, or empty string if absent.',
        },
        visitDate: {
          type: Type.STRING,
          nullable: true,
          description: 'Date of the test/visit in YYYY-MM-DD format, or null if not clearly shown.',
        },
        nextFollowUpDate: {
          type: Type.STRING,
          nullable: true,
          description: 'Next follow-up/review appointment date in YYYY-MM-DD format if mentioned, otherwise null.',
        },
        nextFollowUpReason: {
          type: Type.STRING,
          description: 'Reason for the next follow-up visit if mentioned, otherwise empty string.',
        },
        findingsNotes: {
          type: Type.STRING,
          description: 'Concise clinical summary of test findings (e.g. PTA thresholds, tympanometry type, ear exam results) without patient name/phone.',
        },
        managementPlan: {
          type: Type.STRING,
          description: 'Recommendations, management plan, or next steps written on the report, or empty string if absent.',
        },
      },
      required: [
        'title',
        'category',
        'clinicName',
        'specialistName',
        'visitDate',
        'nextFollowUpDate',
        'nextFollowUpReason',
        'findingsNotes',
        'managementPlan',
      ],
    },
    explanation: RESPONSE_SCHEMA,
  },
  required: ['extracted', 'explanation'],
};

/**
 * Single-call multimodal Gemini extraction + plain-language explanation for an uploaded
 * clinic report / PTA audiogram / tympanometry PDF or photo.
 */
export async function extractAndExplainClinicalDocument(
  file: { buffer: Buffer; contentType: string; fileName: string },
  lang: AiLang,
): Promise<{ extracted: ExtractedClinicalFields; explanation: AiExplanation }> {
  let raw: RawExtractAndExplain;
  let modelUsed = config.GEMINI_MODEL;

  if (isTest && testDocExtractorOverride) {
    raw = extractAndExplainOutputSchema.parse(
      await testDocExtractorOverride({
        lang,
        fileName: file.fileName,
        contentType: file.contentType,
      }),
    );
    modelUsed = 'test-mock';
  } else {
    const apiKey = config.GEMINI_API_KEY.trim();
    if (!apiKey) {
      throw new AppError(
        503,
        'AI_NOT_CONFIGURED',
        'AI explanations are temporarily unavailable. Please try again later.',
      );
    }

    const ai = new GoogleGenAI({ apiKey });
    const prompt = [
      'Analyze this uploaded hearing/ENT clinic document (PDF or photo — such as a Pure-Tone Audiometry (PTA) chart, Tympanometry report, ENT clinic note, or hearing-aid report).',
      '1) In `extracted`, accurately extract:',
      '   - title: short clear title describing the test/report',
      '   - category: one of audiogram, ent_report, hearing_aid, follow_up_plan, other',
      '   - clinicName: hospital, clinic, or health center name (empty string if not visible)',
      '   - specialistName: audiologist or ENT doctor name (empty string if not visible)',
      '   - visitDate: test/report date in YYYY-MM-DD (null if not visible)',
      '   - nextFollowUpDate: recommended next visit/review date in YYYY-MM-DD (null if not mentioned)',
      '   - nextFollowUpReason: reason for follow-up if mentioned (empty string otherwise)',
      '   - findingsNotes: clear clinical summary of the hearing test results (left/right ear PTA, tympanometry types, exam notes) — do NOT include patient name/phone/ID.',
      '   - managementPlan: any management/care plan or advice written on the report (empty string if none).',
      '2) In `explanation`, provide a warm, jargon-free plain-language summary for the patient.',
      'Never invent dates, clinic names, or doctor names that are not present in the document.',
    ].join('\n');

    try {
      const response = await ai.models.generateContent({
        model: config.GEMINI_MODEL,
        contents: [
          {
            inlineData: {
              mimeType: file.contentType,
              data: file.buffer.toString('base64'),
            },
          },
          prompt,
        ],
        config: {
          systemInstruction: systemInstruction(lang),
          temperature: 0.2,
          responseMimeType: 'application/json',
          responseSchema: EXTRACT_AND_EXPLAIN_SCHEMA,
        },
      });

      const text = response.text?.trim();
      if (!text) throw new Error('Empty response from Gemini');
      raw = extractAndExplainOutputSchema.parse(JSON.parse(text));
    } catch (err: any) {
      if (err instanceof AppError) throw err;
      logger.error({ err: err?.message ?? err }, 'Gemini document extraction failed');
      throw new AppError(
        502,
        'AI_UNAVAILABLE',
        'We could not analyze this document right now.',
      );
    }
  }

  const explanation: AiExplanation = {
    language: lang,
    headline: raw.explanation.headline,
    whatItMeans: raw.explanation.whatItMeans,
    keyPoints: raw.explanation.keyPoints,
    questionsForDoctor: raw.explanation.questionsForDoctor,
    nextSteps: raw.explanation.nextSteps,
    urgentWarning:
      raw.explanation.urgentWarning && raw.explanation.urgentWarning.trim()
        ? raw.explanation.urgentWarning.trim()
        : null,
    disclaimer: DISCLAIMERS[lang],
    generatedAt: new Date().toISOString(),
    model: modelUsed,
  };

  return { extracted: raw.extracted, explanation };
}
