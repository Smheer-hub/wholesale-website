'use strict';
const crypto = require('crypto');

const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function code(n) {
  const b = crypto.randomBytes(n);
  return Array.from(b, (x) => ALPH[x % ALPH.length]).join('');
}
function yymmdd(d = new Date()) {
  return d.toISOString().slice(2, 10).replace(/-/g, '');
}
const applicationId = () => `AP-${yymmdd()}-${code(4)}`;
const enquiryId = () => `EQ-${yymmdd()}-${code(4)}`;

const normEmail = (e) => String(e || '').trim().toLowerCase();
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,24}$/i;
const PHONE_RE = /^\+?[0-9 ()-]{7,20}$/;
const URL_RE = /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,24}(\/[^\s]*)?$/i;
const IG_RE = /^@?[a-z0-9._]{1,30}$/i;

const clean = (v, max = 300) => String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);

/*
 * Sign-up (v3): only what we need to verify a trade buyer.
 * Required: name, business name, email, phone/WhatsApp, country, and at least ONE way to verify the
 * business — a proof document, a website or a business Instagram. Everything else can be added by an admin.
 */
const CONTACT_METHODS = ['WhatsApp', 'Email', 'Phone call'];
const singleLine = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ') : v);
function normInstagram(raw) {
  const h = String(raw || '').trim().replace(/^https?:\/\/(www\.)?instagram\.com\//i, '').replace(/[/?#].*$/, '');
  return h ? '@' + h.replace(/^@/, '') : '';
}

function validateApplication(body, cfg, opts = {}) {
  const v = {};
  const errors = {};
  const req = (k, label, max = 200) => {
    v[k] = clean(body[k], max);
    if (!v[k]) errors[k] = `${label} is required.`;
  };
  const opt = (k, max = 300) => { v[k] = clean(body[k], max) || null; };

  req('full_name', 'Your name', 120);
  req('email', 'Business email', 160);
  if (v.email && !EMAIL_RE.test(v.email)) errors.email = 'Please enter a valid email address.';
  v.email = normEmail(v.email);
  req('phone', 'Phone / WhatsApp number', 25);
  if (v.phone && (!PHONE_RE.test(v.phone) || v.phone.replace(/\D/g, '').length < 7)) errors.phone = 'Use digits with country code, e.g. +44 7700 900123.';
  v.preferred_contact = CONTACT_METHODS.includes(body.preferred_contact) ? body.preferred_contact : null;
  req('business_name', 'Business name', 160);
  // business type and city aren't asked for any more; the database keeps them as empty text
  v.business_type = cfg.businessTypes.includes(clean(body.business_type, 80)) ? clean(body.business_type, 80) : '';
  req('country', 'Country', 80);
  v.city = clean(body.city, 80);
  opt('address', 300);
  opt('website', 200);
  if (v.website && !URL_RE.test(v.website)) errors.website = 'Please enter a valid website address, e.g. www.yourstore.com.';
  opt('instagram', 100);
  if (v.instagram) {
    const h = normInstagram(v.instagram);
    if (!IG_RE.test(h)) errors.instagram = 'Enter your handle, e.g. @yourboutique.';
    else v.instagram = h;
  }
  opt('gst_tax_id', 40);
  v.expected_volume = cfg.volumeOptions.includes(clean(body.expected_volume, 80)) ? clean(body.expected_volume, 80) : null;
  // collections they're interested in (optional, only known titles are kept)
  const allowed = opts.collections || [];
  const picked = [].concat(body.interests || []).map((x) => clean(x, 80)).filter((x) => allowed.includes(x));
  v.interests = picked.length ? [...new Set(picked)].join(', ') : null;
  opt('notes', 1000);
  for (const k of Object.keys(v)) if (!['address', 'notes'].includes(k)) v[k] = singleLine(v[k]);
  // the "at least one proof" rule needs the uploaded files, so the route checks it (see hasProof)
  return { values: v, errors };
}
/** true when the applicant gave us at least one way to verify them */
const hasProof = (values, fileCount) => fileCount > 0 || !!values.website || !!values.instagram;
const PROOF_MESSAGE = 'Add a website, Instagram or a document.';

/* Admin corrections to an application: same shape, but nothing is forced except the identity fields. */
function validateAdminApplication(body, cfg) {
  const v = {}; const errors = {};
  const t = (k, max) => { v[k] = singleLine(clean(body[k], max)) || null; };
  ['full_name', 'phone', 'business_name', 'business_type', 'city', 'country'].forEach((k) => t(k, k === 'business_name' ? 160 : 120));
  v.email = normEmail(clean(body.email, 160));
  if (!v.full_name) errors.full_name = 'Name is required.';
  if (!EMAIL_RE.test(v.email)) errors.email = 'A valid email is required.';
  if (!v.phone) errors.phone = 'Phone is required.';
  if (!v.business_name) errors.business_name = 'Business name is required.';
  v.business_type = v.business_type || ''; // optional; stored as empty text
  v.city = v.city || '';
  if (!v.country) errors.country = 'Country is required.';
  v.preferred_contact = CONTACT_METHODS.includes(body.preferred_contact) ? body.preferred_contact : null;
  v.address = clean(body.address, 300) || null;
  t('state', 80); t('postal_code', 20); t('website', 200); t('gst_tax_id', 40); t('expected_volume', 80); t('interests', 400); t('other_social', 200);
  v.notes = clean(body.notes, 1000) || null;
  v.instagram = body.instagram ? normInstagram(clean(body.instagram, 100)) : null;
  if (v.instagram && !IG_RE.test(v.instagram)) errors.instagram = 'Instagram handle looks wrong.';
  if (v.website && !URL_RE.test(v.website)) errors.website = 'Website address looks wrong.';
  void cfg;
  return { values: v, errors };
}

const DOC_TYPES = {
  doc_proof: { label: 'Business proof', max: 6 }, // the single upload box on the simplified sign-up form
  doc_admin: { label: 'Added by admin', max: 6 },
  // document types used by the earlier, longer form (kept so older applications still show the right labels)
  doc_registration: { label: 'Business registration', max: 2 },
  doc_tax: { label: 'GST / Tax / VAT certificate', max: 2 },
  doc_license: { label: 'Business / trade licence', max: 2 },
  doc_photos: { label: 'Store / business photos', max: 4 },
  doc_other: { label: 'Other business proof', max: 3 },
};

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function money(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '';
  return '$' + (Math.round(n * 100) / 100).toFixed(2).replace(/\.00$/, '');
}
function fmtDate(iso, withTime = false) {
  if (!iso) return '—';
  const d = new Date(iso);
  const opts = { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' };
  if (withTime) Object.assign(opts, { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleString('en-GB', opts);
}
const STATUS_LABEL = { pending: 'Pending', under_review: 'Under Review', approved: 'Approved', rejected: 'Rejected', active: 'Active', revoked: 'Revoked', disabled: 'Disabled', new: 'New', contacted: 'Contacted', closed: 'Closed' };

/* Password rules for customer accounts: long enough, not obvious, not the email address. */
const COMMON_PASSWORDS = new Set(['password', 'password1', 'password12', 'password123', 'password1234', '1234567890', '0123456789', '12345678910', 'qwertyuiop', 'qwerty12345', 'iloveyou12', 'abcdefghij', 'abcd123456', 'welcome123', 'letmein123', 'admin12345', 'yourbrand123', 'yourbrand2026', 'jewellery123', 'wholesale123', '1111111111', '0000000000', 'aaaaaaaaaa', 'passw0rd123']);
function validatePassword(pw, email, minLength = 10) {
  const p = String(pw || '');
  if (p.length < minLength) return `Use at least ${minLength} characters.`;
  if (p.length > 200) return 'That password is too long (200 characters at most).';
  if (/^(.)\1+$/.test(p) || COMMON_PASSWORDS.has(p.toLowerCase())) return 'That password is too easy to guess. Try a short phrase, e.g. “three blue brass rings”.';
  const local = String(email || '').split('@')[0].toLowerCase();
  if (p.toLowerCase() === String(email || '').toLowerCase() || (local.length >= 4 && p.toLowerCase().includes(local))) return 'Your password shouldn’t contain your email address.';
  return null;
}

/* Short device description for the "where you're signed in" list */
function describeDevice(ua) {
  const s = String(ua || '');
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Chrome\//.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : 'Browser';
  const os = /iPhone|iPad/.test(s) ? 'iPhone / iPad' : /Android/.test(s) ? 'Android' : /Windows/.test(s) ? 'Windows' : /Mac OS X|Macintosh/.test(s) ? 'Mac' : /Linux/.test(s) ? 'Linux' : 'Unknown device';
  return `${browser} on ${os}`;
}

module.exports = {
  validatePassword, describeDevice,
  applicationId, enquiryId, normEmail, EMAIL_RE, clean, validateApplication, validateAdminApplication, hasProof, PROOF_MESSAGE, CONTACT_METHODS, DOC_TYPES, money, fmtDate, STATUS_LABEL, esc,
};
