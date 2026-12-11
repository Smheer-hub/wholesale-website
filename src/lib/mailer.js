'use strict';
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const config = require('../config');
const { db } = require('../db');

let transport = null;
if (config.smtp.host && config.smtp.user) {
  transport = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: { user: config.smtp.user, pass: config.smtp.pass },
  });
} else {
  console.warn('[mail] SMTP not configured — emails are written to', config.outboxDir);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function layout({ heading, body, cta }) {
  const b = config.business;
  return `<!doctype html><html><body style="margin:0;background:#f2f2ef;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f2ef;padding:32px 12px"><tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #dcdcd6">
    <tr><td style="padding:26px 32px;border-bottom:3px solid #2a3566">
      <div style="font-family:Georgia,serif;font-size:22px;color:#1a1a1a">${esc(config.business.name)}</div>
    </td></tr>
    <tr><td style="padding:36px 32px 12px">
      <h1 style="font-family:Georgia,serif;font-weight:normal;font-size:26px;line-height:1.25;margin:0 0 18px">${esc(heading)}</h1>
      <div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.65;color:#45454a">${body}</div>
      ${cta ? `<p style="margin:28px 0 8px"><a href="${esc(cta.url)}" style="display:inline-block;background:#2a3566;color:#ffffff;text-decoration:none;font-family:Arial,sans-serif;font-size:15px;padding:13px 24px">${esc(cta.label)}</a></p>` : ''}
    </td></tr>
    <tr><td style="padding:24px 32px 30px;font-family:Arial,sans-serif;font-size:12px;line-height:1.6;color:#6b6b6e;border-top:1px solid #e4e4df">
      ${esc(b.name)}, ${esc(b.address.line2)}, ${esc(b.address.city)}, ${esc(b.address.region)}, ${esc(b.address.country)}<br>
      ${b.phones.map((p) => esc(p.display)).join(', ')}<br>${esc(b.emails[0])}<br>
      <a href="${esc(config.baseUrl)}" style="color:#2a3566">${esc(b.domain)}</a>
    </td></tr>
  </table></td></tr></table></body></html>`;
}

async function send({ to, subject, heading, body, cta, text, replyTo }) {
  const recipients = Array.isArray(to) ? to : [to];
  const html = layout({ heading: heading || subject, body, cta });
  const plain = text || body.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&') + (cta ? `\n\n${cta.label}: ${cta.url}` : '');
  for (const addr of recipients) {
    try {
      if (transport) {
        await transport.sendMail({ from: config.smtp.from, to: addr, subject, html, text: plain, replyTo });
      } else {
        fs.mkdirSync(config.outboxDir, { recursive: true });
        const f = path.join(config.outboxDir, `${Date.now()}-${addr.replace(/[^a-z0-9@._-]/gi, '_')}.html`);
        fs.writeFileSync(f, `<!-- To: ${addr} | Subject: ${subject} -->\n${html}`);
        if (!config.isProd) console.log(`[mail:outbox] to=${addr} subject="${subject}"\n${plain}\n`);
      }
      db.prepare('INSERT INTO email_log (to_addr, subject, status) VALUES (?,?,?)').run(addr, subject, transport ? 'sent' : 'outbox');
    } catch (err) {
      console.error('[mail] failed', addr, err.message);
      db.prepare('INSERT INTO email_log (to_addr, subject, status, error) VALUES (?,?,?,?)').run(addr, subject, 'failed', err.message);
    }
  }
}

/* ---------------- Message catalogue (texts from the requirements doc) ---------------- */
const B = () => config.baseUrl;

const templates = {
  applicationReceived: (app) => ({
    to: app.email,
    subject: `We received your wholesale access request (${app.id})`,
    heading: 'Your request is under review',
    body: `<p>Dear ${esc(app.full_name)},</p>
      <p>We’ve received your request (ID <strong>${esc(app.id)}</strong>) and will reply within 1–2 working days.</p>`,
  }),
  applicationApproved: (app) => ({
    to: app.email,
    subject: 'Your wholesale account has been verified',
    heading: `Welcome to the ${config.business.name} wholesale catalog`,
    body: `<p>Dear ${esc(app.full_name)},</p>
      <p>Your account is approved. Log in with <strong>${esc(app.email)}</strong> and choose <em>“Email me a code”</em>.</p>`,
    cta: { label: 'Open the catalog', url: `${B()}/login` },
  }),
  applicationRejected: (app, reason) => ({
    to: app.email,
    subject: 'Update on your wholesale access request',
    heading: 'About your wholesale request',
    body: `<p>Dear ${esc(app.full_name)},</p>
      <p>Your wholesale catalog access request could not be approved at this time.</p>
      ${reason ? `<p><strong>Note from our team:</strong><br>${esc(reason)}</p>` : ''}
      <p>Questions? Reply to this email and quote <strong>${esc(app.id)}</strong>.</p>`,
  }),
  otp: (email, code) => ({
    to: email,
    subject: `${code} is your ${config.business.name} sign-in code`,
    heading: 'Your sign-in code',
    body: `<p>Use this code to sign in to the ${config.business.name} wholesale catalog:</p>
      <p style="font-family:Georgia,serif;font-size:34px;letter-spacing:.35em;color:#1a1a1a;margin:18px 0">${esc(code)}</p>
      <p>The code expires in ${config.otpMinutes} minutes. If you didn’t try to sign in, you can ignore this email.</p>`,
  }),
  passwordResetCode: (email, code) => ({
    to: email,
    subject: `${code} is your code to set your ${config.business.name} password`,
    heading: 'Set your password',
    body: `<p>Use this code to set a new password for your wholesale account:</p>
      <p style="font-family:Georgia,serif;font-size:34px;letter-spacing:.35em;color:#1a1a1a;margin:18px 0">${esc(code)}</p>
      <p>The code expires in ${config.otpMinutes} minutes. If you didn’t ask to set or reset your password, you can ignore this email — your account is unchanged.</p>`,
  }),
  passwordChanged: (customer, ip) => ({
    to: customer.email,
    subject: `Your ${config.business.name} password was changed`,
    heading: 'Your password was changed',
    body: `<p>Dear ${esc(customer.full_name)},</p>
      <p>The password for your wholesale account (<strong>${esc(customer.email)}</strong>) was just set or changed${ip ? ` from IP address ${esc(ip)}` : ''}. Other devices were signed out.</p>
      <p>If this wasn’t you, please reset your password straight away using “Forgot password?” on the login page, and contact us.</p>`,
    cta: { label: 'Go to login', url: `${B()}/login` },
  }),
  adminNewApplication: (app, docCount) => ({
    to: config.adminNotifyEmails,
    subject: `New wholesale application: ${app.business_name} (${app.id})`,
    heading: 'New verification request',
    body: `<p><strong>${esc(app.business_name)}</strong>${app.business_type ? ` — ${esc(app.business_type)}` : ''}<br>
      ${esc(app.full_name)} · ${esc(app.email)} · ${esc(app.phone)}<br>
      ${esc([app.city, app.country].filter(Boolean).join(', '))}${app.preferred_contact ? ` · prefers ${esc(app.preferred_contact)}` : ''}<br>
      ${app.website ? `Website: ${esc(app.website)}<br>` : ''}${app.instagram ? `Instagram: ${esc(app.instagram)}<br>` : ''}Documents uploaded: ${docCount}</p>`,
    cta: { label: 'Review application', url: `${B()}/admin/applications/${app.id}` },
  }),
  adminNewEnquiry: (enq, customer, lines) => ({
    to: config.adminNotifyEmails,
    subject: `Order enquiry ${enq.id} from ${customer.business_name}`,
    heading: 'New order enquiry',
    body: `<p><strong>${esc(customer.business_name)}</strong> (${esc(customer.email)}, ${esc(customer.phone || '')})</p>
      <p>${lines.map((l) => `${esc(l.ref)} × ${esc(l.qty)}${l.variant ? ` (${esc(l.variant)})` : ''}`).join('<br>')}</p>${enq.note ? `<p>Note: ${esc(enq.note)}</p>` : ''}`,
    cta: { label: 'Open in admin', url: `${B()}/admin/enquiries` },
    replyTo: customer.email,
  }),
  enquiryReceived: (enq, customer, lines) => ({
    to: customer.email,
    subject: `We received your order enquiry ${enq.id}`,
    heading: 'Thank you for your enquiry',
    body: `<p>Dear ${esc(customer.full_name)},</p><p>We have received your order enquiry <strong>${esc(enq.id)}</strong>:</p>
      <p>${lines.map((l) => `${esc(l.ref)} × ${esc(l.qty)}${l.variant ? ` (${esc(l.variant)})` : ''}`).join('<br>')}</p>
      <p>Our team will confirm availability, final pricing, shipping and payment details with you shortly.</p>`,
  }),
  adminContact: (m) => ({
    to: config.adminNotifyEmails,
    subject: `Website message: ${m.subject || 'General enquiry'} — ${m.name}`,
    heading: 'New website message',
    body: `<p>${esc(m.name)} · ${esc(m.email)} · ${esc(m.phone || '')}</p><p>${esc(m.message).replace(/\n/g, '<br>')}</p>`,
    replyTo: m.email,
  }),
};

function notify(name, ...args) {
  // fire-and-forget: never block the HTTP response on email delivery
  setImmediate(() => send(templates[name](...args)).catch((e) => console.error('[mail]', e)));
}

module.exports = { send, notify, templates };
