'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { db, audit } = require('../db');
const { notify } = require('../lib/mailer');
const { privatePage, requireCustomer, destroyAllSessionsFor, destroySession } = require('../lib/security');
const { clean, validatePassword, describeDevice } = require('../lib/util');

const router = express.Router();
router.use(privatePage, requireCustomer);

router.get('/', (req, res) => {
  const enquiries = db.prepare('SELECT * FROM enquiries WHERE customer_id = ? ORDER BY created_at DESC LIMIT 20').all(req.customer.id);
  res.render('account/profile', { title: 'My Profile', tab: 'profile', enquiries, errors: {} });
});

router.post('/', (req, res) => {
  const full_name = clean(req.body.full_name, 120).replace(/\s+/g, ' ');
  const phone = clean(req.body.phone, 25).replace(/\s+/g, ' ');
  const errors = {};
  if (full_name.length < 2) errors.full_name = 'Please enter your name.';
  if (!/^\+?[0-9 ()-]{7,20}$/.test(phone)) errors.phone = 'Please enter a valid phone number with country code.';
  if (Object.keys(errors).length) {
    const enquiries = db.prepare('SELECT * FROM enquiries WHERE customer_id = ? ORDER BY created_at DESC LIMIT 20').all(req.customer.id);
    return res.status(422).render('account/profile', { title: 'My Profile', tab: 'profile', enquiries, errors, values: { full_name, phone } });
  }
  db.prepare("UPDATE customers SET full_name = ?, phone = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(full_name, phone, req.customer.id);
  audit(`customer:${req.customer.email}`, 'profile.updated', String(req.customer.id));
  res.flash('success', 'Your profile has been updated.');
  res.redirect('/account');
});

router.get('/business', (req, res) => {
  // a customer only ever sees their OWN application, looked up by their session's customer id
  const app = req.customer.application_id ? db.prepare('SELECT * FROM applications WHERE id = ?').get(req.customer.application_id) : null;
  res.render('account/business', { title: 'Business Information', tab: 'business', app });
});

/* ---------------- Login & security ---------------- */
function renderSecurity(req, res, status = 200, errors = {}) {
  const sessions = db.prepare("SELECT id_hash, created_at, last_seen, expires_at, ip, user_agent, remember FROM sessions WHERE kind = 'customer' AND subject_id = ? AND expires_at > ? ORDER BY last_seen DESC")
    .all(req.customer.id, Date.now())
    .map((s) => ({ ...s, device: describeDevice(s.user_agent), current: s.id_hash === req.customerSessionId }));
  res.status(status).render('account/security', { title: 'Login & security', tab: 'security', sessions, errors, minLength: config.passwordMinLength });
}

router.get('/security', (req, res) => renderSecurity(req, res));

const pwLimiter = rateLimit({ windowMs: 15 * 60e3, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false,
  handler: (req, res) => { res.flash('error', 'Too many attempts. Please wait a few minutes and try again.'); res.redirect('/account/security'); } });

router.post('/security/password', pwLimiter, (req, res) => {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.customer.id);
  const errors = {};
  if (c.password_hash && !bcrypt.compareSync(String(req.body.current || '').slice(0, 200), c.password_hash)) errors.current = 'Your current password isn’t correct.';
  const pwError = validatePassword(req.body.password, c.email, config.passwordMinLength);
  if (pwError) errors.password = pwError;
  else if (String(req.body.password) !== String(req.body.confirm || '')) errors.confirm = 'The two passwords don’t match.';
  if (Object.keys(errors).length) return renderSecurity(req, res, 422, errors);
  const ts = new Date().toISOString();
  db.prepare('UPDATE customers SET password_hash = ?, password_set_at = ?, failed_logins = 0, locked_until = NULL, updated_at = ? WHERE id = ?')
    .run(bcrypt.hashSync(String(req.body.password), 12), ts, ts, c.id);
  const others = destroyAllSessionsFor('customer', c.id, req.customerSessionId);
  audit(`customer:${c.email}`, c.password_hash ? 'password.changed' : 'password.set', String(c.id), others ? `${others} other sessions signed out` : null);
  notify('passwordChanged', c, req.ip);
  res.flash('success', c.password_hash ? `Password changed.${others ? ' Your other devices were logged out.' : ''}` : 'Password set. Next time you can log in with your email and this password.');
  res.redirect('/account/security');
});

router.post('/security/signout-others', (req, res) => {
  const n = destroyAllSessionsFor('customer', req.customer.id, req.customerSessionId);
  audit(`customer:${req.customer.email}`, 'sessions.signed_out_others', String(req.customer.id), `${n} sessions`);
  res.flash('success', n ? `Logged out of ${n} other device${n === 1 ? '' : 's'}.` : 'You weren’t logged in anywhere else.');
  res.redirect('/account/security');
});

router.post('/security/signout-all', (req, res) => {
  destroyAllSessionsFor('customer', req.customer.id);
  destroySession(req, res, 'customer');
  audit(`customer:${req.customer.email}`, 'sessions.signed_out_all', String(req.customer.id));
  res.flash('info', 'You have been logged out on every device.');
  res.redirect('/login');
});

module.exports = router;
