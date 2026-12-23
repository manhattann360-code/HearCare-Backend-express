import { Router } from 'express';
import { config } from '../config';

export const legalRouter = Router();

function contactLineHtml(): string {
  const email = config.SUPPORT_EMAIL.trim() || 'manhattann360@gmail.com';
  const rawPhone = config.SUPPORT_PHONE.trim();
  const hasRealPhone = Boolean(rawPhone && rawPhone !== '+255700000000');
  const emailLink = `<a href="mailto:${email}">${email}</a>`;
  return hasRealPhone ? `${emailLink} or <strong>${rawPhone}</strong>` : emailLink;
}

function renderPage(title: string, bodyHtml: string) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} — HearCare Tanzania</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: #FAF9F6;
      color: #0F172A;
      line-height: 1.65;
    }
    header {
      background: #FFFFFF;
      border-bottom: 1px solid #E2E8F0;
      padding: 16px 24px;
    }
    .nav {
      max-width: 760px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }
    .brand {
      font-weight: 700;
      font-size: 18px;
      color: #0F766E;
      text-decoration: none;
    }
    .links { display: flex; gap: 18px; font-size: 14px; }
    .links a { color: #334155; text-decoration: none; font-weight: 500; }
    .links a:hover { color: #0F766E; }
    main {
      max-width: 760px;
      margin: 32px auto 64px;
      padding: 0 24px;
    }
    .card {
      background: #FFFFFF;
      border: 1px solid #E2E8F0;
      border-radius: 16px;
      padding: 28px;
    }
    h1 { margin: 0 0 8px; font-size: 28px; line-height: 1.25; }
    h2 { margin: 24px 0 8px; font-size: 18px; color: #0F766E; }
    p, li { color: #334155; font-size: 15px; }
    ul { padding-left: 20px; }
    .muted { color: #64748B; font-size: 13px; }
    .badge {
      display: inline-block;
      background: #CCFBF1;
      color: #0F766E;
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 999px;
      margin-bottom: 12px;
    }
    footer {
      max-width: 760px;
      margin: 24px auto 48px;
      padding: 0 24px;
      font-size: 13px;
      color: #64748B;
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
    }
    footer a { color: #0F766E; text-decoration: none; }
  </style>
</head>
<body>
  <header>
    <div class="nav">
      <a class="brand" href="/">HearCare Tanzania</a>
      <nav class="links">
        <a href="/">Home</a>
        <a href="/privacy">Privacy Policy</a>
        <a href="/terms">Terms of Service</a>
      </nav>
    </div>
  </header>
  <main>
    <div class="card">
      ${bodyHtml}
    </div>
  </main>
  <footer>
    <span>&copy; ${new Date().getFullYear()} HearCare Tanzania</span>
    <span><a href="/privacy">Privacy Policy</a> &middot; <a href="/terms">Terms of Service</a></span>
  </footer>
</body>
</html>`;
}

legalRouter.get('/', (_req, res) => {
  res.type('html').send(
    renderPage(
      'Hearing Care, Closer to You',
      `
      <span class="badge">HearCare Tanzania Mobile App</span>
      <h1>Hearing care, closer to you</h1>
      <p>HearCare connects patients across Tanzania with verified audiologists, ENT specialists, and hearing clinics. The mobile app offers bilingual (English &amp; Kiswahili) ear-care education, preliminary hearing screening, a personal Hearing Passport, and clinic appointment booking.</p>
      <h2>For Patients &amp; Families</h2>
      <ul>
        <li>Sign in easily with your Google account to browse ear-care guides and verified clinics.</li>
        <li>Take a guided hearing check and store results in your Hearing Passport.</li>
        <li>Book and manage appointments with verified audiologists and ENT doctors.</li>
      </ul>
      <h2>For Clinics, ENT Doctors &amp; Audiologists</h2>
      <ul>
        <li>Register your clinic or specialist profile with verified contact credentials.</li>
        <li>Manage consultation schedules, patient bookings, and follow-up care.</li>
      </ul>
      <h2>Contact &amp; Support</h2>
      <p>For support or privacy inquiries, contact us at ${contactLineHtml()}.</p>
      `,
    ),
  );
});

legalRouter.get('/privacy', (_req, res) => {
  res.type('html').send(
    renderPage(
      'Privacy Policy',
      `
      <h1>Privacy Policy</h1>
      <p class="muted">Effective Date: December 2026 &middot; HearCare Tanzania</p>
      <p>HearCare Tanzania ("HearCare", "we", "our") respects your privacy and is committed to protecting the personal and health-related information you share when using the HearCare mobile application and services.</p>

      <h2>1. Information We Collect</h2>
      <ul>
        <li><strong>Google Account Information:</strong> When you sign in with Google, we receive your Google user ID, email address, display name, and profile photo URL solely to create and authenticate your HearCare account.</li>
        <li><strong>Phone Number:</strong> When you verify your phone number via SMS OTP (required before hearing screening, booking appointments, or registering as a clinic/specialist), we store your verified phone number to send booking confirmations, appointment reminders, and clinic communications.</li>
        <li><strong>Hearing &amp; Appointment Data:</strong> Hearing screening results, appointment bookings, follow-up check-ins, and any clinical documents you choose to upload to your Hearing Passport.</li>
        <li><strong>Clinic / Specialist Profile Data:</strong> For registered clinics, ENT doctors, and audiologists, we store professional details, clinic location, services, and consultation hours you submit.</li>
      </ul>

      <h2>2. How We Use Your Information</h2>
      <ul>
        <li>To authenticate your account and maintain your secure session.</li>
        <li>To connect you with verified audiologists, ENT doctors, and hearing clinics when you book an appointment.</li>
        <li>To save your hearing screening history and Hearing Passport records for your own reference.</li>
        <li>To send appointment reminders and important clinic updates.</li>
      </ul>
      <p>We do <strong>not</strong> sell your personal data or Google account information to third parties, and we do not use your data for third-party advertising.</p>

      <h2>3. Data Security &amp; Retention</h2>
      <p>Authentication tokens are stored securely on your device, and all communication with HearCare servers is encrypted over HTTPS. We retain your account data only as long as your account remains active.</p>

      <h2>4. Account &amp; Data Deletion</h2>
      <p>You can permanently delete your HearCare account at any time inside the app via <strong>Profile &rarr; Delete Account</strong>. Deleting your account cancels upcoming appointments, revokes all active sessions, and removes your personal identifiers.</p>

      <h2>5. Contact Us</h2>
      <p>If you have any questions about this Privacy Policy, please contact HearCare support at ${contactLineHtml()}.</p>
      `,
    ),
  );
});

legalRouter.get('/terms', (_req, res) => {
  res.type('html').send(
    renderPage(
      'Terms of Service',
      `
      <h1>Terms of Service</h1>
      <p class="muted">Effective Date: December 2026 &middot; HearCare Tanzania</p>
      <p>By accessing or using the HearCare mobile application, you agree to these Terms of Service.</p>

      <h2>1. Medical &amp; Screening Disclaimer</h2>
      <p>HearCare provides educational information and preliminary hearing screening tools. <strong>Screening results in the app are not a medical diagnosis</strong> and do not replace an in-person clinical evaluation by a qualified audiologist or ENT doctor. If you experience sudden hearing loss, severe ear pain, bleeding, or discharge, seek urgent medical care immediately.</p>

      <h2>2. Accounts &amp; Eligibility</h2>
      <ul>
        <li>You must sign in with a valid Google account to access HearCare features.</li>
        <li>Each Google account holds one role: either a Client/Patient account or a Clinic/ENT/Audiologist account.</li>
        <li>You are responsible for providing accurate phone and booking details when scheduling clinic visits or registering a practice.</li>
      </ul>

      <h2>3. Appointments &amp; Clinics</h2>
      <p>HearCare facilitates appointment scheduling between patients and independent verified clinics and specialists. Consultation fees, insurance acceptance, and clinical care are provided directly by the selected clinic.</p>

      <h2>4. Acceptable Use</h2>
      <p>You agree not to misuse the service, impersonate a healthcare professional, or attempt unauthorized access to other users' records.</p>

      <h2>5. Contact</h2>
      <p>Questions about these Terms may be directed to HearCare support at ${contactLineHtml()}.</p>
      `,
    ),
  );
});
