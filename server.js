'use strict';
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const cookieParser = require('cookie-parser');

const config = require('./src/config');
require('./src/db');
const { seedCatalog, seedAdmin, registerSeedCatalog, refreshDescriptions } = require('./src/seed');
const { loadIdentity, csrf, cleanupExpired } = require('./src/lib/security');
const util = require('./src/lib/util');

seedCatalog();
registerSeedCatalog();
refreshDescriptions();
seedAdmin();
require('./src/lib/catalog-import').resumePending();

const app = express();
app.set('trust proxy', config.trustProxy);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      'default-src': ["'self'"],
      'script-src': ["'self'"],
      'style-src': ["'self'"],
      'img-src': ["'self'", 'data:', 'blob:'],
      'font-src': ["'self'"],
      'frame-src': ['https://www.google.com', "'self'"],
      'connect-src': ["'self'"],
      'form-action': ["'self'", 'https://wa.me', 'https://api.whatsapp.com'],
      'object-src': ["'none'"],
      'frame-ancestors': ["'self'"],
      'upgrade-insecure-requests': config.isProd ? [] : null,
    },
  },
  crossOriginEmbedderPolicy: false,
  hsts: config.isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}));
app.use(compression());
app.use(cookieParser());
app.use(express.urlencoded({ extended: false, limit: '200kb' }));
app.use(express.json({ limit: '200kb' }));

// Static, PUBLIC assets only. Catalog photos and uploaded documents are NOT in /public.
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: config.isProd ? '7d' : 0,
  setHeaders: (res, p) => { if (/\.(woff2?|png|jpg|svg|ico)$/.test(p)) res.set('Cache-Control', 'public, max-age=2592000'); },
}));

app.use(loadIdentity);

// shared template helpers
app.use((req, res, next) => {
  res.locals.biz = config.business;
  res.locals.cfg = config;
  res.locals.u = util;
  res.locals.path = req.path;
  res.locals.baseUrl = config.baseUrl;
  res.locals.noindex = res.locals.noindex || false;
  res.locals.flash = null;
  if (req.cookies.si_flash) {
    try { res.locals.flash = JSON.parse(Buffer.from(req.cookies.si_flash, 'base64url').toString()); } catch (_) { /* ignore */ }
    res.clearCookie('si_flash', { path: '/' });
  }
  res.flash = (type, message) => res.cookie('si_flash', Buffer.from(JSON.stringify({ type, message })).toString('base64url'), { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, path: '/', maxAge: 60e3 });
  next();
});

app.use(csrf);

app.use('/', require('./src/routes/public'));
app.use('/', require('./src/routes/auth'));
app.use('/account', require('./src/routes/account'));
app.use('/catalog', require('./src/routes/catalog'));
app.use('/admin', require('./src/routes/admin'));

app.use((req, res) => res.status(404).render('error', { title: 'Page not found', code: 404, message: 'The page you were looking for doesn’t exist or has moved.' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  const wantsJson = req.xhr || (req.get('accept') || '').includes('application/json');
  if (wantsJson) return res.status(err.status || 500).json({ ok: false, error: config.isProd ? 'Something went wrong. Please try again.' : err.message });
  res.status(err.status || 500).render('error', { title: 'Something went wrong', code: err.status || 500, message: 'An unexpected error occurred. Please try again in a moment.' });
});

setInterval(cleanupExpired, 60 * 60e3).unref();
cleanupExpired();

if (require.main === module) {
  const server = app.listen(config.port, () => console.log(`Website running on ${config.baseUrl} (port ${config.port})`));
  server.requestTimeout = 0; // large catalog uploads can take longer than Node's default 5 minutes
}
module.exports = app;
