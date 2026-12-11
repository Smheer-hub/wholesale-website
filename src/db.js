'use strict';
const fs = require('fs');
const Database = require('better-sqlite3');
const config = require('./config');

fs.mkdirSync(config.dataDir, { recursive: true });
const db = new Database(config.dbFile);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  business_name TEXT NOT NULL,
  business_type TEXT NOT NULL,
  business_category TEXT NOT NULL,
  address TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  country TEXT NOT NULL,
  postal_code TEXT,
  website TEXT,
  instagram TEXT,
  other_social TEXT,
  years_in_operation TEXT NOT NULL,
  current_sourcing TEXT,
  expected_volume TEXT NOT NULL,
  purchase_frequency TEXT NOT NULL,
  gst_tax_id TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','under_review','approved','rejected')),
  rejection_reason TEXT,
  rejection_shared INTEGER NOT NULL DEFAULT 0,
  admin_notes TEXT,
  seen_by_admin INTEGER NOT NULL DEFAULT 0,
  reviewed_by TEXT,
  reviewed_at TEXT,
  ip TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_app_email ON applications(email);
CREATE INDEX IF NOT EXISTS idx_app_status ON applications(status, created_at);

CREATE TABLE IF NOT EXISTS application_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_doc_app ON application_documents(application_id);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  application_id TEXT REFERENCES applications(id),
  full_name TEXT NOT NULL,
  phone TEXT,
  business_name TEXT NOT NULL,
  business_type TEXT,
  city TEXT,
  country TEXT,
  access_status TEXT NOT NULL DEFAULT 'active' CHECK (access_status IN ('active','revoked','disabled')),
  status_reason TEXT,
  approved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_login_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS otp_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_otp_email ON otp_codes(email, created_at);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('customer','admin')),
  subject_id INTEGER NOT NULL,
  csrf TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sess_subject ON sessions(kind, subject_id);

CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS collections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT,
  notes TEXT,
  cover_image TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,
  collection_id INTEGER NOT NULL REFERENCES collections(id),
  title TEXT,
  details TEXT NOT NULL DEFAULT '[]',
  variants TEXT NOT NULL DEFAULT '[]',
  price_from REAL,
  image TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_new INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_prod_coll ON products(collection_id, is_active, sort);

CREATE TABLE IF NOT EXISTS enquiries (
  id TEXT PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  items TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','closed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS contact_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  subject TEXT,
  message TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  ip TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS email_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);

/* ---------- Additive migrations (safe to run on every start; never drop data) ---------- */
function hasColumn(table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
}
function addColumn(table, col, ddl) {
  if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
}

// Customer password login (in addition to one-time email codes)
addColumn('customers', 'password_hash', 'TEXT');
addColumn('customers', 'password_set_at', 'TEXT');
addColumn('customers', 'failed_logins', 'INTEGER NOT NULL DEFAULT 0');
addColumn('customers', 'locked_until', 'INTEGER');
// One-time codes now serve two purposes: signing in and setting/resetting a password
addColumn('otp_codes', 'purpose', "TEXT NOT NULL DEFAULT 'login'");
// Sessions remember whether "keep me signed in" was ticked (for the devices list)
addColumn('sessions', 'remember', 'INTEGER NOT NULL DEFAULT 1');

// Uploaded catalog documents (PDF, Word, Excel, CSV, text) and the designs extracted from them
db.exec(`
CREATE TABLE IF NOT EXISTS catalogs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  file_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  collection_id INTEGER REFERENCES collections(id) ON DELETE SET NULL,
  created_collection INTEGER NOT NULL DEFAULT 0,
  on_duplicate TEXT NOT NULL DEFAULT 'update' CHECK (on_duplicate IN ('update','skip')),
  publish INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','ready','partial','failed')),
  error TEXT,
  warnings TEXT NOT NULL DEFAULT '[]',
  stats TEXT NOT NULL DEFAULT '{}',
  terms TEXT NOT NULL DEFAULT '[]',
  uploaded_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  processed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_catalog_created ON catalogs(created_at);

CREATE TABLE IF NOT EXISTS catalog_items (
  catalog_id INTEGER NOT NULL REFERENCES catalogs(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('created','updated')),
  page INTEGER,
  PRIMARY KEY (catalog_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_catalog_items_product ON catalog_items(product_id);
`);

/* Small key/value store for one-time housekeeping flags */
db.exec(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`);
const getSetting = (k) => { const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(k); return r ? r.value : null; };
const setSetting = (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));

/*
 * Simplified sign-up (v2): several application fields are no longer asked for, so they must be allowed to be empty.
 * SQLite can't drop NOT NULL in place, so the table is rebuilt once, keeping every row and every document link.
 */
function relaxApplicationColumns() {
  const info = db.prepare('PRAGMA table_info(applications)').all();
  const strict = ['business_category', 'address', 'state', 'years_in_operation', 'expected_volume', 'purchase_frequency'];
  const needsRebuild = info.some((c) => strict.includes(c.name) && c.notnull);
  if (needsRebuild) {
    const cols = info.map((c) => c.name);
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(`CREATE TABLE applications_v2 (
          id TEXT PRIMARY KEY,
          full_name TEXT NOT NULL,
          email TEXT NOT NULL,
          phone TEXT NOT NULL,
          business_name TEXT NOT NULL,
          business_type TEXT NOT NULL,
          business_category TEXT,
          address TEXT,
          city TEXT NOT NULL,
          state TEXT,
          country TEXT NOT NULL,
          postal_code TEXT,
          website TEXT,
          instagram TEXT,
          other_social TEXT,
          years_in_operation TEXT,
          current_sourcing TEXT,
          expected_volume TEXT,
          purchase_frequency TEXT,
          gst_tax_id TEXT,
          notes TEXT,
          interests TEXT,
          preferred_contact TEXT,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','under_review','approved','rejected')),
          rejection_reason TEXT,
          rejection_shared INTEGER NOT NULL DEFAULT 0,
          admin_notes TEXT,
          seen_by_admin INTEGER NOT NULL DEFAULT 0,
          reviewed_by TEXT,
          reviewed_at TEXT,
          ip TEXT,
          user_agent TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        )`);
        db.exec(`INSERT INTO applications_v2 (${cols.join(',')}) SELECT ${cols.join(',')} FROM applications`);
        db.exec('DROP TABLE applications');
        db.exec('ALTER TABLE applications_v2 RENAME TO applications');
        db.exec('CREATE INDEX IF NOT EXISTS idx_app_email ON applications(email)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_app_status ON applications(status, created_at)');
        const bad = db.prepare('PRAGMA foreign_key_check').all();
        if (bad.length) throw new Error(`foreign key check failed after migrating applications (${bad.length} rows)`);
      })();
      console.log('[db] applications table updated for the simplified sign-up form');
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
  addColumn('applications', 'interests', 'TEXT');
  addColumn('applications', 'preferred_contact', 'TEXT');
}
relaxApplicationColumns();

function audit(actor, action, target, detail) {
  db.prepare('INSERT INTO audit_log (actor, action, target, detail) VALUES (?,?,?,?)')
    .run(actor, action, target || null, detail ? String(detail).slice(0, 2000) : null);
}

module.exports = { db, audit, getSetting, setSetting };
