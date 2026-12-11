'use strict';
const fs = require('fs');
const path = require('path');
const express = require('express');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { db, audit } = require('../db');
const { notify } = require('../lib/mailer');
const { privatePage, requireCatalogAccess } = require('../lib/security');
const { enquiryId, clean } = require('../lib/util');

const router = express.Router();

// Every single route below — pages, JSON and image files — passes through the server-side gate.
router.use(privatePage, requireCatalogAccess);

const PER_PAGE = 48;
const SORTS = {
  default: 'p.sort ASC',
  'price-asc': 'p.price_from IS NULL, p.price_from ASC, p.sort ASC',
  'price-desc': 'p.price_from DESC, p.sort ASC',
  ref: 'p.ref ASC',
  new: 'p.is_new DESC, p.created_at DESC, p.sort ASC',
};

/** True when a product photo file is really on disk (a missing file would show as a broken picture). */
const mediaExists = (rel) => !!rel && fs.existsSync(path.join(config.mediaDir, rel));
const thumbOf = (img) => img.replace(/\.(jpg|jpeg|png|webp)$/, '_t.$1');

function hydrate(p) {
  const hasFull = mediaExists(p.image);
  const hasThumb = hasFull && mediaExists(thumbOf(p.image));
  return {
    ...p,
    details: JSON.parse(p.details || '[]'),
    variants: JSON.parse(p.variants || '[]'),
    thumb: hasFull ? `/catalog/media/${hasThumb ? thumbOf(p.image) : p.image}` : null,
    full: hasFull ? `/catalog/media/${p.image}` : null,
  };
}

const firstImages = db.prepare('SELECT image FROM products WHERE collection_id = ? AND is_active = 1 AND image IS NOT NULL ORDER BY sort LIMIT 25');
const collections = () => db.prepare(`
  SELECT c.*, COUNT(p.id) AS n, MIN(p.price_from) AS min_price
  FROM collections c LEFT JOIN products p ON p.collection_id = c.id AND p.is_active = 1
  WHERE c.is_active = 1 GROUP BY c.id ORDER BY c.sort`).all()
  // cover tile = the first design whose photo is actually on disk
  .map((c) => {
    const img = (firstImages.all(c.id).find((r) => mediaExists(r.image)) || {}).image || null;
    return { ...c, first_image: img, first_thumb: img ? (mediaExists(thumbOf(img)) ? thumbOf(img) : img) : null };
  });

function listProducts({ collectionId, q, sort, page }) {
  const where = ['p.is_active = 1', 'c.is_active = 1'];
  const args = [];
  if (collectionId) { where.push('p.collection_id = ?'); args.push(collectionId); }
  if (q) {
    where.push("(p.ref LIKE ? OR p.title LIKE ? OR p.details LIKE ? OR c.title LIKE ?)");
    const like = `%${q.replace(/[%_]/g, '')}%`;
    args.push(like, like, like, like);
  }
  const order = SORTS[sort] || SORTS.default;
  const total = db.prepare(`SELECT COUNT(*) n FROM products p JOIN collections c ON c.id = p.collection_id WHERE ${where.join(' AND ')}`).get(...args).n;
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  const pg = Math.min(Math.max(1, page || 1), pages);
  const rows = db.prepare(`SELECT p.*, c.title AS collection_title, c.slug AS collection_slug FROM products p JOIN collections c ON c.id = p.collection_id
    WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, PER_PAGE, (pg - 1) * PER_PAGE);
  return { total, pages, page: pg, products: rows.map(hydrate) };
}

const terms = () => {
  const c = db.prepare("SELECT notes FROM collections WHERE slug = 'necklaces'").get() || db.prepare('SELECT notes FROM collections LIMIT 1').get();
  try { return JSON.parse(c?.notes || '[]'); } catch (_) { return []; }
};

router.get('/', (req, res) => {
  const q = clean(req.query.q, 60);
  if (q) return res.redirect(`/catalog/search?q=${encodeURIComponent(q)}`);
  const latest = db.prepare(`SELECT p.*, c.title AS collection_title, c.slug AS collection_slug FROM products p JOIN collections c ON c.id = p.collection_id
     WHERE p.is_active = 1 AND c.is_active = 1 AND p.image IS NOT NULL ORDER BY p.is_new DESC, p.created_at DESC, p.id DESC LIMIT 8`).all().map(hydrate);
  const total = db.prepare('SELECT COUNT(*) n FROM products WHERE is_active = 1').get().n;
  res.render('catalog/index', { title: 'Wholesale Catalog', collections: collections(), latest, total, terms: terms() });
});

router.get('/search', (req, res) => {
  const q = clean(req.query.q, 60);
  const data = q ? listProducts({ q, sort: req.query.sort, page: parseInt(req.query.page, 10) }) : { total: 0, pages: 1, page: 1, products: [] };
  res.render('catalog/list', { title: q ? `Search: ${q}` : 'Search', heading: q ? `Results for “${q}”` : 'Search the catalog', collection: null, q, sort: req.query.sort || 'default', ...data, collections: collections() });
});

router.get('/c/:slug', (req, res, next) => {
  const c = db.prepare('SELECT * FROM collections WHERE slug = ? AND is_active = 1').get(req.params.slug);
  if (!c) return next();
  c.notes = JSON.parse(c.notes || '[]');
  const data = listProducts({ collectionId: c.id, q: clean(req.query.q, 60), sort: req.query.sort, page: parseInt(req.query.page, 10) });
  res.render('catalog/list', { title: c.title, heading: c.title, collection: c, q: clean(req.query.q, 60), sort: req.query.sort || 'default', ...data, collections: collections() });
});

/* Item data for the enquiry list (JSON, still behind the gate) */
router.get('/items', (req, res) => {
  const refs = String(req.query.refs || '').split(',').map((r) => r.trim().toUpperCase()).filter((r) => /^[A-Z.]{1,6}\d{1,5}[A-Z]?$/.test(r)).slice(0, 200);
  if (!refs.length) return res.json({ items: [] });
  const rows = db.prepare(`SELECT p.*, c.title AS collection_title FROM products p JOIN collections c ON c.id = p.collection_id
     WHERE p.is_active = 1 AND c.is_active = 1 AND p.ref IN (${refs.map(() => '?').join(',')})`).all(...refs).map(hydrate);
  res.json({ items: rows.map((p) => ({ ref: p.ref, collection: p.collection_title, price_from: p.price_from, thumb: p.thumb, details: p.details, variants: p.variants })) });
});

router.get('/enquiry', (req, res) => res.render('catalog/enquiry', { title: 'Order Enquiry', terms: terms() }));

const enquiryLimiter = rateLimit({ windowMs: 60 * 60e3, limit: 15, standardHeaders: 'draft-7', legacyHeaders: false,
  handler: (req, res) => res.status(429).json({ ok: false, error: 'You’ve sent a lot of enquiries in the last hour. Please wait a little, or message us on WhatsApp.' }) });
router.post('/enquiry', enquiryLimiter, (req, res) => {
  if (!req.customer) return res.status(403).json({ ok: false, error: 'Admin preview cannot place enquiries.' });
  const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 200) : [];
  const lines = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') return res.status(422).json({ ok: false, error: 'Your enquiry list couldn’t be read. Please clear it and add the designs again.' });
    const ref = clean(it.ref, 20).toUpperCase();
    const qty = parseInt(it.qty, 10);
    const variant = clean(it.variant, 60);
    if (!Number.isInteger(qty) || qty < 5 || qty > 100000) return res.status(422).json({ ok: false, error: `Minimum order is 5 pairs per design (${ref}).` });
    const p = db.prepare('SELECT p.ref, p.price_from FROM products p JOIN collections c ON c.id = p.collection_id WHERE p.ref = ? AND p.is_active = 1 AND c.is_active = 1').get(ref);
    if (!p) return res.status(422).json({ ok: false, error: `Design ${ref} is no longer available.` });
    lines.push({ ref: p.ref, qty, variant: variant || null, price_from: p.price_from });
  }
  if (!lines.length) return res.status(422).json({ ok: false, error: 'Your enquiry list is empty.' });
  const id = enquiryId();
  const note = clean(req.body.note, 1500) || null;
  db.prepare('INSERT INTO enquiries (id, customer_id, items, note) VALUES (?,?,?,?)').run(id, req.customer.id, JSON.stringify(lines), note);
  audit(`customer:${req.customer.email}`, 'enquiry.created', id, `${lines.length} lines`);
  const enq = { id, note };
  notify('adminNewEnquiry', enq, req.customer, lines);
  notify('enquiryReceived', enq, req.customer, lines);
  res.json({ ok: true, id });
});

/* Product images: streamed only after the gate above. Never cached by shared caches. */
const MEDIA_RE = /^[a-z0-9-]{1,60}\/[A-Za-z0-9._-]{1,80}\.(jpg|jpeg|png|webp)$/;
router.get(/^\/media\/(.+)$/, (req, res) => {
  const rel = req.params[0];
  if (!MEDIA_RE.test(rel) || rel.includes('..')) return res.status(404).end();
  const abs = path.resolve(config.mediaDir, rel);
  if (!abs.startsWith(path.resolve(config.mediaDir) + path.sep)) return res.status(404).end();
  fs.stat(abs, (err, st) => {
    if (err || !st.isFile()) return res.status(404).end();
    // "no-cache" = the browser must re-ask the server (which re-checks access) before reusing a copy
    res.set('Cache-Control', 'private, no-cache');
    res.set('X-Robots-Tag', 'noindex, noimageindex');
    res.set('Cross-Origin-Resource-Policy', 'same-origin');
    res.sendFile(abs, { cacheControl: false, dotfiles: 'deny' });
  });
});

module.exports = router;
