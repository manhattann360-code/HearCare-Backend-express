import { Schema, model, Types, InferSchemaType } from 'mongoose';

const L = { en: { type: String, default: '' }, sw: { type: String, default: '' } };
const opts = { timestamps: true } as const;

/* ---------------- Region ---------------- */
const regionSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true },
    sortOrder: { type: Number, default: 100 },
  },
  opts,
);
export const Region = model('Region', regionSchema);

/* ---------------- Service ---------------- */
const serviceSchema = new Schema(
  {
    slug: { type: String, required: true, unique: true },
    name: L,
    description: L,
    icon: { type: String, default: 'hearing' },
    forChildren: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 100 },
  },
  opts,
);
export const Service = model('Service', serviceSchema);

/* ---------------- Topic ---------------- */
const topicSchema = new Schema(
  {
    slug: { type: String, required: true, unique: true },
    name: L,
    icon: { type: String, default: 'menu_book' },
    sortOrder: { type: Number, default: 100 },
  },
  opts,
);
export const Topic = model('Topic', topicSchema);

/* ---------------- Clinic ---------------- */
const clinicSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    region: { type: Schema.Types.ObjectId, ref: 'Region', required: true },
    district: { type: String, default: '' },
    addressLine: { type: String, default: '' },
    lat: { type: Number, default: null },
    lng: { type: Number, default: null },
    phone: { type: String, default: '' },
    whatsapp: { type: String, default: '' },
    acceptsInsurance: { type: [String], default: [] },
    paymentNote: { type: String, default: '' },
    openingHours: {
      type: [{ _id: false, label: String, hours: String }],
      default: [],
    },
  },
  opts,
);
export const Clinic = model('Clinic', clinicSchema);

/* ---------------- Audiologist ---------------- */
const audiologistSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    name: { type: String, required: true, trim: true },
    title: { type: String, default: 'Audiologist' },
    photoUrl: { type: String, default: null },
    bio: L,
    clinic: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
    // denormalised from clinic for fast filtering / search
    region: { type: Schema.Types.ObjectId, ref: 'Region', required: true },
    clinicName: { type: String, default: '' },
    insurance: { type: [String], default: [] },
    services: [{ type: Schema.Types.ObjectId, ref: 'Service' }],
    languages: { type: [String], default: ['en', 'sw'] },
    gender: { type: String, enum: ['female', 'male', 'unspecified'], default: 'unspecified' },
    yearsExperience: { type: Number, default: 0 },
    registrationNumber: { type: String, default: '' },
    verifiedAt: { type: Date, default: null },
    contactPhone: { type: String, default: '' },
    slotMinutes: { type: Number, default: 60, min: 15, max: 120 },
    leadTimeHours: { type: Number, default: 2 },
    maxDaysAhead: { type: Number, default: 30 },
    weeklyHours: {
      type: [{ _id: false, dayOfWeek: Number, start: String, end: String }],
      default: [],
    },
    timeOff: {
      type: [{ _id: false, from: String, to: String, reason: { type: String, default: '' } }],
      default: [],
    },
    isActive: { type: Boolean, default: true },
  },
  opts,
);
audiologistSchema.index({ region: 1, services: 1, isActive: 1 });
audiologistSchema.index({ name: 'text', clinicName: 'text' });
export const Audiologist = model('Audiologist', audiologistSchema);
export type AudiologistDoc = InferSchemaType<typeof audiologistSchema> & { _id: Types.ObjectId };

/* ---------------- Appointment ---------------- */
const appointmentSchema = new Schema(
  {
    patient: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    audiologist: { type: Schema.Types.ObjectId, ref: 'Audiologist', required: true },
    clinic: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
    service: { type: Schema.Types.ObjectId, ref: 'Service', required: true },
    startAt: { type: Date, required: true },
    endAt: { type: Date, required: true },
    status: {
      type: String,
      enum: ['confirmed', 'cancelled', 'completed', 'no_show', 'rescheduled'],
      default: 'confirmed',
    },
    followUpReason: { type: String, default: '', maxlength: 200 },
    rescheduledTo: { type: Schema.Types.ObjectId, ref: 'Appointment', default: null },
    bookedFor: {
      type: new Schema(
        {
          type: { type: String, enum: ['self', 'child', 'other'], default: 'self' },
          name: { type: String, default: '' },
          ageYears: { type: Number, default: null },
        },
        { _id: false },
      ),
      default: () => ({ type: 'self', name: '', ageYears: null }),
    },
    note: { type: String, default: '', maxlength: 300 },
    remindersEnabled: { type: Boolean, default: true },
    cancelledBy: { type: String, enum: ['patient', 'clinic', 'admin', null], default: null },
    cancelReason: { type: String, default: null },
    reminders: {
      sent7d: { type: Boolean, default: false },
      sent24h: { type: Boolean, default: false },
      sentDayOf: { type: Boolean, default: false },
      sent2h: { type: Boolean, default: false },
      sentMissed: { type: Boolean, default: false },
    },
    followUpOutcome: {
      type: new Schema(
        {
          completedAt: { type: Date, default: Date.now },
          completedBy: { type: Schema.Types.ObjectId, ref: 'Audiologist', default: null },
          interventions: {
            type: [String],
            enum: [
              'assessment_performed',
              'hearing_aid_checked',
              'fine_tuning_performed',
              'problem_addressed',
              'counseling_provided',
              'other_intervention',
            ],
            default: [],
          },
          otherInterventionNote: { type: String, default: '', maxlength: 300 },
          recommendations: { type: String, default: '', maxlength: 1000 },
          nextAppointmentDate: { type: Date, default: null },
          nextAppointmentId: { type: Schema.Types.ObjectId, ref: 'Appointment', default: null },
          nextCareReason: { type: String, default: '', maxlength: 200 },
        },
        { _id: false },
      ),
      default: null,
    },
    idempotencyKey: { type: String },
    // snapshots so history survives later edits/deletions
    snap: {
      audiologistName: String,
      audiologistPhone: String,
      audiologistPhoto: String,
      clinicName: String,
      clinicAddress: String,
      clinicDistrict: String,
      clinicRegion: String,
      clinicPhone: String,
      clinicWhatsapp: String,
      clinicLat: Number,
      clinicLng: Number,
      serviceName: { en: String, sw: String },
    },
  },
  opts,
);
// THE anti-double-booking guarantee: one confirmed booking per audiologist per start time.
appointmentSchema.index(
  { audiologist: 1, startAt: 1 },
  { unique: true, partialFilterExpression: { status: 'confirmed' } },
);
appointmentSchema.index({ patient: 1, startAt: -1 });
appointmentSchema.index({ status: 1, startAt: 1 });
appointmentSchema.index(
  { patient: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);
export const Appointment = model('Appointment', appointmentSchema);

/* ---------------- Article ---------------- */
const contentSchema = new Schema(
  {
    title: { type: String, default: '' },
    summary: { type: String, default: '' },
    bodyHtml: { type: String, default: '' },
    blocks: { type: Schema.Types.Mixed, default: [] },
    readMinutes: { type: Number, default: 1 },
  },
  { _id: false },
);
const articleSchema = new Schema(
  {
    slug: { type: String, required: true, unique: true },
    topic: { type: Schema.Types.ObjectId, ref: 'Topic', required: true },
    tag: {
      type: String,
      enum: ['care-guide', 'prevention', 'devices', 'children', 'general'],
      default: 'general',
    },
    status: { type: String, enum: ['draft', 'published'], default: 'draft' },
    isFeatured: { type: Boolean, default: false },
    heroImageUrl: { type: String, default: null },
    reviewedBy: {
      type: { _id: false, name: String, credential: String },
      default: null,
    },
    publishedAt: { type: Date, default: null },
    hasSwahili: { type: Boolean, default: false },
    content: { en: { type: contentSchema, default: () => ({}) }, sw: { type: contentSchema, default: () => ({}) } },
  },
  opts,
);
articleSchema.pre('save', function () {
  this.hasSwahili = !!(this.content?.sw?.title?.trim() && this.content?.sw?.bodyHtml?.trim());
});
articleSchema.index({ status: 1, topic: 1, publishedAt: -1 });
export const Article = model('Article', articleSchema);

/* ---------------- Users & auth ---------------- */
const userSchema = new Schema(
  {
    googleId: { type: String, default: undefined },
    email: { type: String, lowercase: true, trim: true, default: undefined },
    photoUrl: { type: String, default: null },
    role: { type: String, enum: ['client', 'specialist'], default: 'client' },
    roleSelectedAt: { type: Date, default: null },
    phone: { type: String, default: undefined },
    phoneVerifiedAt: { type: Date, default: null },
    name: { type: String, default: '' },
    region: { type: Schema.Types.ObjectId, ref: 'Region', default: null },
    language: { type: String, enum: ['en', 'sw'], default: 'en' },
    remindersEnabled: { type: Boolean, default: true },
    usesHearingAid: { type: Boolean, default: false },
    pushTokens: { type: [String], default: [] },
    savedArticles: [{ type: Schema.Types.ObjectId, ref: 'Article' }],
    aiExplainDay: { type: String, default: '' },
    aiExplainCount: { type: Number, default: 0 },
    consentAcceptedAt: { type: Date, default: null },
    deletedAt: { type: Date, default: null },
  },
  opts,
);
userSchema.index(
  { googleId: 1 },
  { unique: true, partialFilterExpression: { googleId: { $type: 'string', $gt: '' } } },
);
userSchema.index(
  { email: 1 },
  { unique: true, partialFilterExpression: { email: { $type: 'string', $gt: '' } } },
);
userSchema.index(
  { phone: 1 },
  { unique: true, partialFilterExpression: { phone: { $type: 'string', $gt: '' } } },
);
export const User = model('User', userSchema);

const adminSchema = new Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
  },
  opts,
);
export const AdminUser = model('AdminUser', adminSchema);

const otpSchema = new Schema({
  phone: { type: String, required: true, index: true },
  codeHash: { type: String, required: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
  attempts: { type: Number, default: 0 },
  consumedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
});
export const OtpCode = model('OtpCode', otpSchema);

const refreshSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  tokenHash: { type: String, required: true, unique: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
});
export const RefreshToken = model('RefreshToken', refreshSchema);

const notificationSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: {
      type: String,
      enum: [
        'reminder',
        'booking_confirmed',
        'booking_cancelled',
        'article',
        'application',
        'missed_appointment',
        'check_in',
        'hearing_aid_alert',
        'help_request',
        'follow_up_outcome',
      ],
      required: true,
    },
    title: String,
    body: String,
    data: { type: Schema.Types.Mixed, default: {} },
    readAt: { type: Date, default: null },
  },
  opts,
);
export const Notification = model('Notification', notificationSchema);

/* ---------------- ScreeningResult ---------------- */
const screeningResultSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    guestId: { type: String, default: null, index: true },
    testType: { type: String, enum: ['questionnaire', 'audiometry'], default: 'questionnaire' },
    answers: {
      type: [{ _id: false, questionId: String, answer: String, score: Number }],
      default: [],
    },
    totalScore: { type: Number, default: 0 },
    result: { type: String, enum: ['pass', 'refer'], required: true },
    severity: { type: String, enum: ['low_risk', 'mild_moderate', 'significant'], default: 'low_risk' },
    recommendations: { type: [String], default: [] },
    hasRedFlags: { type: Boolean, default: false },
    profile: {
      type: {
        _id: false,
        name: { type: String, default: '' },
        age: { type: Number, default: null },
        relation: { type: String, enum: ['self', 'family', 'child'], default: 'self' },
      },
      default: null,
    },
    audiometry: { type: Schema.Types.Mixed, default: null },
    aiSummary: { type: Schema.Types.Mixed, default: null },
    completedAt: { type: Date, default: Date.now },
  },
  opts,
);
export const ScreeningResult = model('ScreeningResult', screeningResultSchema);

/* ---------------- SpecialistApplication ---------------- */
const specialistApplicationSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
      index: true,
    },
    name: { type: String, required: true, trim: true },
    title: { type: String, default: 'Audiologist', trim: true },
    contactPhone: { type: String, required: true, trim: true, index: true },
    photoUrl: { type: String, default: null },
    gender: { type: String, enum: ['female', 'male', 'unspecified'], default: 'unspecified' },
    yearsExperience: { type: Number, default: 0, min: 0, max: 70 },
    languages: { type: [String], default: ['en', 'sw'] },
    bio: L,
    facilityName: { type: String, required: true, trim: true },
    region: { type: Schema.Types.ObjectId, ref: 'Region', required: true },
    district: { type: String, default: '', trim: true },
    addressLine: { type: String, default: '', trim: true },
    clinicPhone: { type: String, default: '', trim: true },
    matchedClinic: { type: Schema.Types.ObjectId, ref: 'Clinic', default: null },
    services: [{ type: Schema.Types.ObjectId, ref: 'Service' }],
    slotMinutes: { type: Number, default: 60, min: 15, max: 120 },
    weeklyHours: {
      type: [{ _id: false, dayOfWeek: Number, start: String, end: String }],
      default: [],
    },
    registrationNumber: { type: String, default: '', trim: true },
    adminNotes: { type: String, default: '', trim: true },
    rejectionReason: { type: String, default: '', trim: true },
    reviewedAt: { type: Date, default: null },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'AdminUser', default: null },
    approvedAudiologist: { type: Schema.Types.ObjectId, ref: 'Audiologist', default: null },
    submittedLanguage: { type: String, enum: ['en', 'sw'], default: 'en' },
  },
  opts,
);
specialistApplicationSchema.index({ status: 1, createdAt: -1 });
export const SpecialistApplication = model('SpecialistApplication', specialistApplicationSchema);

/* ---------------- PatientCheckIn ---------------- */
const patientCheckInSchema = new Schema(
  {
    patient: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    appointment: { type: Schema.Types.ObjectId, ref: 'Appointment', default: null, index: true },
    audiologist: { type: Schema.Types.ObjectId, ref: 'Audiologist', default: null, index: true },
    clinic: { type: Schema.Types.ObjectId, ref: 'Clinic', default: null },
    hearingStatus: { type: String, enum: ['better', 'same', 'worse'], required: true },
    communication: {
      type: String,
      enum: ['easy', 'some_difficulty', 'very_difficult'],
      required: true,
    },
    symptoms: {
      type: [String],
      enum: ['pain', 'discharge', 'dizziness', 'tinnitus', 'blocked_ear', 'none'],
      default: ['none'],
    },
    note: { type: String, default: '', maxlength: 400 },
    hasRedFlags: { type: Boolean, default: false },
    reviewedAt: { type: Date, default: null },
  },
  opts,
);
patientCheckInSchema.index({ audiologist: 1, createdAt: -1 });
export const PatientCheckIn = model('PatientCheckIn', patientCheckInSchema);

/* ---------------- HearingAidCheck ---------------- */
const hearingAidCheckSchema = new Schema(
  {
    patient: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    audiologist: { type: Schema.Types.ObjectId, ref: 'Audiologist', default: null, index: true },
    clinic: { type: Schema.Types.ObjectId, ref: 'Clinic', default: null },
    dailyHours: { type: Number, required: true, min: 0, max: 24 },
    comfort: {
      type: String,
      enum: ['comfortable', 'some_discomfort', 'very_uncomfortable'],
      required: true,
    },
    sound: {
      type: String,
      enum: ['clear', 'too_loud', 'too_soft', 'distorted', 'uncomfortable'],
      required: true,
    },
    problems: {
      type: [String],
      enum: [
        'whistling_feedback',
        'not_working',
        'battery_charging',
        'bluetooth_phone',
        'ear_mould',
        'insertion_removal',
        'other',
      ],
      default: [],
    },
    otherProblemNote: { type: String, default: '', maxlength: 400 },
    status: { type: String, enum: ['submitted', 'reviewed', 'resolved'], default: 'submitted' },
    clinicResponse: { type: String, default: '', maxlength: 500 },
    respondedAt: { type: Date, default: null },
  },
  opts,
);
hearingAidCheckSchema.index({ audiologist: 1, createdAt: -1 });
export const HearingAidCheck = model('HearingAidCheck', hearingAidCheckSchema);

/* ---------------- HelpRequest ---------------- */
const helpRequestSchema = new Schema(
  {
    patient: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    clinic: { type: Schema.Types.ObjectId, ref: 'Clinic', default: null, index: true },
    audiologist: { type: Schema.Types.ObjectId, ref: 'Audiologist', default: null, index: true },
    category: {
      type: String,
      enum: ['hearing', 'hearing_aid', 'bluetooth_phone', 'ear_problem', 'appointment', 'talk_to_clinic'],
      required: true,
    },
    message: { type: String, default: '', maxlength: 500 },
    preferredContact: { type: String, enum: ['call', 'whatsapp', 'in_app'], default: 'call' },
    status: { type: String, enum: ['open', 'in_progress', 'resolved'], default: 'open', index: true },
    clinicResponse: { type: String, default: '', maxlength: 500 },
    respondedAt: { type: Date, default: null },
  },
  opts,
);
helpRequestSchema.index({ status: 1, createdAt: -1 });
export const HelpRequest = model('HelpRequest', helpRequestSchema);

/* ---------------- ClinicalRecord ---------------- */
const clinicalRecordSchema = new Schema(
  {
    patient: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    clinic: { type: Schema.Types.ObjectId, ref: 'Clinic', default: null, index: true },
    audiologist: { type: Schema.Types.ObjectId, ref: 'Audiologist', default: null },
    source: { type: String, enum: ['patient_upload', 'clinic_outcome'], default: 'patient_upload' },
    category: {
      type: String,
      enum: ['audiogram', 'ent_report', 'hearing_aid', 'follow_up_plan', 'other'],
      default: 'audiogram',
    },
    title: { type: String, required: true, trim: true, maxlength: 140 },
    clinicName: { type: String, default: '', trim: true, maxlength: 140 },
    specialistName: { type: String, default: '', trim: true, maxlength: 140 },
    visitDate: { type: Date, required: true },
    nextFollowUpDate: { type: Date, default: null },
    nextFollowUpReason: { type: String, default: '', trim: true, maxlength: 200 },
    findingsNotes: { type: String, default: '', maxlength: 1500 },
    managementPlan: { type: String, default: '', maxlength: 1500 },
    remindersEnabled: { type: Boolean, default: true },
    reminders: {
      sent7d: { type: Boolean, default: false },
      sent24h: { type: Boolean, default: false },
      sentDayOf: { type: Boolean, default: false },
    },
    file: {
      type: new Schema(
        {
          mediaId: { type: String, required: true },
          fileName: { type: String, required: true },
          mimeType: { type: String, required: true },
          sizeBytes: { type: Number, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
    // Reserved for Phase 2 AI document extraction & plain-language Q&A
    aiExtraction: { type: Schema.Types.Mixed, default: null },
  },
  opts,
);
clinicalRecordSchema.index({ patient: 1, visitDate: -1 });
clinicalRecordSchema.index({ clinic: 1, nextFollowUpDate: 1 });
clinicalRecordSchema.index({ remindersEnabled: 1, nextFollowUpDate: 1 });
export const ClinicalRecord = model('ClinicalRecord', clinicalRecordSchema);

export const allModels = [
  Region,
  Service,
  Topic,
  Clinic,
  Audiologist,
  Appointment,
  Article,
  User,
  AdminUser,
  OtpCode,
  RefreshToken,
  Notification,
  ScreeningResult,
  SpecialistApplication,
  PatientCheckIn,
  HearingAidCheck,
  HelpRequest,
  ClinicalRecord,
];
