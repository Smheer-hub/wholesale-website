'use strict';
// Usage: npm run create-admin -- you@example.com "Your Name"
// You will be asked for a password (min 10 characters).
const readline = require('readline');
const bcrypt = require('bcryptjs');
const { db } = require('../src/db');

const [email, ...nameParts] = process.argv.slice(2);
if (!email) { console.log('Usage: npm run create-admin -- you@example.com "Your Name"'); process.exit(1); }
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.question('Password (min 10 characters): ', (pw) => {
  rl.close();
  if (pw.length < 10) { console.error('Password too short.'); process.exit(1); }
  const hash = bcrypt.hashSync(pw, 12);
  const e = email.toLowerCase();
  if (db.prepare('SELECT 1 FROM admins WHERE email = ?').get(e)) {
    db.prepare('UPDATE admins SET password_hash = ?, is_active = 1 WHERE email = ?').run(hash, e);
    console.log(`Updated password for ${e}`);
  } else {
    db.prepare('INSERT INTO admins (email, name, password_hash) VALUES (?,?,?)').run(e, nameParts.join(' ') || 'Administrator', hash);
    console.log(`Created admin ${e}`);
  }
});
