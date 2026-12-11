'use strict';
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const config = require('./config');
const { db, audit, getSetting, setSetting } = require('./db');

const DESCRIPTIONS = {
  'necklaces': 'Chokers, collars and pendant chains.',
  'exclusive': 'Our best and most detailed pieces.',
  'spirals': 'Spiral earrings, small to large.',
  'locked-hoops': 'Hoops with a lock, many with stones.',
  'classic-hoops': 'Plain and hammered hoops, 1 to 7 cm.',
  'ear-cuffs': 'Cuffs and climbers, no piercing needed.',
  'thread-stuff': 'Gemstone bead bracelets.',
  'tiaras': 'Forehead pieces and head chains.',
  'cut-stone-rings': 'Adjustable rings with cut stones.',
  'gpc-jewellery': 'Brass rings, plain and stone-set.',
  'beaded-jewellery': 'Beaded necklaces in brass and stone.',
};
// earlier default texts; replaced once by the plainer ones above (descriptions an admin has edited are left alone)
const OLD_DESCRIPTIONS = [
  'Statement chokers, collars and pendant chains, hand-forged in brass.', 'Our signature pieces: limited runs with intricate detail.',
  'Our signature pieces — limited, intricate and boutique-ready.', 'Hypnotic spiral earrings, from delicate coils to bold tribal statements.',
  'Secure-lock hoops with filigree, mandala and gemstone detailing.', 'Everyday hammered and plain hoops, sized from 1 to 7 cm.',
  'Cuffs and climbers that need no piercing, in leaf, wing and chandelier shapes.', 'No-piercing cuffs and climbers — leaves, wings and chandeliers.',
  'Natural gemstone bead bracelets in fluorite, lapis, citrine and more.', 'Bohemian forehead pieces and circlets for festival and bridal.',
  'Adjustable rings set with faceted moonstone, peridot, topaz and garnet.', 'Sculpted brass rings, woven, textured or set with stones.',
  'Sculpted brass rings — woven, textured and stone-set.', 'Layering necklaces and beaded strands in brass and stone.',
];
function refreshDescriptions() {
  if (getSetting('descriptions_v2')) return;
  const upd = db.prepare('UPDATE collections SET description = ? WHERE slug = ? AND description = ?');
  db.transaction(() => { for (const [slug, text] of Object.entries(DESCRIPTIONS)) for (const old of OLD_DESCRIPTIONS) upd.run(text, slug, old); })();
  setSetting('descriptions_v2', new Date().toISOString());
}
const ORDER = ['necklaces', 'exclusive', 'spirals', 'locked-hoops', 'classic-hoops', 'ear-cuffs', 'cut-stone-rings', 'gpc-jewellery', 'tiaras', 'thread-stuff', 'beaded-jewellery'];

function cleanNotes(raw) {
  if (!raw) return [];
  return raw
    .replace(/Things To Know\.?/gi, '')
    .replace(/Be a part of our family.*$/i, '')
    .replace(/₹/g, 'rs')
    .split('•')
    .map((s) => s.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').replace(/\s+([.,])/g, '$1').replace(/\s-(?=[A-Z])/g, ', ').replace(/are, /, 'are: ').trim())
    .filter((s) => s.length > 6 && !/instagram|facebook|www\./i.test(s));
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name); const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (!fs.existsSync(d)) fs.copyFileSync(s, d);
  }
}

function seedCatalog() {
  const have = db.prepare('SELECT COUNT(*) n FROM collections').get().n;
  if (have > 0) return;
  const file = path.join(config.seedDir, 'catalog.json');
  if (!fs.existsSync(file)) return; // no pre-loaded catalog: designs are added through Admin › Catalog uploads
  console.log('[seed] importing catalog…');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  copyDir(path.join(config.seedDir, 'catalog-media'), config.mediaDir);

  const insC = db.prepare('INSERT INTO collections (slug, title, description, notes, cover_image, sort) VALUES (?,?,?,?,?,?)');
  const insP = db.prepare(`INSERT OR IGNORE INTO products (ref, collection_id, details, variants, price_from, image, sort, is_new)
                           VALUES (?,?,?,?,?,?,?,?)`);
  const tx = db.transaction(() => {
    const ids = {};
    for (const c of data.collections) {
      const sort = ORDER.indexOf(c.slug);
      const r = insC.run(c.slug, c.title, DESCRIPTIONS[c.slug] || null, JSON.stringify(cleanNotes(c.notes)), `/img/collections/${c.slug}.jpg`, sort < 0 ? 99 : sort);
      ids[c.slug] = r.lastInsertRowid;
    }
    let i = 0;
    for (const p of data.products) {
      const details = (p.details || []).map((d) => d.replace(/^R?ICE/i, 'PRICE').replace(/BRaSS/g, 'BRASS'));
      // only link a photo that is really there, otherwise buyers see a broken picture instead of “Photo on request”
      const image = p.image && fs.existsSync(path.join(config.mediaDir, p.image)) ? p.image : null;
      if (p.image && !image) missing++;
      insP.run(p.ref, ids[p.collection], JSON.stringify(details), JSON.stringify(p.variants || []), p.price_from, image, i++, 0);
    }
  });
  let missing = 0;
  tx();
  console.log(`[seed] imported ${data.collections.length} collections, ${data.products.length} products`);
  if (missing) console.warn(`[seed] ${missing} product photos were not found in data/seed/catalog-media — those designs show “Photo on request” until a photo is uploaded in Admin › Catalog.`);
}

function seedAdmin() {
  const n = db.prepare('SELECT COUNT(*) n FROM admins').get().n;
  if (n > 0) return;
  const { email, password, name } = config.initialAdmin;
  if (!email || !password) {
    console.warn('[seed] No admin account yet. Set ADMIN_EMAIL and ADMIN_PASSWORD in .env, or run: npm run create-admin');
    return;
  }
  if (password.length < 10) { console.error('[seed] ADMIN_PASSWORD must be at least 10 characters.'); return; }
  db.prepare('INSERT INTO admins (email, name, password_hash) VALUES (?,?,?)').run(email.toLowerCase(), name, bcrypt.hashSync(password, 12));
  console.log(`[seed] created admin ${email}`);
}

/**
 * Makes the pre-loaded (seeded) designs show up in Admin › Catalog uploads like any uploaded file,
 * so they can be reviewed, edited, hidden or deleted from one place. Runs once; safe on every start.
 * Any design that isn't linked to an upload yet (seeded, or added before uploads existed) is linked to it.
 */
function registerSeedCatalog() {
  if (getSetting('seed_catalog_registered')) return;
  const loose = db.prepare('SELECT p.id, p.image, p.collection_id FROM products p WHERE NOT EXISTS (SELECT 1 FROM catalog_items ci WHERE ci.product_id = p.id) ORDER BY p.sort, p.id').all();
  if (!loose.length) { setSetting('seed_catalog_registered', 'none'); return; }
  const file = path.join(config.seedDir, 'catalog.json');
  let size = 0; try { size = fs.statSync(file).size; } catch (_) { /* no seed file */ }
  const collIds = [...new Set(loose.map((p) => p.collection_id))];
  const tally = new Map(); loose.forEach((p) => tally.set(p.collection_id, (tally.get(p.collection_id) || 0) + 1));
  const stats = {
    found: loose.length, created: loose.length, updated: 0, skipped: 0,
    photos: loose.filter((p) => p.image).length, no_photo: loose.filter((p) => !p.image).length,
    collections: collIds.length, seeded: true, created_collections: collIds, options: {},
  };
  db.transaction(() => {
    const r = db.prepare(`INSERT INTO catalogs (title, description, original_name, stored_name, file_type, size, collection_id, on_duplicate, publish, status, warnings, stats, uploaded_by, processed_at)
      VALUES (?,?,?,?,?,?,NULL,'update',1,'ready','[]',?,?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`)
      .run('Pre-loaded catalog', `The ${loose.length} designs that were loaded when the website was set up, across ${collIds.length} collections. Edit, hide or delete them here like any uploaded catalog.`,
        'catalog.json (pre-loaded)', '__seed__', 'seed', size, JSON.stringify(stats), 'system');
    const link = db.prepare("INSERT OR IGNORE INTO catalog_items (catalog_id, product_id, action) VALUES (?, ?, 'created')");
    for (const p of loose) link.run(r.lastInsertRowid, p.id);
    audit('system', 'catalog.seed_registered', `catalog:${r.lastInsertRowid}`, `${loose.length} pre-loaded designs linked`);
  })();
  setSetting('seed_catalog_registered', new Date().toISOString());
  console.log(`[seed] ${loose.length} pre-loaded designs are now listed under Admin › Catalog uploads`);
}

module.exports = { seedCatalog, seedAdmin, registerSeedCatalog, refreshDescriptions };
