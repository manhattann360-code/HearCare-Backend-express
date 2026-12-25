import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),
  /** "memory" starts a throw-away in-memory MongoDB (dev only). */
  MONGODB_URI: z.string().default('memory'),
  JWT_SECRET: z.string().min(16).default('dev-only-secret-change-me-please'),
  PUBLIC_URL: z.string().default('http://localhost:4000'),
  CORS_ORIGINS: z.string().default('*'),
  ADMIN_EMAIL: z.string().default('admin@hearcare.local'),
  ADMIN_PASSWORD: z.string().default('ChangeMe123!'),
  ADMIN_NAME: z.string().default('HearCare Admin'),
  SMS_PROVIDER: z.enum(['console', 'africastalking', 'beem', 'textify']).default('console'),
  SMS_SENDER_ID: z.string().default('HearCare'),
  TEXTIFY_API_KEY: z.string().default(''),
  TEXTIFY_SENDER_NAME: z.string().default(''),
  AT_USERNAME: z.string().default('sandbox'),
  AT_API_KEY: z.string().default(''),
  BEEM_API_KEY: z.string().default(''),
  BEEM_SECRET: z.string().default(''),
  SMS_REMINDERS: bool.default('true'),
  /** App-store reviewer login (optional): this phone always accepts this code. */
  REVIEW_PHONE: z.string().default(''),
  REVIEW_OTP: z.string().default(''),
  /** Google OAuth client IDs for verifying native Google Sign-In ID tokens. */
  GOOGLE_WEB_CLIENT_ID: z.string().default(''),
  GOOGLE_ANDROID_CLIENT_ID: z.string().default(''),
  GOOGLE_IOS_CLIENT_ID: z.string().default(''),
  /** Dev/test-only mock token support (strictly ignored in production). */
  ALLOW_DEV_GOOGLE_TOKEN: bool.default('false'),
  /** Google Gemini API configuration for plain-language AI result explanations. */
  GEMINI_API_KEY: z.string().default(''),
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
  AI_DAILY_LIMIT: z.coerce.number().int().min(1).max(200).default(10),
  MIN_APP_VERSION: z.string().default('1.0.0'),
  MAINTENANCE_MODE: bool.default('false'),
  MAINTENANCE_MESSAGE: z.string().default('We are improving HearCare. Please try again soon.'),
  SUPPORT_EMAIL: z.string().default('manhattann360@gmail.com'),
  SUPPORT_PHONE: z.string().default(''),
  SUPPORT_WHATSAPP: z.string().default(''),
  RUN_JOBS: bool.default('true'),
  SEED_DEMO: bool.default('false'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;
export const isProd = config.NODE_ENV === 'production';
export const isTest = config.NODE_ENV === 'test';

if (isProd && config.JWT_SECRET.startsWith('dev-only')) {
  // eslint-disable-next-line no-console
  console.error(
    '\n❌ FATAL CONFIG ERROR: JWT_SECRET must be set in production! Please add JWT_SECRET to your Render Environment Variables.\n'
  );
  process.exit(1);
}
