import cron from 'node-cron';
import { config, isTest } from '../config';
import { Appointment, ClinicalRecord } from '../models';
import { notifyUser } from '../services/notify';
import { logger } from '../utils/logger';
import { longDateTime, MS } from '../utils/time';

export async function runRemindersOnce(now = new Date()) {
  const win7dFrom = new Date(now.getTime() + 166 * MS.HOUR);
  const win7dTo = new Date(now.getTime() + 170 * MS.HOUR);
  const win24From = new Date(now.getTime() + 22 * MS.HOUR);
  const win24To = new Date(now.getTime() + 25 * MS.HOUR);
  const win2From = new Date(now.getTime() + 1 * MS.HOUR);
  const win2To = new Date(now.getTime() + 2.5 * MS.HOUR);
  const missedCutoff = new Date(now.getTime() - 2 * MS.HOUR);
  const missedLookback = new Date(now.getTime() - 72 * MS.HOUR);

  let sentCount = 0;

  // 1. 7 days before booked appointment
  const due7d = await Appointment.find(
    {
      status: 'confirmed',
      remindersEnabled: true,
      'reminders.sent7d': { $ne: true },
      startAt: { $gte: win7dFrom, $lte: win7dTo },
    },
    { _id: 1 },
  ).lean();

  for (const item of due7d) {
    const claimed = await Appointment.findOneAndUpdate(
      { _id: item._id, status: 'confirmed', 'reminders.sent7d': { $ne: true } },
      { $set: { 'reminders.sent7d': true } },
      { new: true },
    ).populate('patient', 'language');
    if (!claimed) continue;

    const lang = (claimed.patient as any)?.language === 'sw' ? 'sw' : 'en';
    const when = longDateTime(claimed.startAt, lang);
    await notifyUser(String(claimed.patient?._id ?? claimed.patient), {
      type: 'reminder',
      title: lang === 'sw' ? 'Kikumbusho: miadi baada ya siku 7' : 'Reminder: appointment in 7 days',
      body: `${claimed.snap?.audiologistName ?? ''} · ${claimed.snap?.clinicName ?? ''} (${when})`,
      data: { appointmentId: String(claimed._id), reminderStage: '7d' },
      push: true,
    });
    sentCount += 1;
  }

  // 2. 1 day before booked appointment
  const due24 = await Appointment.find(
    {
      status: 'confirmed',
      remindersEnabled: true,
      'reminders.sent24h': { $ne: true },
      startAt: { $gte: win24From, $lte: win24To },
    },
    { _id: 1 },
  ).lean();

  for (const item of due24) {
    const claimed = await Appointment.findOneAndUpdate(
      { _id: item._id, status: 'confirmed', 'reminders.sent24h': { $ne: true } },
      { $set: { 'reminders.sent24h': true } },
      { new: true },
    ).populate('patient', 'language');
    if (!claimed) continue;

    const lang = (claimed.patient as any)?.language === 'sw' ? 'sw' : 'en';
    const when = longDateTime(claimed.startAt, lang);
    await notifyUser(String(claimed.patient?._id ?? claimed.patient), {
      type: 'reminder',
      title: lang === 'sw' ? 'Kikumbusho: miadi kesho' : 'Reminder: appointment tomorrow',
      body: `${claimed.snap?.audiologistName ?? ''} · ${claimed.snap?.clinicName ?? ''} (${when})`,
      data: { appointmentId: String(claimed._id), reminderStage: '1d' },
      sms: config.SMS_REMINDERS
        ? `HearCare reminder: Your appointment with ${claimed.snap?.audiologistName} at ${claimed.snap?.clinicName} is tomorrow (${when}).`
        : undefined,
      push: true,
    });
    sentCount += 1;
  }

  // 3. Appointment day (2 hours before)
  const due2 = await Appointment.find(
    {
      status: 'confirmed',
      remindersEnabled: true,
      'reminders.sent2h': { $ne: true },
      startAt: { $gte: win2From, $lte: win2To },
    },
    { _id: 1 },
  ).lean();

  for (const item of due2) {
    const claimed = await Appointment.findOneAndUpdate(
      { _id: item._id, status: 'confirmed', 'reminders.sent2h': { $ne: true } },
      { $set: { 'reminders.sent2h': true, 'reminders.sentDayOf': true } },
      { new: true },
    ).populate('patient', 'language');
    if (!claimed) continue;

    const lang = (claimed.patient as any)?.language === 'sw' ? 'sw' : 'en';
    const when = longDateTime(claimed.startAt, lang);
    await notifyUser(String(claimed.patient?._id ?? claimed.patient), {
      type: 'reminder',
      title: lang === 'sw' ? 'Miadi yako iko leo' : 'Your appointment is today',
      body: `${claimed.snap?.audiologistName ?? ''} · ${claimed.snap?.clinicName ?? ''} (${when})`,
      data: { appointmentId: String(claimed._id), reminderStage: 'day_of' },
      sms: config.SMS_REMINDERS
        ? `HearCare reminder: Your appointment with ${claimed.snap?.audiologistName} at ${claimed.snap?.clinicName} is soon (${when}). Please arrive 15 min early.`
        : undefined,
      push: true,
    });
    sentCount += 1;
  }

  // 4. Missed appointment follow-up ("Would you like to reschedule?")
  const missed = await Appointment.find(
    {
      remindersEnabled: true,
      'reminders.sentMissed': { $ne: true },
      $or: [
        { status: 'no_show', startAt: { $gte: missedLookback, $lte: now } },
        { status: 'confirmed', endAt: { $gte: missedLookback, $lte: missedCutoff } },
      ],
    },
    { _id: 1 },
  ).lean();

  for (const item of missed) {
    const claimed = await Appointment.findOneAndUpdate(
      { _id: item._id, 'reminders.sentMissed': { $ne: true } },
      { $set: { 'reminders.sentMissed': true } },
      { new: true },
    ).populate('patient', 'language');
    if (!claimed) continue;

    const lang = (claimed.patient as any)?.language === 'sw' ? 'sw' : 'en';
    await notifyUser(String(claimed.patient?._id ?? claimed.patient), {
      type: 'missed_appointment',
      title: lang === 'sw' ? 'Ulipitwa na miadi — ungependa kupanga upya?' : 'Missed appointment — Would you like to reschedule?',
      body:
        lang === 'sw'
          ? `Miadi yako na ${claimed.snap?.audiologistName ?? ''} (${claimed.snap?.clinicName ?? ''}) haikufanyika. Gusa kupanga tarehe mpya.`
          : `Your visit with ${claimed.snap?.audiologistName ?? ''} at ${claimed.snap?.clinicName ?? ''} was missed. Tap to reschedule.`,
      data: { appointmentId: String(claimed._id), action: 'reschedule' },
      push: true,
    });
    sentCount += 1;
  }

  // 5. ClinicalRecord follow-up reminders (7 days before & 1 day before)
  const recordWindows = [
    { field: 'reminders.sent7d', from: win7dFrom, to: win7dTo, stage: '7d' as const },
    { field: 'reminders.sent24h', from: win24From, to: win24To, stage: '1d' as const },
  ];

  for (const w of recordWindows) {
    const dueRecs = await ClinicalRecord.find(
      {
        remindersEnabled: true,
        [w.field]: { $ne: true },
        nextFollowUpDate: { $gte: w.from, $lte: w.to },
      },
      { _id: 1 },
    ).lean();

    for (const r of dueRecs) {
      const claimed = await ClinicalRecord.findOneAndUpdate(
        { _id: r._id, [w.field]: { $ne: true } },
        { $set: { [w.field]: true } },
        { new: true },
      ).populate('patient', 'language');
      if (!claimed) continue;

      const lang = (claimed.patient as any)?.language === 'sw' ? 'sw' : 'en';
      const title =
        w.stage === '7d'
          ? lang === 'sw'
            ? 'Kikumbusho: ufuatiliaji baada ya siku 7'
            : 'Follow-up reminder: 7 days away'
          : lang === 'sw'
            ? 'Kikumbusho: ufuatiliaji kesho'
            : 'Follow-up reminder: tomorrow';

      await notifyUser(String(claimed.patient?._id ?? claimed.patient), {
        type: 'reminder',
        title,
        body: [claimed.title, claimed.clinicName].filter(Boolean).join(' · '),
        data: { clinicalRecordId: String(claimed._id), reminderStage: w.stage },
        push: true,
      });
      sentCount += 1;
    }
  }

  return sentCount;
}

let task: cron.ScheduledTask | null = null;

export function startReminderJob() {
  if (!config.RUN_JOBS || isTest) return;
  task = cron.schedule('*/5 * * * *', () => {
    runRemindersOnce().catch((err) => logger.error({ err }, 'Reminder job failed'));
  });
  logger.info('Appointment & follow-up reminder job scheduled (every 5 min)');
}

export function stopReminderJob() {
  task?.stop();
  task = null;
}
