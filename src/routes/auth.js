'use strict';
/**
 * Customer login for approved wholesale buyers. Two ways in:
 *   1. Email + password          (POST /login)
 *   2. Email + one-time code     (POST /login/code → POST /login/verify)
 * plus "Forgot password / set a password" (POST /login/forgot → POST /login/reset) and logout.
 * Sign-up for new buyers stays the verification application at /request-access.
 */
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { db, audit } = require('../db');
const { notify } = require('../lib/mailer');
const { hmac, createSession, destroySession, destroyAllSessionsFor, privatePage, safeEqual } = require('../lib/security');
const { normEmail, EMAIL_RE, validatePassword } = require('../lib/util');

const router = express.Router();
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-customer', 12);
const nowIso = () => new Date().toISOString();

const safeNext = (n) => (typeof n === 'string' && /^\/(catalog|account)(\/|$|\?)/.test(n) ? n : '/catalog');

/** Every login screen is the same template; `step` picks which form is shown. */
function show(res, step, data = {}, status = 200) {
  const titles = { password: 'Log in', email: 'Log in with an email code', code: 'Enter your code', restricted: 'Catalog access restricted', forgot: 'Set or reset your password', reset: 'Choose a new password' };
  res.status(status).render('auth/login', { title: titles[step] || 'Log in', step, email: '', next: '/catalog', error: null, notice: null, remember: true, ...data });
}

const limiter = (limit, windowMin, step = 'password') => rateLimit({
  windowMs: windowMin * 60e3, limit, standardHeaders: 'draft-7', legacyHeaders: false,
  handler: (req, res) => show(res, step, { email: normEmail(req.body.email), next: safeNext(req.body.next), error: 'Too many attempts from your connection. Please wait a few minutes and try again.' }, 429),
});

/** Creates a fresh six-digit code (stored only as a keyed hash) and emails it. Returns an error message or null. */
function issueCode(email, purpose) {
  const recent = db.prepare('SELECT COUNT(*) n FROM otp_codes WHERE email = ? AND created_at > ?').get(email, Date.now() - 3600e3).n;
  if (recent >= 5) return 'We’ve sent several codes already. Please use the latest code in your inbox, or try again in an hour.';
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  db.prepare('UPDATE otp_codes SET consumed = 1 WHERE email = ? AND purpose = ? AND consumed = 0').run(email, purpose);
  db.prepare('INSERT INTO otp_codes (email, code_hash, expires_at, created_at, purpose) VALUES (?,?,?,?,?)')
    .run(email, hmac(`${purpose}:${email}:${code}`), Date.now() + config.otpMinutes * 60e3, Date.now(), purpose);
  notify(purpose === 'reset' ? 'passwordResetCode' : 'otp', email, code);
  return null;
}

/** Checks a code. Returns { ok: true } or { error }. Wrong codes count towards a limit of attempts. */
function checkCode(email, purpose, rawCode) {
  const code = String(rawCode || '').replace(/\D/g, '');
  const otp = db.prepare('SELECT * FROM otp_codes WHERE email = ? AND purpose = ? AND consumed = 0 ORDER BY created_at DESC LIMIT 1').get(email, purpose);
  if (!otp || otp.expires_at < Date.now()) return { error: 'This code has expired. Please request a new one.' };
  if (otp.attempts >= config.otpMaxAttempts) {
    db.prepare('UPDATE otp_codes SET consumed = 1 WHERE id = ?').run(otp.id);
    return { error: 'Too many incorrect attempts. Please request a new code.' };
  }
  if (code.length !== 6 || !safeEqual(hmac(`${purpose}:${email}:${code}`), otp.code_hash)) {
    db.prepare('UPDATE otp_codes SET attempts = attempts + 1 WHERE id = ?').run(otp.id);
    const left = config.otpMaxAttempts - otp.attempts - 1;
    return { error: left > 0 ? `That code isn’t correct. ${left} attempt${left === 1 ? '' : 's'} left.` : 'Too many incorrect attempts. Please request a new code.' };
  }
  db.prepare('UPDATE otp_codes SET consumed = 1 WHERE id = ?').run(otp.id);
  return { ok: true };
}

/** Signs the customer in on this browser (new session id every time) and sends them on. */
function signIn(req, res, customer, { remember, next, how }) {
  destroySession(req, res, 'customer');
  createSession(res, req, 'customer', customer.id, { remember });
  db.prepare('UPDATE customers SET last_login_at = ?, failed_logins = 0, locked_until = NULL WHERE id = ?').run(nowIso(), customer.id);
  audit(`customer:${customer.email}`, 'login.success', String(customer.id), how);
  res.flash('success', `Welcome back, ${customer.full_name.split(' ')[0]}.`);
  res.redirect(customer.access_status === 'active' ? next : '/account');
}

/* ---------------- Login page ---------------- */
router.get('/login', privatePage, (req, res) => {
  if (req.customer) return res.redirect(safeNext(req.query.next));
  show(res, req.query.mode === 'code' ? 'email' : 'password', { next: safeNext(req.query.next), email: normEmail(req.query.email) });
});

/* ---------------- 1. Email + password ---------------- */
router.post('/login', privatePage, limiter(15, 15), (req, res) => {
  const email = normEmail(req.body.email);
  const next = safeNext(req.body.next);
  const remember = req.body.remember === 'on';
  const password = String(req.body.password || '');
  const fail = (error, status = 401) => show(res, 'password', { email, next, remember, error }, status);

  if (!EMAIL_RE.test(email)) return fail('Please enter a valid email address.', 422);
  if (!password) return fail('Please enter your password.', 422);

  const customer = db.prepare('SELECT * FROM customers WHERE email = ?').get(email);
  // always run bcrypt, so the response time doesn't reveal whether an account or password exists
  const ok = bcrypt.compareSync(password.slice(0, 200), customer && customer.password_hash ? customer.password_hash : DUMMY_HASH);

  if (!customer) {
    audit(`visitor:${req.ip}`, 'login.restricted', email);
    return show(res, 'restricted', { email, next }, 403);
  }
  if (customer.locked_until && customer.locked_until > Date.now()) {
    const mins = Math.ceil((customer.locked_until - Date.now()) / 60e3);
    return fail(`Too many incorrect passwords, so password login is paused for ${mins} minute${mins === 1 ? '' : 's'}. You can log in with an email code instead, or reset your password.`, 429);
  }
  if (!customer.password_hash) {
    return fail('You haven’t set a password yet. Log in with an email code instead, or choose “Set a password” below.', 401);
  }
  if (!ok) {
    const failures = (customer.failed_logins || 0) + 1;
    if (failures >= config.loginMaxFailures) {
      db.prepare('UPDATE customers SET failed_logins = 0, locked_until = ? WHERE id = ?').run(Date.now() + config.loginLockMinutes * 60e3, customer.id);
      audit(`visitor:${req.ip}`, 'login.locked', String(customer.id), email);
      return fail(`Too many incorrect passwords, so password login is paused for ${config.loginLockMinutes} minutes. You can log in with an email code instead, or reset your password.`, 429);
    }
    db.prepare('UPDATE customers SET failed_logins = ? WHERE id = ?').run(failures, customer.id);
    audit(`visitor:${req.ip}`, 'login.failed', String(customer.id), email);
    const left = config.loginMaxFailures - failures;
    return fail(`Incorrect email or password.${left <= 2 ? ` ${left} attempt${left === 1 ? '' : 's'} left before password login is paused.` : ''}`);
  }
  signIn(req, res, customer, { remember, next, how: 'password' });
});

/* ---------------- 2. Email + one-time code ---------------- */
router.post('/login/code', privatePage, limiter(12, 15, 'email'), (req, res) => {
  const email = normEmail(req.body.email);
  const next = safeNext(req.body.next);
  const remember = req.body.remember !== undefined ? req.body.remember === 'on' : true;
  if (!EMAIL_RE.test(email)) return show(res, 'email', { email, next, error: 'Please enter a valid email address.' }, 422);
  const customer = db.prepare('SELECT id FROM customers WHERE email = ?').get(email);
  if (!customer) {
    audit(`visitor:${req.ip}`, 'login.restricted', email);
    return show(res, 'restricted', { email, next }, 403);
  }
  const err = issueCode(email, 'login');
  if (err) return show(res, 'code', { email, next, remember, error: err }, 429);
  show(res, 'code', { email, next, remember, notice: 'Code sent — please check your email.' });
});

router.post('/login/verify', privatePage, limiter(20, 15, 'code'), (req, res) => {
  const email = normEmail(req.body.email);
  const next = safeNext(req.body.next);
  const remember = req.body.remember === 'on';
  const r = checkCode(email, 'login', req.body.code);
  if (r.error) return show(res, 'code', { email, next, remember, error: r.error }, 401);
  const customer = db.prepare('SELECT * FROM customers WHERE email = ?').get(email);
  if (!customer) return show(res, 'code', { email, next, error: 'Your account could not be found.' }, 401);
  signIn(req, res, customer, { remember, next, how: 'email code' });
});

/* ---------------- Forgot / set a password ---------------- */
router.get('/login/forgot', privatePage, (req, res) => show(res, 'forgot', { email: normEmail(req.query.email), next: safeNext(req.query.next) }));

router.post('/login/forgot', privatePage, limiter(8, 15, 'forgot'), (req, res) => {
  const email = normEmail(req.body.email);
  const next = safeNext(req.body.next);
  if (!EMAIL_RE.test(email)) return show(res, 'forgot', { email, next, error: 'Please enter a valid email address.' }, 422);
  const customer = db.prepare('SELECT id FROM customers WHERE email = ?').get(email);
  if (!customer) { audit(`visitor:${req.ip}`, 'password.reset_restricted', email); return show(res, 'restricted', { email, next }, 403); }
  const err = issueCode(email, 'reset');
  if (err) return show(res, 'reset', { email, next, error: err }, 429);
  audit(`visitor:${req.ip}`, 'password.reset_requested', String(customer.id), email);
  show(res, 'reset', { email, next, notice: 'We emailed you a 6-digit code.' });
});

router.post('/login/reset', privatePage, limiter(15, 15, 'reset'), (req, res) => {
  const email = normEmail(req.body.email);
  const next = safeNext(req.body.next);
  const fail = (error, status = 422) => show(res, 'reset', { email, next, error }, status);
  const customer = db.prepare('SELECT * FROM customers WHERE email = ?').get(email);
  if (!customer) return fail('Your account could not be found.', 401);
  const pwError = validatePassword(req.body.password, email, config.passwordMinLength);
  if (pwError) return fail(pwError);
  if (String(req.body.password) !== String(req.body.confirm || '')) return fail('The two passwords don’t match.');
  const r = checkCode(email, 'reset', req.body.code);
  if (r.error) return fail(r.error, 401);
  db.prepare('UPDATE customers SET password_hash = ?, password_set_at = ?, failed_logins = 0, locked_until = NULL, updated_at = ? WHERE id = ?')
    .run(bcrypt.hashSync(String(req.body.password), 12), nowIso(), nowIso(), customer.id);
  destroyAllSessionsFor('customer', customer.id); // anyone who knew the old password is signed out
  audit(`customer:${email}`, 'password.reset', String(customer.id));
  notify('passwordChanged', customer, req.ip);
  signIn(req, res, customer, { remember: true, next, how: 'password reset' });
});

/* ---------------- Logout ---------------- */
router.post('/logout', (req, res) => {
  if (req.customer) audit(`customer:${req.customer.email}`, 'logout', String(req.customer.id));
  destroySession(req, res, 'customer');
  res.flash('info', 'You have been logged out.');
  res.redirect('/');
});
// a plain link to /logout shouldn't log anyone out (that would let other sites do it) — explain instead
router.get('/logout', (req, res) => res.redirect(req.customer ? '/account/security' : '/login'));

module.exports = router;
