'use strict';
/**
 * Seeds designs extracted from an uploaded catalog into the database.
 *
 * - Each upload is a row in `catalogs`; every design it adds or changes is linked in `catalog_items`.
 * - Photos are resized exactly like photos uploaded by hand (full size + thumbnail, private folder).
 * - Uploads are processed one at a time in the background so the website stays responsive.
 * - Any failure is stored on the catalog with a plain-language message and can be retried.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const config = require('../config');
const { db, audit } = require('../db');
const { extractCatalog, ImportError, REF_FORMAT } = require('./catalog-extract');

const CATALOG_DIR = path.join(config.uploadDir, 'catalogs');
fs.mkdirSync(CATALOG_DIR, { recursive: true });
const TIMEOUT_MS = 10 * 60e3;
const now = () => new Date().toISOString();

/* ---------------- Collections ---------------- */
function slugify(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'collection';
}

/** Two to four capital letters from a collection title, used for new references ("Statement Rings" → SR). */
function refPrefix(title) {
  const words = String(title || '').toUpperCase().replace(/[^A-Z ]/g, ' ').split(/\s+/).filter((w) => w && !['AND', 'THE', 'OF', 'JEWELLERY', 'JEWELRY'].includes(w));
  let p = words.length >= 2 ? words.slice(0, 3).map((w) => w[0]).join('') : (words[0] || 'NEW').slice(0, 3);
  if (p.length < 2) p = (p + 'X').slice(0, 2);
  return p;
}

function findCollection(name) {
  if (!name) return null;
  const n = String(name).trim();
  return db.prepare('SELECT * FROM collections WHERE lower(title) = lower(?) OR slug = ?').get(n, slugify(n)) || null;
}

function createCollection(title, notes = []) {
  let slug = slugify(title); let i = 2;
  while (db.prepare('SELECT 1 FROM collections WHERE slug = ?').get(slug)) slug = `${slugify(title).slice(0, 46)}-${i++}`;
  const sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 s FROM collections').get().s;
  // public pages show a cover picture for each collection; product photos are private, so use a brand photo
  const r = db.prepare('INSERT INTO collections (slug, title, description, notes, cover_image, sort, is_active) VALUES (?,?,?,?,?,?,1)')
    .run(slug, String(title).slice(0, 80), null, JSON.stringify(notes), '/img/brand/craft-2.jpg', sort);
  return db.prepare('SELECT * FROM collections WHERE id = ?').get(r.lastInsertRowid);
}

/* ---------------- References ---------------- */
function nextFreeRef(prefix, taken) {
  const rows = db.prepare('SELECT ref FROM products WHERE ref LIKE ?').all(`${prefix}%`);
  let max = 100;
  for (const { ref } of [...rows, ...[...taken].map((ref) => ({ ref }))]) {
    const m = ref.match(new RegExp(`^${prefix.replace('.', '\\.')}(\\d+)$`));
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  let n = max + 1;
  while (taken.has(`${prefix}${n}`) || db.prepare('SELECT 1 FROM products WHERE ref = ?').get(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

/* ---------------- Photos ---------------- */
async function savePhoto(buffer, slug, ref) {
  const dir = path.join(config.mediaDir, slug);
  fs.mkdirSync(dir, { recursive: true });
  const base = `${ref}-${crypto.randomBytes(4).toString('hex')}`;
  const img = sharp(buffer, { failOn: 'none', limitInputPixels: 60e6 }).rotate();
  await img.clone().resize(1100, 1100, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 82, progressive: true }).toFile(path.join(dir, `${base}.jpg`));
  await img.clone().resize(560, 560, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 78, progressive: true }).toFile(path.join(dir, `${base}_t.jpg`));
  return `${slug}/${base}.jpg`;
}

/** Deletes a product photo (and its thumbnail) when no other design still uses it. */
function removePhotoIfUnused(image) {
  if (!image) return;
  if (db.prepare('SELECT 1 FROM products WHERE image = ?').get(image)) return;
  for (const f of [image, image.replace(/\.(jpg|png|webp)$/, '_t.$1')]) {
    const abs = path.resolve(config.mediaDir, f);
    if (abs.startsWith(path.resolve(config.mediaDir) + path.sep)) { try { fs.unlinkSync(abs); } catch (_) { /* already gone */ } }
  }
}

/**
 * Removes the designs this catalog created (designs it only updated are left alone), and the
 * collection it created if that collection is now empty. Returns the number of designs removed.
 */
function removeCreatedDesigns(catalog) {
  const created = db.prepare("SELECT p.id, p.image FROM catalog_items ci JOIN products p ON p.id = ci.product_id WHERE ci.catalog_id = ? AND ci.action = 'created'").all(catalog.id);
  db.transaction(() => {
    for (const p of created) db.prepare('DELETE FROM products WHERE id = ?').run(p.id);
    db.prepare('DELETE FROM catalog_items WHERE catalog_id = ?').run(catalog.id);
  })();
  for (const p of created) removePhotoIfUnused(p.image);
  removeEmptyCreatedCollections(catalog);
  return created.length;
}

function removeEmptyCreatedCollections(catalog) {
  const ids = JSON.parse(catalog.stats || '{}').created_collections || [];
  for (const id of ids) {
    const n = db.prepare('SELECT COUNT(*) n FROM products WHERE collection_id = ?').get(id).n;
    if (!n) {
      db.prepare('UPDATE catalogs SET collection_id = NULL WHERE collection_id = ?').run(id);
      db.prepare('DELETE FROM collections WHERE id = ?').run(id);
    }
  }
}

/* ---------------- The import itself ---------------- */
function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new ImportError('Reading this file took too long (over 10 minutes). Please split it into smaller catalogs and upload them one by one.', 'TIMEOUT')), ms); })]).finally(() => clearTimeout(t));
}

async function processCatalog(id) {
  let catalog = db.prepare('SELECT * FROM catalogs WHERE id = ?').get(id);
  if (!catalog) return;
  db.prepare("UPDATE catalogs SET status = 'processing', error = NULL, updated_at = ? WHERE id = ?").run(now(), id);
  const written = [];
  let createdCollections = [];
  try {
    const abs = path.join(CATALOG_DIR, catalog.stored_name);
    if (!fs.existsSync(abs)) throw new ImportError('The uploaded file is missing from the server. Please delete this catalog and upload the file again.', 'MISSING');

    const result = await withTimeout(extractCatalog(abs, catalog.file_type), TIMEOUT_MS);
    const warnings = [...result.warnings];
    if (!result.items.length) {
      throw new ImportError('No designs were found in this file. We look for reference numbers like “EX101” next to each design (or, in a table, a heading row such as Ref, Name, Price). Check the file and try again, or add designs by hand.', 'NO_ITEMS');
    }

    // re-extracting: start clean, so the designs match the file exactly
    catalog = db.prepare('SELECT * FROM catalogs WHERE id = ?').get(id);
    const previouslyCreated = removeCreatedDesigns(catalog);
    catalog = db.prepare('SELECT * FROM catalogs WHERE id = ?').get(id);
    const opts = JSON.parse(catalog.stats || '{}').options || {};
    let target = catalog.collection_id ? db.prepare('SELECT * FROM collections WHERE id = ?').get(catalog.collection_id) : null;
    createdCollections = [];
    // the chosen "new collection" is only created if at least one design actually goes into it
    const getTarget = () => {
      if (!target) {
        target = findCollection(opts.new_collection_title || catalog.title) || createCollection(opts.new_collection_title || catalog.title, result.terms);
        if (!createdCollections.includes(target.id)) createdCollections.push(target.id);
      }
      return target;
    };

    // 1. decide where each design goes and what its reference is (no database writes yet)
    const taken = new Set();
    const plans = [];
    const generated = []; const dupInFile = [];
    for (const it of result.items) {
      let coll;
      if (opts.use_file_collections && it.collection) {
        coll = findCollection(it.collection);
        if (!coll) { coll = createCollection(it.collection); createdCollections.push(coll.id); }
      } else coll = getTarget();
      const prefix = refPrefix(coll.title);
      let ref = it.ref;
      if (!ref && it.ref_number && REF_FORMAT.test(`${prefix}${it.ref_number}`)) ref = `${prefix}${it.ref_number}`;
      if (!ref) { ref = nextFreeRef(prefix, taken); generated.push(ref); }
      if (taken.has(ref)) { dupInFile.push(ref); continue; }
      taken.add(ref);
      plans.push({ it, ref, coll });
    }
    // the catalog's collection = where most of its designs went
    const tally = new Map(); for (const p of plans) tally.set(p.coll.id, (tally.get(p.coll.id) || 0) + 1);
    const mainColl = [...tally.entries()].sort((a, b) => b[1] - a[1])[0];
    if (mainColl) db.prepare('UPDATE catalogs SET collection_id = ?, created_collection = ? WHERE id = ?').run(mainColl[0], createdCollections.includes(mainColl[0]) ? 1 : 0, id);
    if (generated.length) warnings.push(`${generated.length} design${generated.length === 1 ? ' had' : 's had'} no usable reference number, so ${generated.length === 1 ? 'it was' : 'they were'} given: ${generated.slice(0, 8).join(', ')}${generated.length > 8 ? '…' : ''}. You can change these below.`);
    if (dupInFile.length) warnings.push(`${[...new Set(dupInFile)].join(', ')} appeared more than once in the file; only the first was used.`);
    const noPrice = plans.filter((p) => p.it.price_from === null && !p.it.variants.length).map((p) => p.ref);
    if (noPrice.length) warnings.push(`No price was found for ${noPrice.length} design${noPrice.length === 1 ? '' : 's'} (${noPrice.slice(0, 8).join(', ')}${noPrice.length > 8 ? '…' : ''}). ${noPrice.length === 1 ? 'It' : 'They'} will show “Price on request” until you add one.`);
    const otherCurrency = plans.filter((p) => p.it.currency_note).map((p) => p.ref);
    if (otherCurrency.length) warnings.push(`Prices for ${otherCurrency.slice(0, 8).join(', ')}${otherCurrency.length > 8 ? '…' : ''} are not in US dollars, so they were kept as text and need a USD “Price from” to show a price.`);

    // 2. photos (written to disk first; removed again if anything below fails)
    let photos = 0; const badPhotos = [];
    for (const p of plans) {
      if (!p.it.image || !p.it.image.buffer) continue;
      const existing = db.prepare('SELECT id FROM products WHERE ref = ?').get(p.ref);
      if (existing && catalog.on_duplicate === 'skip') continue;
      try { p.image = await savePhoto(p.it.image.buffer, p.coll.slug, p.ref); written.push(p.image); photos++; } catch (_) { badPhotos.push(p.ref); }
    }
    if (badPhotos.length) warnings.push(`The photo${badPhotos.length === 1 ? '' : 's'} for ${badPhotos.join(', ')} couldn’t be read; add ${badPhotos.length === 1 ? 'it' : 'them'} by hand.`);

    // 3. one database transaction: all designs go in, or none do
    const stats = { found: result.items.length, created: 0, updated: 0, skipped: 0, photos, no_photo: 0, pages: result.meta.pages || null, removed_before: previouslyCreated, created_collections: createdCollections, options: opts };
    const skippedRefs = [];
    db.transaction(() => {
      let sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 s FROM products').get().s;
      const link = db.prepare('INSERT OR REPLACE INTO catalog_items (catalog_id, product_id, action, page) VALUES (?,?,?,?)');
      for (const p of plans) {
        const it = p.it;
        const existing = db.prepare('SELECT * FROM products WHERE ref = ?').get(p.ref);
        if (existing && catalog.on_duplicate === 'skip') { stats.skipped++; skippedRefs.push(p.ref); continue; }
        if (!p.image) stats.no_photo++;
        if (existing) {
          db.prepare(`UPDATE products SET collection_id = ?, title = COALESCE(?, title), details = ?, variants = ?, price_from = ?, image = COALESCE(?, image),
                      is_active = ?, updated_at = ? WHERE id = ?`)
            .run(p.coll.id, it.title, JSON.stringify(it.details), JSON.stringify(it.variants), it.price_from, p.image || null, catalog.publish ? 1 : existing.is_active, now(), existing.id);
          link.run(id, existing.id, 'updated', it.page || null);
          stats.updated++;
          if (p.image && existing.image && existing.image !== p.image) p.replaced = existing.image;
        } else {
          const r = db.prepare('INSERT INTO products (ref, collection_id, title, details, variants, price_from, image, is_active, is_new, sort) VALUES (?,?,?,?,?,?,?,?,1,?)')
            .run(p.ref, p.coll.id, it.title ? it.title.slice(0, 120) : null, JSON.stringify(it.details), JSON.stringify(it.variants), it.price_from, p.image || null, catalog.publish ? 1 : 0, sort++);
          link.run(id, r.lastInsertRowid, 'created', it.page || null);
          stats.created++;
        }
      }
      // "Things to know" notes found in the file go onto a collection this upload created
      if (result.terms.length) for (const cid of createdCollections) db.prepare("UPDATE collections SET notes = ? WHERE id = ? AND (notes IS NULL OR notes = '[]')").run(JSON.stringify(result.terms), cid);
      if (skippedRefs.length) warnings.push(`${skippedRefs.length} design${skippedRefs.length === 1 ? '' : 's'} already in the catalog ${skippedRefs.length === 1 ? 'was' : 'were'} left unchanged, as chosen (${skippedRefs.slice(0, 8).join(', ')}${skippedRefs.length > 8 ? '…' : ''}).`);
      const status = stats.created + stats.updated === 0 ? 'partial' : (warnings.some((w) => /skipped|couldn’t|could not|missing|no price|not in US/i.test(w)) ? 'partial' : 'ready');
      db.prepare('UPDATE catalogs SET status = ?, error = NULL, warnings = ?, stats = ?, terms = ?, processed_at = ?, updated_at = ? WHERE id = ?')
        .run(status, JSON.stringify(warnings.slice(0, 60)), JSON.stringify(stats), JSON.stringify(result.terms), now(), now(), id);
    })();
    for (const p of plans) if (p.replaced) removePhotoIfUnused(p.replaced);
    audit(catalog.uploaded_by || 'system', 'catalog.imported', `catalog:${id}`, `${catalog.original_name}: ${stats.created} added, ${stats.updated} updated, ${stats.skipped} skipped, ${stats.photos} photos`);
  } catch (err) {
    for (const img of written) removePhotoIfUnused(img);
    for (const cid of createdCollections) {
      if (!db.prepare('SELECT 1 FROM products WHERE collection_id = ?').get(cid)) { db.prepare('UPDATE catalogs SET collection_id = NULL WHERE collection_id = ?').run(cid); db.prepare('DELETE FROM collections WHERE id = ?').run(cid); }
    }
    const message = err instanceof ImportError ? err.userMessage : 'Something unexpected went wrong while reading this file. Please check that it opens normally on your computer, then click “Extract again”. If it keeps failing, save it in another format (PDF, Word or Excel) and upload that.';
    if (!(err instanceof ImportError)) console.error('[catalog-import]', id, err);
    db.prepare("UPDATE catalogs SET status = 'failed', error = ?, processed_at = ?, updated_at = ? WHERE id = ?").run(message, now(), now(), id);
    audit(catalog.uploaded_by || 'system', 'catalog.import_failed', `catalog:${id}`, `${catalog.original_name}: ${message}`);
  }
}

/* ---------------- One-at-a-time background queue ---------------- */
let chain = Promise.resolve();
function enqueue(id) {
  db.prepare("UPDATE catalogs SET status = 'queued', error = NULL, updated_at = ? WHERE id = ?").run(now(), id);
  chain = chain.then(() => processCatalog(id)).catch((e) => console.error('[catalog-import] queue', e));
  return chain;
}

/** After a restart, pick up anything that was waiting or half-way through. */
function resumePending() {
  const rows = db.prepare("SELECT id FROM catalogs WHERE status IN ('queued','processing') ORDER BY id").all();
  for (const r of rows) enqueue(r.id);
}

/** Deletes a catalog. keepDesigns=false also removes the designs it created. */
function deleteCatalog(catalog, keepDesigns) {
  let removed = 0;
  if (!keepDesigns) removed = removeCreatedDesigns(catalog);
  db.prepare('DELETE FROM catalogs WHERE id = ?').run(catalog.id);
  try { fs.unlinkSync(path.join(CATALOG_DIR, catalog.stored_name)); } catch (_) { /* already gone */ }
  return removed;
}

module.exports = { CATALOG_DIR, enqueue, resumePending, processCatalog, deleteCatalog, removePhotoIfUnused, refPrefix, slugify, createCollection, findCollection };
