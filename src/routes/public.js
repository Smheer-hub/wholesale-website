'use strict';
const express = require('express');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { db, audit } = require('../db');
const { notify } = require('../lib/mailer');
const { makeUploader, persistFiles, removeTemp, flatten } = require('../lib/uploads');
const { verifyCsrfAfterUpload } = require('../lib/security');
const { validateApplication, hasProof, PROOF_MESSAGE, CONTACT_METHODS, applicationId, clean, EMAIL_RE, normEmail } = require('../lib/util');

const router = express.Router();

// Shown on the public pages until the first catalog is uploaded in Admin, so a new site never looks empty.
const SAMPLE_COLLECTIONS = [
  ['necklaces', 'Necklaces', 'Chokers, collars and pendant chains.'],
  ['exclusive', 'Exclusive Collection', 'Our most detailed pieces.'],
  ['spirals', 'Spirals', 'Spiral earrings, small to large.'],
  ['locked-hoops', 'Locked Hoops', 'Hoops with a lock, many with stones.'],
  ['classic-hoops', 'Classic Hoops', 'Plain and hammered hoops.'],
  ['ear-cuffs', 'Ear Cuffs', 'No piercing needed.'],
  ['cut-stone-rings', 'Cut Stone Rings', 'Adjustable rings with cut stones.'],
  ['gpc-jewellery', 'Brass Rings', 'Plain and stone-set rings.'],
  ['tiaras', 'Tiaras', 'Forehead pieces and head chains.'],
  ['thread-stuff', 'Gemstone Bracelets', 'Gemstone bead bracelets.'],
  ['beaded-jewellery', 'Beaded Jewellery', 'Beaded necklaces in brass and stone.'],
].map(([slug, title, description]) => ({ slug, title, description, cover_image: `/img/collections/${slug}.jpg`, n: 0 }));

const collectionsTeaser = () => {
  const rows = db.prepare(`
  SELECT c.slug, c.title, c.description, c.cover_image, COUNT(p.id) AS n
  FROM collections c LEFT JOIN products p ON p.collection_id = c.id AND p.is_active = 1
  WHERE c.is_active = 1 GROUP BY c.id ORDER BY c.sort`).all();
  return rows.length ? rows : SAMPLE_COLLECTIONS;
};
const totalDesigns = () => db.prepare('SELECT COUNT(*) n FROM products WHERE is_active = 1').get().n;

router.get('/', (req, res) => {
  res.render('public/home', { title: null, collections: collectionsTeaser(), total: totalDesigns() });
});
router.get('/about', (req, res) => res.render('public/about', { title: 'About Us' }));
router.get('/wholesale', (req, res) => res.render('public/wholesale', { title: 'Wholesale Information', total: totalDesigns() }));
router.get('/collections', (req, res) => {
  res.render('public/collections', { title: 'The Wholesale Catalog', collections: collectionsTeaser(), total: totalDesigns() });
});
router.get('/contact', (req, res) => res.render('public/contact', { title: 'Contact Us', values: {}, errors: {} }));
router.get('/privacy', (req, res) => res.render('public/legal', { title: 'Privacy Policy', page: 'privacy' }));
router.get('/terms', (req, res) => res.render('public/legal', { title: 'Terms of Trade', page: 'terms' }));

const contactLimiter = rateLimit({ windowMs: 15 * 60e3, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false,
  handler: (req, res) => res.status(429).render('public/contact', { title: 'Contact Us', values: req.body, errors: { form: 'Too many messages. Please try again in a few minutes.' } }) });

router.post('/contact', contactLimiter, (req, res) => {
  const line = (s) => s.replace(/\s+/g, ' ');
  const v = { name: line(clean(req.body.name, 120)), email: normEmail(clean(req.body.email, 160)), phone: line(clean(req.body.phone, 25)), subject: line(clean(req.body.subject, 120)), message: clean(req.body.message, 3000) };
  const errors = {};
  if (req.body.website_hp) return res.redirect('/contact'); // honeypot
  if (!v.name) errors.name = 'Please tell us your name.';
  if (!EMAIL_RE.test(v.email)) errors.email = 'Please enter a valid email address.';
  if (v.message.length < 10) errors.message = 'Please write a short message (at least 10 characters).';
  if (Object.keys(errors).length) return res.status(422).render('public/contact', { title: 'Contact Us', values: v, errors });
  db.prepare('INSERT INTO contact_messages (name, email, phone, subject, message, ip) VALUES (?,?,?,?,?,?)').run(v.name, v.email, v.phone, v.subject, v.message, req.ip);
  notify('adminContact', v);
  res.flash('success', 'Thank you — your message has been sent. We usually reply within one business day.');
  res.redirect('/contact');
});

/* ---------------- Verification request (Request Catalog Access) ---------------- */
const interestOptions = () => db.prepare('SELECT title FROM collections WHERE is_active = 1 ORDER BY sort, title').all().map((r) => r.title);

router.get('/request-access', (req, res) => {
  res.render('public/apply', { title: 'Request Catalog Access', countries: require('../lib/countries'), interests: interestOptions(), contactMethods: CONTACT_METHODS, scripts: ['/js/apply.js'] });
});

const applyLimiter = rateLimit({ windowMs: 60 * 60e3, limit: 6, standardHeaders: 'draft-7', legacyHeaders: false,
  handler: (req, res) => res.status(429).json({ ok: false, error: 'Too many submissions from your network. Please try again later or contact us on WhatsApp.' }) });

const PROOF_MAX_FILES = 6;
const uploader = makeUploader([{ name: 'doc_proof', maxCount: PROOF_MAX_FILES }], PROOF_MAX_FILES);

router.post('/request-access', applyLimiter, (req, res, next) => {
  uploader(req, res, (err) => {
    if (err) {
      removeTemp(flatten(req.files));
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `Each file must be under ${config.maxUploadMb} MB.`
        : err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT' ? `Please attach up to ${PROOF_MAX_FILES} files.`
          : err.message || 'Upload failed.';
      return res.status(400).json({ ok: false, error: msg });
    }
    next();
  });
}, verifyCsrfAfterUpload, (req, res) => {
  const files = flatten(req.files);
  if (req.body.company_hp) { removeTemp(files); return res.json({ ok: true, id: 'AP-OK' }); } // honeypot

  const { values, errors } = validateApplication(req.body, config, { collections: interestOptions() });
  if (!hasProof(values, files.length)) errors.documents = PROOF_MESSAGE;
  if (Object.keys(errors).length) {
    removeTemp(files);
    return res.status(422).json({ ok: false, errors, error: 'Please correct the highlighted fields.' });
  }

  const existingOpen = db.prepare("SELECT id FROM applications WHERE email = ? AND status IN ('pending','under_review') ORDER BY created_at DESC").get(values.email);
  if (existingOpen) {
    removeTemp(files);
    return res.status(409).json({ ok: false, error: `An application for this email is already being reviewed (ID ${existingOpen.id}). We’ll be in touch soon.` });
  }
  const existingCustomer = db.prepare('SELECT id, access_status FROM customers WHERE email = ?').get(values.email);
  if (existingCustomer && existingCustomer.access_status === 'active') {
    removeTemp(files);
    return res.status(409).json({ ok: false, error: 'This email already has a verified wholesale account. Please sign in instead.', login: true });
  }
  if (existingCustomer && existingCustomer.access_status === 'disabled') {
    removeTemp(files);
    return res.status(409).json({ ok: false, error: 'Your wholesale account is temporarily paused. Please contact us on WhatsApp or by email and we’ll sort it out.' });
  }
  // a buyer whose access was revoked may apply again; approving the new application restores the account

  let id = applicationId();
  while (db.prepare('SELECT 1 FROM applications WHERE id = ?').get(id)) id = applicationId();

  let docs;
  try { docs = persistFiles(files, `applications/${id}`); } catch (e) { removeTemp(files); return res.status(400).json({ ok: false, error: e.message }); }

  const cols = ['full_name', 'email', 'phone', 'preferred_contact', 'business_name', 'business_type', 'address', 'city', 'country', 'website', 'instagram', 'gst_tax_id', 'expected_volume', 'interests', 'notes'];
  db.transaction(() => {
    db.prepare(`INSERT INTO applications (id, ${cols.join(',')}, ip, user_agent) VALUES (?, ${cols.map(() => '?').join(',')}, ?, ?)`)
      .run(id, ...cols.map((c) => values[c] ?? null), req.ip, (req.get('user-agent') || '').slice(0, 300));
    const ins = db.prepare('INSERT INTO application_documents (application_id, doc_type, original_name, stored_name, mime, size) VALUES (?,?,?,?,?,?)');
    for (const d of docs) ins.run(id, d.field, d.original, d.stored, d.mime, d.size);
  })();
  audit(`applicant:${values.email}`, 'application.submitted', id, `${docs.length} documents`);

  const app = db.prepare('SELECT * FROM applications WHERE id = ?').get(id);
  notify('applicationReceived', app);
  notify('adminNewApplication', app, docs.length);
  res.json({ ok: true, id, redirect: `/request-access/submitted?id=${encodeURIComponent(id)}` });
});

router.get('/request-access/submitted', (req, res) => {
  const id = /^AP-\d{6}-[A-Z0-9]{4}$/.test(req.query.id || '') ? req.query.id : null;
  res.render('public/submitted', { title: 'Verification Request Submitted', appId: id });
});

/* ---------------- SEO ---------------- */
router.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(`User-agent: *
Allow: /
Disallow: /catalog
Disallow: /account
Disallow: /admin
Disallow: /login
Disallow: /request-access/submitted

Sitemap: ${config.baseUrl}/sitemap.xml
`);
});
router.get('/sitemap.xml', (req, res) => {
  const pages = ['/', '/about', '/wholesale', '/collections', '/contact', '/request-access', '/privacy', '/terms'];
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages.map((p) => `  <url><loc>${config.baseUrl}${p}</loc></url>`).join('\n')}
</urlset>`);
});
router.get('/healthz', (req, res) => res.json({ ok: true }));

module.exports = router;
