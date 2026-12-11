'use strict';
const crypto = require('crypto');
const { db } = require('../db');
const config = require('../config');

const CUSTOMER_COOKIE = 'si_sid';
const ADMIN_COOKIE = 'si_adm';
const CSRF_COOKIE = 'si_csrf';

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const hmac = (s) => crypto.createHmac('sha256', config.sessionSecret).update(String(s)).digest('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

function cookieOpts(maxAgeMs) {
  return {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeMs,
  };
}

/* ---------- Sessions (opaque token in cookie, only its hash in DB) ---------- */
/**
 * Starts a new session (always a fresh random token — never reuses an old one, which prevents session fixation).
 * Customers who don't tick "Keep me signed in" get a browser-session cookie and a short server-side lifetime.
 */
function createSession(res, req, kind, subjectId, { remember = true } = {}) {
  const token = randomToken(32);
  const now = Date.now();
  const ttl = kind === 'admin' ? config.adminSessionHours * 3600e3
    : (remember ? config.customerSessionDays * 86400e3 : config.shortSessionHours * 3600e3);
  db.prepare(`INSERT INTO sessions (id_hash, kind, subject_id, csrf, created_at, expires_at, last_seen, ip, user_agent, remember)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(hmac(token), kind, subjectId, randomToken(16), now, now + ttl, now, req.ip, (req.get('user-agent') || '').slice(0, 300), remember ? 1 : 0);
  const opts = cookieOpts(ttl);
  if (kind === 'customer' && !remember) delete opts.maxAge; // cookie disappears when the browser closes
  res.cookie(kind === 'admin' ? ADMIN_COOKIE : CUSTOMER_COOKIE, token, opts);
  return hmac(token);
}

function destroySession(req, res, kind) {
  const name = kind === 'admin' ? ADMIN_COOKIE : CUSTOMER_COOKIE;
  const token = req.cookies[name];
  if (token) db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(hmac(token));
  res.clearCookie(name, { path: '/' });
}

function destroyAllSessionsFor(kind, subjectId, exceptIdHash = null) {
  if (exceptIdHash) return db.prepare('DELETE FROM sessions WHERE kind = ? AND subject_id = ? AND id_hash != ?').run(kind, subjectId, exceptIdHash).changes;
  return db.prepare('DELETE FROM sessions WHERE kind = ? AND subject_id = ?').run(kind, subjectId).changes;
}

const getSession = db.prepare('SELECT * FROM sessions WHERE id_hash = ?');
const touchSession = db.prepare('UPDATE sessions SET last_seen = ? WHERE id_hash = ?');
const getCustomer = db.prepare('SELECT * FROM customers WHERE id = ?');
const getAdmin = db.prepare('SELECT id, email, name, is_active FROM admins WHERE id = ?');

function lookup(req, cookieName, kind) {
  const token = req.cookies[cookieName];
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const idHash = hmac(token);
  const s = getSession.get(idHash);
  if (!s || s.kind !== kind) return null;
  const now = Date.now();
  if (s.expires_at < now) {
    db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(idHash);
    return null;
  }
  if (now - s.last_seen > 60e3) touchSession.run(now, idHash);
  return s;
}

/** Loads the customer and admin for this request FRESH from the database on every request,
 *  so a revoked/disabled customer loses catalog access on their very next request. */
function loadIdentity(req, res, next) {
  const cs = lookup(req, CUSTOMER_COOKIE, 'customer');
  if (cs) {
    const c = getCustomer.get(cs.subject_id);
    if (c) { req.customer = c; req.customerSessionId = cs.id_hash; }
  }
  const as = lookup(req, ADMIN_COOKIE, 'admin');
  if (as) {
    const a = getAdmin.get(as.subject_id);
    if (a && a.is_active) req.admin = a;
  }
  res.locals.customer = req.customer || null;
  res.locals.admin = req.admin || null;
  next();
}

/* ---------- CSRF: double-submit cookie + Origin check ---------- */
const wantsJson = (req) => req.xhr || (req.get('accept') || '').includes('application/json') || (req.get('content-type') || '').includes('application/json');
function csrfFail(req, res, message = 'Your form session expired. Please go back, refresh the page and try again.') {
  if (wantsJson(req)) return res.status(403).json({ ok: false, error: 'Your session expired. Please refresh the page and try again.' });
  return res.status(403).render('error', { title: 'Session expired', message, code: 403 });
}
// Only these routes accept file uploads; they check the token themselves once the upload is parsed.
const MULTIPART_ROUTES = [/^\/request-access$/, /^\/admin\/catalogs\/?$/, /^\/admin\/products\/(new|\d+)$/, /^\/admin\/applications\/AP-[A-Z0-9-]+\/documents$/];

function csrf(req, res, next) {
  let token = req.cookies[CSRF_COOKIE];
  if (!token || typeof token !== 'string' || token.length < 20) {
    token = randomToken(24);
    res.cookie(CSRF_COOKIE, token, cookieOpts(7 * 86400e3));
  }
  res.locals.csrfToken = token;
  req.csrfToken = token;

  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();

  // Origin / Referer must match our own host when present
  const origin = req.get('origin') || req.get('referer');
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.host !== req.get('host')) return csrfFail(req, res, 'This form was sent from another website, so it was blocked for your safety.');
    } catch (_) {
      return csrfFail(req, res, 'This form was sent from another website, so it was blocked for your safety.');
    }
  }
  // multipart bodies are verified after multer parses them (see verifyCsrfAfterUpload) — but ONLY on
  // the upload routes. Anywhere else a multipart body would otherwise skip the token check entirely.
  if ((req.get('content-type') || '').toLowerCase().startsWith('multipart/form-data')) {
    if (MULTIPART_ROUTES.some((re) => re.test(req.path))) return next();
    return csrfFail(req, res);
  }
  const sent = (req.body && req.body._csrf) || req.get('x-csrf-token');
  if (!sent || !safeEqual(sent, req.cookies[CSRF_COOKIE] || '')) return csrfFail(req, res);
  next();
}

function verifyCsrfAfterUpload(req, res, next) {
  const sent = (req.body && req.body._csrf) || req.get('x-csrf-token');
  if (!sent || !safeEqual(sent, req.cookies[CSRF_COOKIE] || '')) {
    // drop whatever was uploaded with the rejected request
    const files = req.file ? [req.file] : Object.values(req.files || {}).flat();
    for (const f of files) { try { require('fs').unlinkSync(f.path); } catch (_) { /* gone */ } }
    return csrfFail(req, res);
  }
  next();
}

function safeEqual(a, b) {
  const A = Buffer.from(String(a)); const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

/* ---------- Access guards ---------- */
function privatePage(req, res, next) {
  res.set('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet, noimageindex');
  res.set('Cache-Control', 'private, no-store, max-age=0');
  res.locals.noindex = true;
  next();
}

function requireCustomer(req, res, next) {
  if (req.customer) return next();
  const nextUrl = encodeURIComponent(req.originalUrl);
  return res.redirect(`/login?next=${nextUrl}`);
}

/** THE catalog gate. Runs on the server for every catalog page, media file and enquiry. */
function requireCatalogAccess(req, res, next) {
  if (req.admin) { res.locals.adminPreview = !req.customer; return next(); }
  if (!req.customer) {
    if (req.path.startsWith('/media/') || req.xhr || (req.get('accept') || '').includes('application/json')) {
      return res.status(401).type('text/plain').send('Not authorised');
    }
    return res.status(403).render('catalog/locked', { title: 'Wholesale Buyers Only' });
  }
  if (req.customer.access_status !== 'active') {
    if (req.path.startsWith('/media/')) return res.status(403).type('text/plain').send('Access paused');
    return res.status(403).render('catalog/paused', { title: 'Catalog access paused' });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (req.admin) return next();
  return res.redirect(`/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
}

function cleanupExpired() {
  const now = Date.now();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM otp_codes WHERE expires_at < ?').run(now - 86400e3);
}

module.exports = {
  sha256, hmac, randomToken, createSession, destroySession, destroyAllSessionsFor,
  loadIdentity, csrf, verifyCsrfAfterUpload, privatePage, requireCustomer, requireCatalogAccess,
  requireAdmin, cleanupExpired, safeEqual,
};
