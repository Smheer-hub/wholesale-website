'use strict';
/**
 * Admin › Catalog uploads
 * Upload PDF / Word / Excel / CSV / text catalogs, see what was extracted, correct it, re-run or delete.
 * Mounted inside the admin router, so every route here already requires a signed-in admin.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const config = require('../config');
const { db, audit } = require('../db');
const { safeEqual } = require('../lib/security');
const { clean } = require('../lib/util');
const { detectType, ImportError, ACCEPT_EXTS, TYPE_LABEL: FILE_TYPE_LABEL, REF_FORMAT } = require('../lib/catalog-extract');
// 'seed' = the designs pre-loaded when the website was set up (listed here so they can be managed like an upload)
const TYPE_LABEL = { ...FILE_TYPE_LABEL, seed: 'Pre-loaded data' };
const { CATALOG_DIR, enqueue, deleteCatalog, removePhotoIfUnused } = require('../lib/catalog-import');

const router = express.Router();
const who = (req) => `admin:${req.admin.email}`;
const now = () => new Date().toISOString();
const ITEMS_PER_PAGE = 100;

const INCOMING = path.join(config.uploadDir, 'incoming');
fs.mkdirSync(INCOMING, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({ destination: INCOMING, filename: (req, file, cb) => cb(null, crypto.randomBytes(18).toString('hex')) }),
  limits: { fileSize: config.catalogMaxMb > 0 ? config.catalogMaxMb * 1024 * 1024 : Infinity, files: 1, fields: 20, fieldSize: 4000 },
}).single('catalog');

const rmTemp = (f) => { if (f) try { fs.unlinkSync(f.path); } catch (_) { /* gone */ } };
const csrfOk = (req) => { const sent = req.body && req.body._csrf; return sent && safeEqual(sent, req.cookies.si_csrf || ''); };
const collections = () => db.prepare('SELECT id, title, slug FROM collections ORDER BY sort, title').all();

function listCatalogs() {
  return db.prepare(`SELECT k.*, c.title AS collection_title, c.slug AS collection_slug,
      (SELECT COUNT(*) FROM catalog_items i WHERE i.catalog_id = k.id) AS item_count
    FROM catalogs k LEFT JOIN collections c ON c.id = k.collection_id ORDER BY k.created_at DESC, k.id DESC`).all()
    .map((k) => ({ ...k, stats: JSON.parse(k.stats || '{}'), warnings: JSON.parse(k.warnings || '[]') }));
}

function renderList(req, res, status = 200, extra = {}) {
  res.status(status).render('admin/catalogs', {
    title: 'Catalog uploads', catalogs: listCatalogs(), cols: collections(), accept: ACCEPT_EXTS.join(','), typeLabel: TYPE_LABEL,
    maxMb: config.catalogMaxMb, warnMb: config.catalogWarnMb, form: {}, uploadError: null, ...extra,
  });
}

router.get('/', (req, res) => renderList(req, res));

/* ---------------- Upload ---------------- */
router.post('/', (req, res) => upload(req, res, async (err) => {
  const form = req.body || {};
  const fail = (msg, code = 422) => { rmTemp(req.file); return renderList(req, res, code, { form, uploadError: msg }); };
  if (err) {
    if (err.code === 'LIMIT_FILE_SIZE') return fail(`The file is larger than ${config.catalogMaxMb} MB. Please compress the photos in it (most PDF and Word apps have a “reduce file size” option) or split it into smaller catalogs.`, 413);
    if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') return fail('Please upload one catalog file at a time.');
    return fail('The upload didn’t complete. Please check your connection and try again.', 400);
  }
  if (!csrfOk(req)) return fail('Your session expired. Please refresh the page and try again.', 403);
  if (!req.file) return fail('Please choose a catalog file to upload.');

  const originalName = clean(req.file.originalname, 180) || 'catalog';
  let type;
  try { type = await detectType(req.file.path, originalName); } catch (e) {
    return fail(e instanceof ImportError ? e.userMessage : 'This file couldn’t be checked. Please try again.');
  }

  // where should the designs go?
  const title = clean(form.title, 120) || originalName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\b[a-z]/g, (c) => c.toUpperCase()).slice(0, 120) || 'Catalog';
  let collectionId = null; let newCollectionTitle = null;
  if (form.collection_id === 'new' || !form.collection_id) {
    newCollectionTitle = clean(form.new_collection_title, 80) || title;
    if (db.prepare('SELECT 1 FROM collections WHERE lower(title) = lower(?)').get(newCollectionTitle)) {
      return fail(`A collection called “${newCollectionTitle}” already exists. Choose it from the list, or type a different name for the new collection.`);
    }
  } else {
    const c = db.prepare('SELECT id FROM collections WHERE id = ?').get(form.collection_id);
    if (!c) return fail('Please choose the collection these designs belong to.');
    collectionId = c.id;
  }
  const onDuplicate = form.on_duplicate === 'skip' ? 'skip' : 'update';
  const publish = form.publish === 'on' ? 1 : 0;
  const options = { new_collection_title: newCollectionTitle, use_file_collections: form.use_file_collections === 'on' };

  const ext = path.extname(originalName).toLowerCase();
  const stored = `${crypto.randomBytes(16).toString('hex')}${ext}`;
  try { fs.renameSync(req.file.path, path.join(CATALOG_DIR, stored)); } catch (e) { return fail('The file couldn’t be saved on the server. Please try again.', 500); }

  const r = db.prepare(`INSERT INTO catalogs (title, description, original_name, stored_name, file_type, size, collection_id, on_duplicate, publish, status, stats, uploaded_by)
    VALUES (?,?,?,?,?,?,?,?,?, 'queued', ?, ?)`)
    .run(title, clean(form.description, 1000) || null, originalName, stored, type, req.file.size, collectionId, onDuplicate, publish, JSON.stringify({ options }), who(req));
  audit(who(req), 'catalog.uploaded', `catalog:${r.lastInsertRowid}`, `${originalName} (${TYPE_LABEL[type]}, ${Math.round(req.file.size / 1024)} KB)`);
  enqueue(r.lastInsertRowid);
  res.flash('success', 'Catalog uploaded. We’re reading it now — this page updates by itself when it’s done.');
  res.redirect(`/admin/catalogs/${r.lastInsertRowid}`);
}));

/* ---------------- One catalog ---------------- */
function loadCatalog(req, res, next) {
  const k = db.prepare('SELECT k.*, c.title AS collection_title, c.slug AS collection_slug FROM catalogs k LEFT JOIN collections c ON c.id = k.collection_id WHERE k.id = ?').get(req.params.id);
  if (!k) return next('route');
  k.statsObj = JSON.parse(k.stats || '{}');
  k.warningsList = JSON.parse(k.warnings || '[]');
  k.termsList = JSON.parse(k.terms || '[]');
  req.catalog = k;
  next();
}

router.get('/:id(\\d+)', loadCatalog, (req, res) => {
  const k = req.catalog;
  // optional search / filters inside this catalog's designs
  const q = clean(req.query.q, 60).replace(/[%_]/g, '');
  const show = ['live', 'hidden', 'nophoto', 'noprice'].includes(req.query.show) ? req.query.show : '';
  const coll = parseInt(req.query.c, 10) || null;
  const where = ['ci.catalog_id = ?']; const args = [k.id];
  if (q) { where.push('(p.ref LIKE ? OR p.title LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  if (coll) { where.push('p.collection_id = ?'); args.push(coll); }
  if (show === 'live') where.push('p.is_active = 1');
  if (show === 'hidden') where.push('p.is_active = 0');
  if (show === 'nophoto') where.push('p.image IS NULL');
  if (show === 'noprice') where.push('p.price_from IS NULL');
  const allTotal = db.prepare('SELECT COUNT(*) n FROM catalog_items WHERE catalog_id = ?').get(k.id).n;
  const total = db.prepare(`SELECT COUNT(*) n FROM catalog_items ci JOIN products p ON p.id = ci.product_id WHERE ${where.join(' AND ')}`).get(...args).n;
  const pages = Math.max(1, Math.ceil(total / ITEMS_PER_PAGE));
  const page = Math.min(Math.max(1, parseInt(req.query.page, 10) || 1), pages);
  const items = db.prepare(`SELECT p.*, ci.action, ci.page AS src_page, c.title AS ctitle FROM catalog_items ci
      JOIN products p ON p.id = ci.product_id JOIN collections c ON c.id = p.collection_id
      WHERE ${where.join(' AND ')} ORDER BY c.sort, p.sort, p.id LIMIT ? OFFSET ?`).all(...args, ITEMS_PER_PAGE, (page - 1) * ITEMS_PER_PAGE);
  const itemColls = db.prepare('SELECT c.id, c.title, COUNT(*) n FROM catalog_items ci JOIN products p ON p.id = ci.product_id JOIN collections c ON c.id = p.collection_id WHERE ci.catalog_id = ? GROUP BY c.id ORDER BY c.sort').all(k.id);
  const counts = Object.fromEntries(db.prepare('SELECT ci.action, COUNT(*) n, SUM(p.is_active) live FROM catalog_items ci JOIN products p ON p.id = ci.product_id WHERE ci.catalog_id = ? GROUP BY ci.action').all(k.id).map((r) => [r.action, r]));
  const history = db.prepare('SELECT * FROM audit_log WHERE target = ? ORDER BY id DESC LIMIT 20').all(`catalog:${k.id}`);
  res.render('admin/catalog-detail', { title: k.title, k, items, total, allTotal, page, pages, counts, cols: collections(), itemColls, filter: { q, show, c: coll }, history, typeLabel: TYPE_LABEL, errors: null });
});

router.get('/:id(\\d+)/status', loadCatalog, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ status: req.catalog.status, error: req.catalog.error, stats: req.catalog.statsObj });
});

/* original file, for checking against the extracted data */
router.get('/:id(\\d+)/file', loadCatalog, (req, res, next) => {
  if (req.catalog.file_type === 'seed') return next();
  const abs = path.join(CATALOG_DIR, req.catalog.stored_name);
  if (!fs.existsSync(abs)) return next();
  res.set('Content-Security-Policy', "default-src 'none'; sandbox");
  res.set('X-Content-Type-Options', 'nosniff');
  res.download(abs, req.catalog.original_name.replace(/[^\w.\- ]/g, '_'));
});

/* edit the catalog’s own details */
router.post('/:id(\\d+)', loadCatalog, (req, res) => {
  const k = req.catalog;
  const title = clean(req.body.title, 120);
  if (!title) { res.flash('error', 'The catalog needs a name.'); return res.redirect(`/admin/catalogs/${k.id}`); }
  const description = clean(req.body.description, 1000) || null;
  let moved = 0;
  const newColl = req.body.collection_id && k.file_type !== 'seed' ? db.prepare('SELECT * FROM collections WHERE id = ?').get(req.body.collection_id) : null;
  db.transaction(() => {
    db.prepare('UPDATE catalogs SET title = ?, description = ?, updated_at = ? WHERE id = ?').run(title, description, now(), k.id);
    if (newColl && newColl.id !== k.collection_id) {
      moved = db.prepare("UPDATE products SET collection_id = ?, updated_at = ? WHERE id IN (SELECT product_id FROM catalog_items WHERE catalog_id = ? AND action = 'created')").run(newColl.id, now(), k.id).changes;
      db.prepare('UPDATE catalogs SET collection_id = ? WHERE id = ?').run(newColl.id, k.id);
    }
  })();
  audit(who(req), 'catalog.updated', `catalog:${k.id}`, moved ? `moved ${moved} designs to ${newColl.title}` : null);
  res.flash('success', moved ? `Saved. ${moved} design${moved === 1 ? '' : 's'} moved to ${newColl.title}.` : 'Catalog details saved.');
  res.redirect(`/admin/catalogs/${k.id}`);
});

/* edit the extracted designs in bulk */
router.post('/:id(\\d+)/items', loadCatalog, (req, res) => {
  const k = req.catalog;
  const qs = new URLSearchParams();
  if (req.body.page) qs.set('page', String(parseInt(req.body.page, 10) || 1));
  for (const f of ['q', 'show', 'c']) if (req.body[`f_${f}`]) qs.set(f, clean(req.body[`f_${f}`], 60));
  const back = `/admin/catalogs/${k.id}${qs.toString() ? `?${qs}` : ''}#designs`;
  const ids = String(req.body.ids || '').split(',').map((s) => parseInt(s, 10)).filter(Number.isInteger).slice(0, ITEMS_PER_PAGE);
  // only designs that really belong to this catalog
  const mine = new Set(db.prepare(`SELECT product_id FROM catalog_items WHERE catalog_id = ? AND product_id IN (${ids.map(() => '?').join(',') || 'NULL'})`).all(k.id, ...ids).map((r) => r.product_id));
  const op = req.body.op;
  const selected = ids.filter((id) => mine.has(id) && req.body[`sel_${id}`] === 'on');

  if (op === 'publish' || op === 'hide' || op === 'delete') {
    if (!selected.length) { res.flash('error', 'Tick at least one design first.'); return res.redirect(back); }
    if (op === 'delete') {
      const imgs = db.prepare(`SELECT image FROM products WHERE id IN (${selected.map(() => '?').join(',')})`).all(...selected);
      const refs = db.prepare(`SELECT ref FROM products WHERE id IN (${selected.map(() => '?').join(',')})`).all(...selected).map((r) => r.ref);
      db.prepare(`DELETE FROM products WHERE id IN (${selected.map(() => '?').join(',')})`).run(...selected);
      imgs.forEach((r) => removePhotoIfUnused(r.image));
      audit(who(req), 'catalog.designs_deleted', `catalog:${k.id}`, refs.join(', '));
      res.flash('success', `${selected.length} design${selected.length === 1 ? '' : 's'} deleted.`);
    } else {
      db.prepare(`UPDATE products SET is_active = ?, updated_at = ? WHERE id IN (${selected.map(() => '?').join(',')})`).run(op === 'publish' ? 1 : 0, now(), ...selected);
      audit(who(req), op === 'publish' ? 'catalog.designs_published' : 'catalog.designs_hidden', `catalog:${k.id}`, `${selected.length} designs`);
      res.flash('success', `${selected.length} design${selected.length === 1 ? ' is' : 's are'} now ${op === 'publish' ? 'live' : 'hidden'}.`);
    }
    return res.redirect(back);
  }

  // op === 'save': validate every row first; save nothing if anything is wrong
  const problems = []; const updates = []; const newRefs = new Map();
  for (const id of ids) {
    if (!mine.has(id)) continue;
    const p = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!p) continue;
    const ref = clean(req.body[`ref_${id}`], 20).toUpperCase().replace(/\s+/g, '');
    const title = clean(req.body[`title_${id}`], 120) || null;
    const priceRaw = clean(req.body[`price_${id}`], 20).replace(/^\$/, '');
    const live = req.body[`live_${id}`] === 'on' ? 1 : 0;
    let price = null;
    if (priceRaw !== '') {
      price = Number(priceRaw);
      if (!Number.isFinite(price) || price < 0 || price > 100000) { problems.push(`${p.ref}: “${priceRaw}” isn’t a valid price`); continue; }
      price = Math.round(price * 100) / 100;
    }
    if (!REF_FORMAT.test(ref)) { problems.push(`${p.ref}: reference must be letters then numbers, like EX101`); continue; }
    if (newRefs.has(ref)) { problems.push(`${ref} is used twice on this page`); continue; }
    newRefs.set(ref, id);
    if (ref !== p.ref && db.prepare('SELECT 1 FROM products WHERE ref = ? AND id != ?').get(ref, id)) { problems.push(`${ref} is already used by another design`); continue; }
    if (ref !== p.ref || title !== p.title || price !== p.price_from || live !== p.is_active) updates.push({ id, ref, title, price, live, old: p.ref });
  }
  if (problems.length) {
    res.flash('error', `Nothing was saved. Please fix: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? ` (and ${problems.length - 5} more)` : ''}.`);
    return res.redirect(back);
  }
  db.transaction(() => {
    // two passes so swapping two references (A↔B) doesn’t trip the unique rule
    for (const u of updates) if (u.ref !== u.old) db.prepare('UPDATE products SET ref = ? WHERE id = ?').run(`__tmp_${u.id}`, u.id);
    for (const u of updates) db.prepare('UPDATE products SET ref = ?, title = ?, price_from = ?, is_active = ?, updated_at = ? WHERE id = ?').run(u.ref, u.title, u.price, u.live, now(), u.id);
  })();
  if (updates.length) audit(who(req), 'catalog.designs_edited', `catalog:${k.id}`, updates.map((u) => u.ref).join(', ').slice(0, 1500));
  res.flash('success', updates.length ? `${updates.length} design${updates.length === 1 ? '' : 's'} saved.` : 'No changes to save.');
  res.redirect(back);
});

/* run the extraction again on the stored file */
router.post('/:id(\\d+)/retry', loadCatalog, (req, res) => {
  const k = req.catalog;
  if (k.file_type === 'seed') { res.flash('info', 'Pre-loaded data has no file to read again. Edit the designs below instead.'); return res.redirect(`/admin/catalogs/${k.id}`); }
  if (k.status === 'queued' || k.status === 'processing') { res.flash('info', 'This catalog is already being read.'); return res.redirect(`/admin/catalogs/${k.id}`); }
  enqueue(k.id);
  audit(who(req), 'catalog.reextract', `catalog:${k.id}`);
  res.flash('success', 'Reading the file again. This page updates by itself when it’s done.');
  res.redirect(`/admin/catalogs/${k.id}`);
});

/* use the "Things to know" notes found in the file for the collection */
router.post('/:id(\\d+)/apply-terms', loadCatalog, (req, res) => {
  const k = req.catalog;
  if (!k.collection_id || !k.termsList.length) { res.flash('error', 'There are no notes to apply.'); return res.redirect(`/admin/catalogs/${k.id}`); }
  db.prepare('UPDATE collections SET notes = ? WHERE id = ?').run(JSON.stringify(k.termsList), k.collection_id);
  audit(who(req), 'collection.updated', k.collection_slug, `notes from catalog ${k.id}`);
  res.flash('success', `“Things to know” notes for ${k.collection_title} were replaced with the ones from this file.`);
  res.redirect(`/admin/catalogs/${k.id}`);
});

router.post('/:id(\\d+)/delete', loadCatalog, (req, res) => {
  const k = req.catalog;
  if (k.status === 'processing') { res.flash('error', 'This catalog is being read right now. Please wait until it finishes, then delete it.'); return res.redirect(`/admin/catalogs/${k.id}`); }
  const keep = req.body.keep_designs === 'keep';
  const removed = deleteCatalog(k, keep);
  audit(who(req), 'catalog.deleted', `catalog:${k.id}`, `${k.original_name}${keep ? ' (designs kept)' : `, ${removed} designs removed`}`);
  res.flash('success', keep ? `“${k.title}” deleted. Its designs were kept in the catalog.` : `“${k.title}” deleted, together with the ${removed} design${removed === 1 ? '' : 's'} it added.`);
  res.redirect('/admin/catalogs');
});

module.exports = router;
