'use strict';
// Creates a consistent snapshot of the database in data/backups/. Run daily (cron) and copy off-server.
const fs = require('fs');
const path = require('path');
const config = require('../src/config');
const { db } = require('../src/db');

const dir = path.join(config.dataDir, 'backups');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `site-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
db.backup(file).then(() => {
  console.log('Backup written to', file);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.db')).sort();
  files.slice(0, Math.max(0, files.length - 14)).forEach((f) => fs.unlinkSync(path.join(dir, f))); // keep last 14
}).catch((e) => { console.error(e); process.exit(1); });
