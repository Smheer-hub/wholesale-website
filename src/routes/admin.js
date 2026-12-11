'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const sharp = require('sharp');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { db, audit } = require('../db');
const { notify } = require('../lib/mailer');
const { createSession, destroySession, destroyAllSessionsFor, privatePage, requireAdmin, verifyCsrfAfterUpload } = require('../lib/security');
const { makeUploader, removeTemp, flatten, sniff, persistFiles } = require('../lib/uploads');
const { clean, DOC_TYPES, normEmail, EMAIL_RE, validateAdminApplication } = require('../lib/util');

const router = express.Router();
router.use(privatePage);

const now = () => new Date().toISOString();
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser', 12);
const who = (req) => `admin:${req.admin.email}`;

/* ---------------- Admin auth (email + password, bcrypt, throttled) ---------------- */
const loginLimiter = rateLimit({ windowMs: 15 * 60e3, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false,
  handler: (req, res) => res.status(429).render('admin/login', { title: 'Admin sign in', error: 'Too many attempts. Try again in 15 minutes.', email: req.body.email || '', next: '/admin' }) });

const safeNext = (n) => (typeof n === 'string' && /^\/admin(\/|$|\?)/.test(n) ? n : '/admin');

router.get('/login', (req, res) => {
  if (req.admin) return res.redirect('/admin');
  res.render('admin/login', { title: 'Admin sign in', error: null, email: '', next: safeNext(req.query.next) });
});
router.post('/login', loginLimiter, (req, res) => {
  const email = normEmail(req.body.email);
  const a = db.prepare('SELECT * FROM admins WHERE email = ? AND is_active = 1').get(email);
  // always run bcrypt so response timing doesn't reveal whether the email exists
  const ok = bcrypt.compareSync(String(req.body.password || '').slice(0, 200), a ? a.password_hash : DUMMY_HASH);
  if (!a || !ok) {
    audit(`visitor:${req.ip}`, 'admin.login_failed', email);
    return res.status(401).render('admin/login', { title: 'Admin sign in', error: 'Incorrect email or password.', email, next: safeNext(req.body.next) });
  }
  destroySession(req, res, 'admin');
  createSession(res, req, 'admin', a.id);
  db.prepare('UPDATE admins SET last_login_at = ? WHERE id = ?').run(now(), a.id);
  audit(`admin:${a.email}`, 'admin.login', String(a.id));
  res.redirect(safeNext(req.body.next));
});
router.post('/logout', (req, res) => {
  destroySession(req, res, 'admin');
  res.redirect('/admin/login');
});

router.use(requireAdmin);

// badge counts shown in the admin navigation on every page
router.use((req, res, next) => {
  res.locals.badges = {
    newApps: db.prepare("SELECT COUNT(*) n FROM applications WHERE status IN ('pending') ").get().n,
    unseen: db.prepare('SELECT COUNT(*) n FROM applications WHERE seen_by_admin = 0').get().n,
    newEnq: db.prepare("SELECT COUNT(*) n FROM enquiries WHERE status = 'new'").get().n,
    unread: db.prepare('SELECT COUNT(*) n FROM contact_messages WHERE is_read = 0').get().n,
    importing: db.prepare("SELECT COUNT(*) n FROM catalogs WHERE status IN ('queued','processing')").get().n,
  };
  res.locals.section = req.path.split('/')[1] || 'dashboard';
  next();
});

/* ---------------- Catalog uploads (PDF / Word / Excel import) ---------------- */
router.use('/catalogs', require('./admin-catalogs'));

/* ---------------- Dashboard ---------------- */
router.get('/', (req, res) => {
  const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) n FROM applications GROUP BY status').all().map((r) => [r.status, r.n]));
  const cust = Object.fromEntries(db.prepare('SELECT access_status, COUNT(*) n FROM customers GROUP BY access_status').all().map((r) => [r.access_status, r.n]));
  const recent = db.prepare('SELECT * FROM applications ORDER BY created_at DESC LIMIT 6').all();
  const enquiries = db.prepare('SELECT e.*, c.business_name FROM enquiries e JOIN customers c ON c.id = e.customer_id ORDER BY e.created_at DESC LIMIT 5').all();
  const log = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 12').all();
  const products = db.prepare('SELECT COUNT(*) n FROM products WHERE is_active = 1').get().n;
  const week = db.prepare("SELECT COUNT(*) n FROM applications WHERE created_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')").get().n;
  // everything stored in the system, with a link to where it can be managed
  const n = (sql) => db.prepare(sql).get().n;
  const overview = [
    { label: 'Applications', n: n('SELECT COUNT(*) n FROM applications'), extra: `${n("SELECT COUNT(*) n FROM applications WHERE status IN ('pending','under_review')")} to review`, href: '/admin/applications' },
    { label: 'Uploaded documents', n: n('SELECT COUNT(*) n FROM application_documents'), extra: 'Proof files from applicants', href: '/admin/applications?docs=1' },
    { label: 'Customers', n: n('SELECT COUNT(*) n FROM customers'), extra: `${cust.active || 0} with catalog access`, href: '/admin/customers' },
    { label: 'Collections', n: n('SELECT COUNT(*) n FROM collections'), extra: `${n('SELECT COUNT(*) n FROM collections WHERE is_active = 1')} visible`, href: '/admin/catalog#collections' },
    { label: 'Designs', n: n('SELECT COUNT(*) n FROM products'), extra: `${products} live · ${n('SELECT COUNT(*) n FROM products WHERE is_active = 0')} hidden`, href: '/admin/catalog' },
    { label: 'Catalog files', n: n('SELECT COUNT(*) n FROM catalogs'), extra: 'Uploaded & pre-loaded', href: '/admin/catalogs' },
    { label: 'Order enquiries', n: n('SELECT COUNT(*) n FROM enquiries'), extra: `${n("SELECT COUNT(*) n FROM enquiries WHERE status = 'new'")} new`, href: '/admin/enquiries' },
    { label: 'Messages', n: n('SELECT COUNT(*) n FROM contact_messages'), extra: `${n('SELECT COUNT(*) n FROM contact_messages WHERE is_read = 0')} unread`, href: '/admin/messages' },
  ];
  res.render('admin/dashboard', { title: 'Dashboard', counts, cust, recent, enquiries, log, products, week, overview });
});

/* ---------------- Applications ---------------- */
function appFilters(q) {
  const where = []; const args = [];
  if (q.status && ['pending', 'under_review', 'approved', 'rejected'].includes(q.status)) { where.push('status = ?'); args.push(q.status); }
  if (q.type && config.businessTypes.includes(q.type)) { where.push('business_type = ?'); args.push(q.type); }
  // the admin picks dates in India time (as shown everywhere in the admin); stored times are UTC
  if (/^\d{4}-\d{2}-\d{2}$/.test(q.from || '')) { where.push("created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-330 minutes')"); args.push(q.from); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(q.to || '')) { where.push("created_at < strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+1 day', '-330 minutes')"); args.push(q.to); }
  if (q.docs) where.push('EXISTS (SELECT 1 FROM application_documents d WHERE d.application_id = applications.id)');
  if (q.q) {
    const like = `%${clean(q.q, 80).replace(/[%_]/g, '')}%`;
    where.push('(id LIKE ? OR full_name LIKE ? OR business_name LIKE ? OR email LIKE ? OR phone LIKE ? OR city LIKE ? OR instagram LIKE ?)');
    args.push(like, like, like, like, like, like, like);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

router.get('/applications', (req, res) => {
  const f = appFilters(req.query);
  const per = 25;
  const total = db.prepare(`SELECT COUNT(*) n FROM applications ${f.sql}`).get(...f.args).n;
  const pages = Math.max(1, Math.ceil(total / per));
  const page = Math.min(Math.max(1, parseInt(req.query.page, 10) || 1), pages);
  const rows = db.prepare(`SELECT applications.*, (SELECT COUNT(*) FROM application_documents d WHERE d.application_id = applications.id) AS doc_count FROM applications ${f.sql} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...f.args, per, (page - 1) * per);
  res.render('admin/applications', { title: 'Applications', rows, total, page, pages, query: req.query });
});

router.get('/applications/export.csv', (req, res) => {
  const f = appFilters(req.query);
  const rows = db.prepare(`SELECT * FROM applications ${f.sql} ORDER BY created_at DESC`).all(...f.args);
  const cols = ['id', 'full_name', 'business_name', 'email', 'phone', 'preferred_contact', 'business_type', 'address', 'city', 'state', 'country', 'instagram', 'website', 'gst_tax_id', 'expected_volume', 'interests', 'notes', 'status', 'created_at'];
  // quote cells that need it, and defuse spreadsheet formulas (=, +, -, @, tab, CR at the start)
  const esc = (v) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) || /^[=+\-@\t\r]/.test(s) ? `"${s.replace(/^([=+\-@\t\r])/, "'$1").replace(/"/g, '""')}"` : s; };
  res.set('Content-Disposition', `attachment; filename="applications-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.type('text/csv').send([cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n'));
});

router.get('/applications/:id', (req, res, next) => {
  let app = db.prepare('SELECT * FROM applications WHERE id = ?').get(req.params.id);
  if (!app) return next();
  if (!app.seen_by_admin || app.status === 'pending') {
    db.prepare("UPDATE applications SET seen_by_admin = 1, status = CASE WHEN status = 'pending' THEN 'under_review' ELSE status END, updated_at = ? WHERE id = ?").run(now(), app.id);
    if (app.status === 'pending') audit(who(req), 'application.under_review', app.id, 'opened by admin');
    app = db.prepare('SELECT * FROM applications WHERE id = ?').get(req.params.id);
  }
  const docs = db.prepare('SELECT * FROM application_documents WHERE application_id = ? ORDER BY id').all(app.id);
  const history = db.prepare('SELECT * FROM audit_log WHERE target = ? ORDER BY id DESC').all(app.id);
  const others = db.prepare('SELECT id, status, created_at FROM applications WHERE email = ? AND id != ? ORDER BY created_at DESC').all(app.email, app.id);
  const customer = db.prepare('SELECT * FROM customers WHERE email = ?').get(app.email);
  res.render('admin/application', { title: `Application ${app.id}`, app, docs, history, others, customer, docTypes: DOC_TYPES, maxMb: config.maxUploadMb });
});

router.post('/applications/:id/decision', (req, res, next) => {
  const app = db.prepare('SELECT * FROM applications WHERE id = ?').get(req.params.id);
  if (!app) return next();
  const action = req.body.action;
  const ts = now();

  if (action === 'under_review') {
    db.prepare("UPDATE applications SET status = 'under_review', updated_at = ? WHERE id = ?").run(ts, app.id);
    audit(who(req), 'application.under_review', app.id);
    res.flash('info', 'Marked as Under Review.');
  } else if (action === 'approve' && app.status === 'approved' && db.prepare("SELECT 1 FROM customers WHERE email = ? AND access_status = 'active'").get(app.email)) {
    // already approved (double-click, second tab, browser re-sending the form): don't email the buyer again
    res.flash('info', 'This application was already approved.');
  } else if (action === 'reject' && app.status === 'rejected') {
    res.flash('info', 'This application was already rejected.');
  } else if (action === 'approve') {
    db.transaction(() => {
      db.prepare("UPDATE applications SET status = 'approved', reviewed_by = ?, reviewed_at = ?, rejection_reason = NULL, updated_at = ? WHERE id = ?").run(req.admin.email, ts, ts, app.id);
      const existing = db.prepare('SELECT id FROM customers WHERE email = ?').get(app.email);
      if (existing) {
        db.prepare("UPDATE customers SET access_status = 'active', status_reason = NULL, application_id = ?, full_name = ?, phone = ?, business_name = ?, business_type = ?, city = ?, country = ?, updated_at = ? WHERE id = ?")
          .run(app.id, app.full_name, app.phone, app.business_name, app.business_type, app.city, app.country, ts, existing.id);
      } else {
        db.prepare('INSERT INTO customers (email, application_id, full_name, phone, business_name, business_type, city, country) VALUES (?,?,?,?,?,?,?,?)')
          .run(app.email, app.id, app.full_name, app.phone, app.business_name, app.business_type, app.city, app.country);
      }
    })();
    audit(who(req), 'application.approved', app.id, `whitelisted ${app.email}`);
    notify('applicationApproved', app);
    res.flash('success', `Approved. ${app.email} has been added to the whitelist and notified by email.`);
  } else if (action === 'reject') {
    const reason = clean(req.body.reason, 1000) || null;
    const share = req.body.share_reason === 'on' ? 1 : 0;
    db.transaction(() => {
      db.prepare("UPDATE applications SET status = 'rejected', rejection_reason = ?, rejection_shared = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?")
        .run(reason, share, req.admin.email, ts, ts, app.id);
      // if this email had been whitelisted via this application, pull catalog access immediately
      db.prepare("UPDATE customers SET access_status = 'revoked', status_reason = ?, updated_at = ? WHERE email = ? AND application_id = ?").run('Application rejected', ts, app.email, app.id);
    })();
    audit(who(req), 'application.rejected', app.id, reason ? `${share ? 'shared' : 'internal'}: ${reason}` : 'no reason');
    notify('applicationRejected', app, share ? reason : null);
    res.flash('success', 'Rejected. The applicant has been notified by email.');
  } else {
    res.flash('error', 'Unknown action.');
  }
  res.redirect(`/admin/applications/${app.id}`);
});

router.post('/applications/:id/notes', (req, res, next) => {
  const app = db.prepare('SELECT id FROM applications WHERE id = ?').get(req.params.id);
  if (!app) return next();
  db.prepare('UPDATE applications SET admin_notes = ?, updated_at = ? WHERE id = ?').run(clean(req.body.admin_notes, 4000) || null, now(), app.id);
  audit(who(req), 'application.notes', app.id);
  res.flash('success', 'Internal notes saved.');
  res.redirect(`/admin/applications/${app.id}`);
});

/* ---------- Edit / delete applications (admins can correct or remove submitted data) ---------- */
function removeApplication(app) {
  db.transaction(() => {
    // a customer approved through this application keeps their account; it just loses the link
    db.prepare('UPDATE customers SET application_id = NULL WHERE application_id = ?').run(app.id);
    db.prepare('DELETE FROM application_documents WHERE application_id = ?').run(app.id);
    db.prepare('DELETE FROM applications WHERE id = ?').run(app.id);
  })();
  const dir = path.join(config.uploadDir, 'applications', app.id);
  if (/^AP-[A-Z0-9-]+$/.test(app.id)) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* already gone */ } }
}

router.post('/applications/:id/edit', (req, res, next) => {
  const app = db.prepare('SELECT * FROM applications WHERE id = ?').get(req.params.id);
  if (!app) return next();
  const { values, errors } = validateAdminApplication(req.body, config);
  if (values.email !== app.email && app.status === 'approved') errors.email = 'This application is approved, so the email is the customer’s login. Change it on the customer record instead.';
  if (Object.keys(errors).length) { res.flash('error', `Nothing was saved. ${Object.values(errors).join(' ')}`); return res.redirect(`/admin/applications/${app.id}#edit`); }
  const cols = Object.keys(values);
  db.transaction(() => {
    db.prepare(`UPDATE applications SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...cols.map((c) => values[c]), now(), app.id);
    // keep the linked customer record in step with the corrected details
    db.prepare('UPDATE customers SET full_name = ?, phone = ?, business_name = ?, business_type = ?, city = ?, country = ?, updated_at = ? WHERE application_id = ?')
      .run(values.full_name, values.phone, values.business_name, values.business_type, values.city, values.country, now(), app.id);
  })();
  const changed = cols.filter((c) => String(app[c] ?? '') !== String(values[c] ?? ''));
  audit(who(req), 'application.edited', app.id, changed.length ? `changed: ${changed.join(', ')}` : 'no changes');
  res.flash('success', changed.length ? 'Application details saved.' : 'No changes to save.');
  res.redirect(`/admin/applications/${app.id}`);
});

router.post('/applications/:id/delete', (req, res, next) => {
  const app = db.prepare('SELECT * FROM applications WHERE id = ?').get(req.params.id);
  if (!app) return next();
  removeApplication(app);
  audit(who(req), 'application.deleted', app.id, `${app.business_name} <${app.email}>`);
  res.flash('success', `Application ${app.id} and its documents were deleted.`);
  res.redirect('/admin/applications');
});

router.post('/applications/bulk', (req, res) => {
  const ids = [].concat(req.body.ids || []).map((s) => clean(s, 30)).filter((s) => /^AP-/.test(s)).slice(0, 100);
  const back = typeof req.body.back === 'string' && req.body.back.startsWith('/admin/applications') ? req.body.back : '/admin/applications';
  if (!ids.length) { res.flash('error', 'Tick at least one application first.'); return res.redirect(back); }
  if (req.body.op !== 'delete') { res.flash('error', 'Unknown action.'); return res.redirect(back); }
  let n = 0;
  for (const id of ids) {
    const app = db.prepare('SELECT * FROM applications WHERE id = ?').get(id);
    if (!app) continue;
    removeApplication(app); n++;
    audit(who(req), 'application.deleted', app.id, `${app.business_name} <${app.email}> (bulk)`);
  }
  res.flash('success', `${n} application${n === 1 ? '' : 's'} deleted.`);
  res.redirect(back);
});

/* admins can add a document received another way (e.g. on WhatsApp) to an application */
const adminDocUpload = makeUploader([{ name: 'doc', maxCount: 6 }], 6);
router.post('/applications/:id/documents', (req, res, next) => adminDocUpload(req, res, (err) => {
  if (err) { removeTemp(flatten(req.files)); res.flash('error', err.code === 'LIMIT_FILE_SIZE' ? `Each file must be under ${config.maxUploadMb} MB.` : err.message); return res.redirect(`/admin/applications/${req.params.id}#documents`); }
  next();
}), verifyCsrfAfterUpload, (req, res, next) => {
  const files = flatten(req.files);
  const app = db.prepare('SELECT id FROM applications WHERE id = ?').get(req.params.id);
  if (!app) { removeTemp(files); return next(); }
  if (!files.length) { res.flash('error', 'Please choose at least one file.'); return res.redirect(`/admin/applications/${app.id}#documents`); }
  const type = Object.prototype.hasOwnProperty.call(DOC_TYPES, req.body.doc_type) ? req.body.doc_type : 'doc_admin';
  let docs;
  try { docs = persistFiles(files, `applications/${app.id}`); } catch (e) { res.flash('error', e.message); return res.redirect(`/admin/applications/${app.id}#documents`); }
  const ins = db.prepare('INSERT INTO application_documents (application_id, doc_type, original_name, stored_name, mime, size) VALUES (?,?,?,?,?,?)');
  db.transaction(() => { for (const d of docs) ins.run(app.id, type, d.original, d.stored, d.mime, d.size); })();
  audit(who(req), 'document.added', app.id, docs.map((d) => d.original).join(', '));
  res.flash('success', `${docs.length} document${docs.length === 1 ? '' : 's'} added.`);
  res.redirect(`/admin/applications/${app.id}#documents`);
});

router.post('/documents/:id/delete', (req, res, next) => {
  const d = db.prepare('SELECT * FROM application_documents WHERE id = ?').get(req.params.id);
  if (!d) return next();
  db.prepare('DELETE FROM application_documents WHERE id = ?').run(d.id);
  try { fs.unlinkSync(path.join(config.uploadDir, 'applications', d.application_id, d.stored_name)); } catch (_) { /* already gone */ }
  audit(who(req), 'document.deleted', d.application_id, d.original_name);
  res.flash('success', `“${d.original_name}” deleted.`);
  const back = typeof req.body.back === 'string' && /^\/admin\/(applications|customers)\/[\w-]+$/.test(req.body.back) ? req.body.back : `/admin/applications/${d.application_id}`;
  res.redirect(`${back}#documents`);
});

/* Uploaded verification documents — admin-only, viewed inline, sandboxed */
router.get('/documents/:id', (req, res, next) => {
  const d = db.prepare('SELECT * FROM application_documents WHERE id = ?').get(req.params.id);
  if (!d) return next();
  const abs = path.join(config.uploadDir, 'applications', d.application_id, d.stored_name);
  if (!fs.existsSync(abs)) return next();
  // images get a locked-down sandbox; PDFs need the browser's built-in viewer, which a sandbox would block
  res.set('Content-Security-Policy', d.mime === 'application/pdf' ? "frame-ancestors 'self'" : "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox");
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${d.original_name.replace(/[^\w.\- ]/g, '_')}"`);
  res.type(d.mime);
  res.sendFile(abs, { cacheControl: false });
});

/* ---------------- Approved customers (whitelist) ---------------- */
router.get('/customers', (req, res) => {
  const where = []; const args = [];
  if (['active', 'revoked', 'disabled'].includes(req.query.status)) { where.push('access_status = ?'); args.push(req.query.status); }
  if (req.query.q) {
    const like = `%${clean(req.query.q, 80).replace(/[%_]/g, '')}%`;
    where.push('(email LIKE ? OR business_name LIKE ? OR full_name LIKE ? OR city LIKE ?)'); args.push(like, like, like, like);
  }
  const rows = db.prepare(`SELECT * FROM customers ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY approved_at DESC LIMIT 500`).all(...args);
  res.render('admin/customers', { title: 'Approved Customers', rows, query: req.query });
});

router.get('/customers/:id', (req, res, next) => {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!c) return next();
  const app = c.application_id ? db.prepare('SELECT * FROM applications WHERE id = ?').get(c.application_id) : null;
  const docs = app ? db.prepare('SELECT * FROM application_documents WHERE application_id = ?').all(app.id) : [];
  const enquiries = db.prepare('SELECT * FROM enquiries WHERE customer_id = ? ORDER BY created_at DESC').all(c.id);
  const history = db.prepare("SELECT * FROM audit_log WHERE target = ? OR target = ? OR detail LIKE ? ORDER BY id DESC LIMIT 40").all(String(c.id), c.application_id || '-', `%${c.email}%`);
  const sessions = db.prepare("SELECT COUNT(*) n FROM sessions WHERE kind = 'customer' AND subject_id = ? AND expires_at > ?").get(c.id, Date.now()).n;
  res.render('admin/customer', { title: c.business_name, c, app, docs, enquiries, history, sessions, docTypes: DOC_TYPES });
});

router.post('/customers/:id/access', (req, res, next) => {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!c) return next();
  const map = { revoke: 'revoked', disable: 'disabled', enable: 'active', restore: 'active' };
  const status = map[req.body.action];
  if (!status) { res.flash('error', 'Unknown action.'); return res.redirect(`/admin/customers/${c.id}`); }
  const reason = clean(req.body.reason, 500) || null;
  db.prepare('UPDATE customers SET access_status = ?, status_reason = ?, updated_at = ? WHERE id = ?').run(status, status === 'active' ? null : reason, now(), c.id);
  audit(who(req), `customer.${req.body.action}`, String(c.id), `${c.email}${reason ? ' — ' + reason : ''}`);
  const msg = { revoked: 'Catalog access revoked. It takes effect on the customer’s very next request.', disabled: 'Account temporarily disabled for the catalog.', active: 'Catalog access re-enabled.' }[status];
  res.flash('success', msg);
  res.redirect(`/admin/customers/${c.id}`);
});

router.post('/customers/:id/signout', (req, res, next) => {
  const c = db.prepare('SELECT id, email FROM customers WHERE id = ?').get(req.params.id);
  if (!c) return next();
  destroyAllSessionsFor('customer', c.id);
  audit(who(req), 'customer.signed_out', String(c.id), c.email);
  res.flash('success', 'All of this customer’s sessions have been signed out.');
  res.redirect(`/admin/customers/${c.id}`);
});

router.post('/customers/:id/edit', (req, res, next) => {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!c) return next();
  const email = normEmail(req.body.email);
  const v = {
    full_name: clean(req.body.full_name, 120).replace(/\s+/g, ' '), business_name: clean(req.body.business_name, 160).replace(/\s+/g, ' '),
    phone: clean(req.body.phone, 25) || null, business_type: clean(req.body.business_type, 80) || null,
    city: clean(req.body.city, 80) || null, country: clean(req.body.country, 80) || null,
  };
  const back = `/admin/customers/${c.id}`;
  if (!EMAIL_RE.test(email) || !v.full_name || !v.business_name) { res.flash('error', 'Email, name and business name are required.'); return res.redirect(`${back}#edit`); }
  if (email !== c.email && db.prepare('SELECT 1 FROM customers WHERE email = ? AND id != ?').get(email, c.id)) { res.flash('error', `${email} already belongs to another customer.`); return res.redirect(`${back}#edit`); }
  db.prepare('UPDATE customers SET email = ?, full_name = ?, business_name = ?, phone = ?, business_type = ?, city = ?, country = ?, updated_at = ? WHERE id = ?')
    .run(email, v.full_name, v.business_name, v.phone, v.business_type, v.city, v.country, now(), c.id);
  if (email !== c.email) {
    // the login email changed: sign out everywhere so the customer signs in again with the new address
    destroyAllSessionsFor('customer', c.id);
    db.prepare('DELETE FROM otp_codes WHERE email = ?').run(c.email);
  }
  audit(who(req), 'customer.edited', String(c.id), email !== c.email ? `email ${c.email} → ${email}` : c.email);
  res.flash('success', email !== c.email ? `Saved. The login email is now ${email}; the customer was signed out of all devices.` : 'Customer details saved.');
  res.redirect(back);
});

router.post('/customers/:id/delete', (req, res, next) => {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!c) return next();
  const enq = db.prepare('SELECT COUNT(*) n FROM enquiries WHERE customer_id = ?').get(c.id).n;
  db.transaction(() => {
    db.prepare("DELETE FROM sessions WHERE kind = 'customer' AND subject_id = ?").run(c.id);
    db.prepare('DELETE FROM otp_codes WHERE email = ?').run(c.email);
    db.prepare('DELETE FROM enquiries WHERE customer_id = ?').run(c.id);
    db.prepare('DELETE FROM customers WHERE id = ?').run(c.id);
  })();
  audit(who(req), 'customer.deleted', String(c.id), `${c.email}${enq ? `, ${enq} enquiries` : ''}`);
  res.flash('success', `${c.email} was removed from the whitelist${enq ? ` together with ${enq} order enquir${enq === 1 ? 'y' : 'ies'}` : ''}. Their application (if any) is kept.`);
  res.redirect('/admin/customers');
});

/* Manual whitelist (e.g. a long-standing buyer verified offline) */
router.post('/customers/add', (req, res) => {
  const email = normEmail(req.body.email);
  const name = clean(req.body.full_name, 120); const biz = clean(req.body.business_name, 160);
  if (!EMAIL_RE.test(email) || !name || !biz) { res.flash('error', 'Email, name and business name are required.'); return res.redirect('/admin/customers'); }
  if (db.prepare('SELECT 1 FROM customers WHERE email = ?').get(email)) { res.flash('error', 'That email is already on the whitelist.'); return res.redirect('/admin/customers'); }
  const r = db.prepare('INSERT INTO customers (email, full_name, business_name, phone, country) VALUES (?,?,?,?,?)').run(email, name, biz, clean(req.body.phone, 25) || null, clean(req.body.country, 80) || null);
  audit(who(req), 'customer.added_manually', String(r.lastInsertRowid), email);
  if (req.body.notify === 'on') notify('applicationApproved', { email, full_name: name });
  res.flash('success', `${email} added to the whitelist.`);
  res.redirect(`/admin/customers/${r.lastInsertRowid}`);
});

/* ---------------- Enquiries & messages ---------------- */
router.get('/enquiries', (req, res) => {
  const rows = db.prepare('SELECT e.*, c.business_name, c.email, c.phone, c.full_name FROM enquiries e JOIN customers c ON c.id = e.customer_id ORDER BY e.created_at DESC LIMIT 300').all()
    .map((e) => ({ ...e, items: JSON.parse(e.items) }));
  res.render('admin/enquiries', { title: 'Order Enquiries', rows });
});
router.post('/enquiries/:id/status', (req, res) => {
  if (['new', 'contacted', 'closed'].includes(req.body.status) && db.prepare('UPDATE enquiries SET status = ? WHERE id = ?').run(req.body.status, req.params.id).changes) {
    audit(who(req), 'enquiry.status', req.params.id, req.body.status);
    res.flash('success', `Enquiry ${req.params.id} marked ${req.body.status}.`);
  }
  res.redirect('/admin/enquiries');
});
router.post('/enquiries/:id/delete', (req, res) => {
  if (db.prepare('DELETE FROM enquiries WHERE id = ?').run(req.params.id).changes) {
    audit(who(req), 'enquiry.deleted', req.params.id);
    res.flash('success', `Enquiry ${req.params.id} deleted.`);
  }
  res.redirect('/admin/enquiries');
});
router.get('/messages', (req, res) => {
  const rows = db.prepare('SELECT * FROM contact_messages ORDER BY created_at DESC LIMIT 300').all();
  res.render('admin/messages', { title: 'Website Messages', rows });
});
router.post('/messages/:id/read', (req, res) => {
  db.prepare('UPDATE contact_messages SET is_read = ? WHERE id = ?').run(req.body.unread ? 0 : 1, req.params.id);
  res.redirect('/admin/messages');
});
router.post('/messages/:id/delete', (req, res) => {
  const m = db.prepare('SELECT id, email FROM contact_messages WHERE id = ?').get(req.params.id);
  if (m) {
    db.prepare('DELETE FROM contact_messages WHERE id = ?').run(m.id);
    audit(who(req), 'message.deleted', String(m.id), m.email);
    res.flash('success', 'Message deleted.');
  }
  res.redirect('/admin/messages');
});

/* ---------------- Catalog management ---------------- */
const PRODUCTS_PER_PAGE = 60;
function productFilters(q) {
  const where = []; const args = [];
  const coll = q.c ? db.prepare('SELECT * FROM collections WHERE slug = ?').get(String(q.c)) : null;
  const term = clean(q.q, 60).replace(/[%_]/g, '');
  const show = ['live', 'hidden', 'nophoto', 'noprice', 'new'].includes(q.show) ? q.show : '';
  if (coll) { where.push('p.collection_id = ?'); args.push(coll.id); }
  if (term) { where.push('(p.ref LIKE ? OR p.title LIKE ? OR p.details LIKE ?)'); args.push(`%${term}%`, `%${term}%`, `%${term}%`); }
  if (show === 'live') where.push('p.is_active = 1');
  if (show === 'hidden') where.push('p.is_active = 0');
  if (show === 'nophoto') where.push('p.image IS NULL');
  if (show === 'noprice') where.push('p.price_from IS NULL');
  if (show === 'new') where.push('p.is_new = 1');
  return { coll, term, show, sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

router.get('/catalog', (req, res) => {
  const cols = db.prepare(`SELECT c.*, COUNT(p.id) n, COALESCE(SUM(p.is_active), 0) active, COALESCE(SUM(p.id IS NOT NULL AND p.image IS NULL), 0) noimg FROM collections c LEFT JOIN products p ON p.collection_id = c.id GROUP BY c.id ORDER BY c.sort, c.title`).all();
  const f = productFilters(req.query);
  const total = db.prepare(`SELECT COUNT(*) n FROM products p ${f.sql}`).get(...f.args).n;
  const all = db.prepare('SELECT COUNT(*) n FROM products').get().n;
  const pages = Math.max(1, Math.ceil(total / PRODUCTS_PER_PAGE));
  const page = Math.min(Math.max(1, parseInt(req.query.page, 10) || 1), pages);
  const products = db.prepare(`SELECT p.*, c.slug cslug, c.title ctitle,
      (SELECT k.id FROM catalog_items ci JOIN catalogs k ON k.id = ci.catalog_id WHERE ci.product_id = p.id ORDER BY k.created_at DESC LIMIT 1) AS src_id,
      (SELECT k.title FROM catalog_items ci JOIN catalogs k ON k.id = ci.catalog_id WHERE ci.product_id = p.id ORDER BY k.created_at DESC LIMIT 1) AS src_title
    FROM products p JOIN collections c ON c.id = p.collection_id ${f.sql} ORDER BY c.sort, p.sort, p.id LIMIT ? OFFSET ?`).all(...f.args, PRODUCTS_PER_PAGE, (page - 1) * PRODUCTS_PER_PAGE);
  res.render('admin/catalog', { title: f.coll ? f.coll.title : 'Catalog', cols, coll: f.coll, products, q: f.term, show: f.show, total, all, page, pages, query: req.query });
});

/* bulk actions on the designs list: make live, hide, mark/unmark new, move to a collection, delete */
router.post('/products/bulk', (req, res) => {
  const back = typeof req.body.back === 'string' && req.body.back.startsWith('/admin/catalog') ? req.body.back : '/admin/catalog';
  const ids = [].concat(req.body.ids || []).map((x) => parseInt(x, 10)).filter(Number.isInteger).slice(0, 500);
  const op = String(req.body.op || '');
  if (!ids.length) { res.flash('error', 'Tick at least one design first.'); return res.redirect(back); }
  const ph = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id, ref, image FROM products WHERE id IN (${ph})`).all(...ids);
  if (!rows.length) { res.flash('error', 'Those designs no longer exist.'); return res.redirect(back); }
  const found = rows.map((r) => r.id); const fph = found.map(() => '?').join(',');
  const label = `${found.length} design${found.length === 1 ? '' : 's'}`;
  if (op === 'publish' || op === 'hide') {
    db.prepare(`UPDATE products SET is_active = ?, updated_at = ? WHERE id IN (${fph})`).run(op === 'publish' ? 1 : 0, now(), ...found);
    res.flash('success', `${label} ${op === 'publish' ? 'made live' : 'hidden'}.`);
  } else if (op === 'mark_new' || op === 'unmark_new') {
    db.prepare(`UPDATE products SET is_new = ?, updated_at = ? WHERE id IN (${fph})`).run(op === 'mark_new' ? 1 : 0, now(), ...found);
    res.flash('success', `${label} updated.`);
  } else if (op === 'move') {
    const target = db.prepare('SELECT * FROM collections WHERE id = ?').get(req.body.target);
    if (!target) { res.flash('error', 'Choose the collection to move the designs to.'); return res.redirect(back); }
    db.prepare(`UPDATE products SET collection_id = ?, updated_at = ? WHERE id IN (${fph})`).run(target.id, now(), ...found);
    res.flash('success', `${label} moved to ${target.title}.`);
  } else if (op === 'delete') {
    db.prepare(`DELETE FROM products WHERE id IN (${fph})`).run(...found);
    rows.forEach((r) => require('../lib/catalog-import').removePhotoIfUnused(r.image));
    res.flash('success', `${label} deleted.`);
  } else { res.flash('error', 'Choose an action.'); return res.redirect(back); }
  audit(who(req), `products.${op}`, 'catalog', rows.map((r) => r.ref).join(', ').slice(0, 1500));
  res.redirect(back);
});

/* collections: create and delete */
router.post('/collections/new', (req, res) => {
  const title = clean(req.body.title, 80).replace(/\s+/g, ' ');
  if (!title) { res.flash('error', 'Give the new collection a name.'); return res.redirect('/admin/catalog#collections'); }
  const { findCollection, createCollection } = require('../lib/catalog-import');
  if (findCollection(title)) { res.flash('error', `A collection called “${title}” already exists.`); return res.redirect('/admin/catalog#collections'); }
  const c = createCollection(title);
  db.prepare('UPDATE collections SET description = ?, is_active = ? WHERE id = ?').run(clean(req.body.description, 300) || null, req.body.is_active === 'on' ? 1 : 0, c.id);
  audit(who(req), 'collection.created', c.slug);
  res.flash('success', `Collection “${c.title}” created. Add designs to it, or upload a catalog file into it.`);
  res.redirect(`/admin/catalog?c=${c.slug}`);
});

router.post('/collections/:id/delete', (req, res, next) => {
  const c = db.prepare('SELECT * FROM collections WHERE id = ?').get(req.params.id);
  if (!c) return next();
  const prods = db.prepare('SELECT id, image FROM products WHERE collection_id = ?').all(c.id);
  const mode = req.body.mode; // 'move' | 'delete'
  let msg;
  if (prods.length && mode === 'move') {
    const target = db.prepare('SELECT * FROM collections WHERE id = ? AND id != ?').get(req.body.target, c.id);
    if (!target) { res.flash('error', 'Choose the collection that should receive the designs.'); return res.redirect(`/admin/catalog?c=${c.slug}`); }
    db.prepare('UPDATE products SET collection_id = ?, updated_at = ? WHERE collection_id = ?').run(target.id, now(), c.id);
    msg = `${prods.length} design${prods.length === 1 ? '' : 's'} moved to ${target.title}.`;
  } else if (prods.length && mode === 'delete') {
    db.prepare('DELETE FROM products WHERE collection_id = ?').run(c.id);
    prods.forEach((p) => require('../lib/catalog-import').removePhotoIfUnused(p.image));
    msg = `${prods.length} design${prods.length === 1 ? '' : 's'} deleted with it.`;
  } else if (prods.length) {
    res.flash('error', 'This collection still has designs. Choose whether to move or delete them.'); return res.redirect(`/admin/catalog?c=${c.slug}`);
  }
  db.transaction(() => {
    db.prepare('UPDATE catalogs SET collection_id = NULL WHERE collection_id = ?').run(c.id);
    db.prepare('DELETE FROM collections WHERE id = ?').run(c.id);
  })();
  audit(who(req), 'collection.deleted', c.slug, msg || 'empty');
  res.flash('success', `Collection “${c.title}” deleted.${msg ? ' ' + msg : ''}`);
  res.redirect('/admin/catalog');
});

router.post('/collections/:id', (req, res, next) => {
  const c = db.prepare('SELECT * FROM collections WHERE id = ?').get(req.params.id);
  if (!c) return next();
  const notes = String(req.body.notes || '').split('\n').map((s) => clean(s, 300)).filter(Boolean);
  db.prepare('UPDATE collections SET title = ?, description = ?, notes = ?, is_active = ?, sort = ? WHERE id = ?')
    .run(clean(req.body.title, 80) || c.title, clean(req.body.description, 300) || null, JSON.stringify(notes), req.body.is_active === 'on' ? 1 : 0, parseInt(req.body.sort, 10) || 0, c.id);
  audit(who(req), 'collection.updated', c.slug);
  res.flash('success', 'Collection saved.');
  res.redirect(`/admin/catalog?c=${c.slug}`);
});

router.get('/products/new', (req, res) => {
  const cols = db.prepare('SELECT * FROM collections ORDER BY sort').all();
  res.render('admin/product', { title: 'New product', p: { details: '[]', variants: '[]', is_active: 1, collection_id: (cols.find((c) => c.slug === req.query.c) || cols[0] || {}).id }, cols, isNew: true, sources: [] });
});
router.get('/products/:id', (req, res, next) => {
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!p) return next();
  const cols = db.prepare('SELECT * FROM collections ORDER BY sort').all();
  const sources = db.prepare('SELECT k.id, k.title, ci.action, ci.page FROM catalog_items ci JOIN catalogs k ON k.id = ci.catalog_id WHERE ci.product_id = ? ORDER BY k.created_at DESC').all(p.id);
  res.render('admin/product', { title: `Edit ${p.ref}`, p, cols, isNew: false, sources });
});

const imgUpload = makeUploader([{ name: 'image', maxCount: 1 }], 1);
router.post('/products/:id', (req, res, next) => imgUpload(req, res, (err) => {
  if (err) { removeTemp(flatten(req.files)); res.flash('error', err.message); return res.redirect(req.originalUrl); }
  next();
}), verifyCsrfAfterUpload, async (req, res, next) => {
  const files = flatten(req.files);
  const isNew = req.params.id === 'new';
  const existing = isNew ? null : db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!isNew && !existing) { removeTemp(files); return next(); }
  const ref = clean(req.body.ref, 20).toUpperCase().replace(/\s+/g, '');
  const coll = db.prepare('SELECT * FROM collections WHERE id = ?').get(req.body.collection_id);
  const back = isNew ? `/admin/products/new` : `/admin/products/${existing.id}`;
  if (!/^[A-Z.]{1,6}\d{1,5}[A-Z]?$/.test(ref) || !coll) { removeTemp(files); res.flash('error', 'Reference must look like EX101 and a collection must be chosen.'); return res.redirect(back); }
  const clash = db.prepare('SELECT id FROM products WHERE ref = ? AND id != ?').get(ref, existing ? existing.id : -1);
  if (clash) { removeTemp(files); res.flash('error', `Reference ${ref} already exists.`); return res.redirect(back); }

  const details = String(req.body.details || '').split('\n').map((s) => clean(s, 200)).filter(Boolean);
  const variants = String(req.body.variants || '').split('\n').map((l) => l.split('|').map((s) => clean(s, 40)))
    .filter((a) => a.length >= 2 && a[0]).map((a) => (a.length === 2 ? { size: a[0], finish: 'Brass', price: a[1] } : { size: a[0], finish: a[1], price: a[2] }));
  let priceFrom = parseFloat(req.body.price_from);
  if (Number.isNaN(priceFrom)) {
    const nums = [...details.join(' ').matchAll(/(\d+(?:\.\d+)?)\s*\$|\$\s*(\d+(?:\.\d+)?)/g), ...variants.map((v) => v.price.match(/(\d+(?:\.\d+)?)/))].filter(Boolean).map((m) => parseFloat(m[1] || m[2]));
    priceFrom = nums.length ? Math.min(...nums) : null;
  }

  let image = existing ? existing.image : null;
  if (files[0]) {
    try {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(sniff(files[0].path))) throw new Error('Please upload a JPG, PNG or WEBP photo.');
      const dir = path.join(config.mediaDir, coll.slug);
      fs.mkdirSync(dir, { recursive: true });
      const base = `${ref}-${crypto.randomBytes(4).toString('hex')}`;
      await sharp(files[0].path).rotate().resize(1100, 1100, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82, progressive: true }).toFile(path.join(dir, `${base}.jpg`));
      await sharp(files[0].path).rotate().resize(560, 560, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 78, progressive: true }).toFile(path.join(dir, `${base}_t.jpg`));
      image = `${coll.slug}/${base}.jpg`;
    } catch (e) {
      removeTemp(files); res.flash('error', e.message); return res.redirect(back);
    }
    removeTemp(files);
  }

  const vals = [ref, coll.id, clean(req.body.title, 120) || null, JSON.stringify(details), JSON.stringify(variants), priceFrom, image, req.body.is_active === 'on' ? 1 : 0, req.body.is_new === 'on' ? 1 : 0];
  let id;
  if (isNew) {
    const maxSort = db.prepare('SELECT COALESCE(MAX(sort),0)+1 s FROM products').get().s;
    id = db.prepare('INSERT INTO products (ref, collection_id, title, details, variants, price_from, image, is_active, is_new, sort) VALUES (?,?,?,?,?,?,?,?,?,?)').run(...vals, maxSort).lastInsertRowid;
    audit(who(req), 'product.created', ref);
  } else {
    db.prepare('UPDATE products SET ref=?, collection_id=?, title=?, details=?, variants=?, price_from=?, image=?, is_active=?, is_new=?, updated_at=? WHERE id = ?').run(...vals, now(), existing.id);
    if (existing.image && existing.image !== image) require('../lib/catalog-import').removePhotoIfUnused(existing.image);
    id = existing.id;
    audit(who(req), 'product.updated', ref);
  }
  res.flash('success', `${ref} saved.`);
  res.redirect(`/admin/products/${id}`);
});

router.post('/products/:id/delete', (req, res, next) => {
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!p) return next();
  const slug = db.prepare('SELECT slug FROM collections WHERE id = ?').get(p.collection_id).slug;
  db.prepare('DELETE FROM products WHERE id = ?').run(p.id);
  require('../lib/catalog-import').removePhotoIfUnused(p.image);
  audit(who(req), 'product.deleted', p.ref);
  res.flash('success', `${p.ref} deleted.`);
  res.redirect(`/admin/catalog?c=${slug}`);
});

/* Catalog image preview for admins (served from the same private store) */
router.get(/^\/media\/(.+)$/, (req, res) => res.redirect(`/catalog/media/${req.params[0]}`));

/* ---------------- Team & security ---------------- */
router.get('/team', (req, res) => {
  const admins = db.prepare('SELECT id, email, name, is_active, last_login_at, created_at FROM admins ORDER BY id').all();
  const emails = db.prepare('SELECT * FROM email_log ORDER BY id DESC LIMIT 25').all();
  res.render('admin/team', { title: 'Team & Settings', admins, emails });
});
router.post('/team/add', (req, res) => {
  const email = normEmail(req.body.email); const name = clean(req.body.name, 80); const pw = typeof req.body.password === 'string' ? req.body.password : '';
  if (!EMAIL_RE.test(email) || !name || pw.length < 10 || pw.length > 200) { res.flash('error', 'Valid email, name and a password of at least 10 characters are required.'); return res.redirect('/admin/team'); }
  if (db.prepare('SELECT 1 FROM admins WHERE email = ?').get(email)) { res.flash('error', 'That admin already exists.'); return res.redirect('/admin/team'); }
  db.prepare('INSERT INTO admins (email, name, password_hash) VALUES (?,?,?)').run(email, name, bcrypt.hashSync(pw, 12));
  audit(who(req), 'admin.added', email);
  res.flash('success', `${email} can now sign in to the admin panel.`);
  res.redirect('/admin/team');
});
router.post('/team/:id/toggle', (req, res) => {
  const a = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.params.id);
  if (a && a.id !== req.admin.id) {
    db.prepare('UPDATE admins SET is_active = 1 - is_active WHERE id = ?').run(a.id);
    if (a.is_active) destroyAllSessionsFor('admin', a.id);
    audit(who(req), a.is_active ? 'admin.deactivated' : 'admin.activated', a.email);
  }
  res.redirect('/admin/team');
});
router.post('/team/password', (req, res) => {
  const a = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
  const current = typeof req.body.current === 'string' ? req.body.current : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!bcrypt.compareSync(current.slice(0, 200), a.password_hash)) { res.flash('error', 'Current password is incorrect.'); return res.redirect('/admin/team'); }
  if (password.length < 10 || password.length > 200) { res.flash('error', 'New password must be 10 to 200 characters.'); return res.redirect('/admin/team'); }
  db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(password, 12), a.id);
  // anyone else signed in with the old password is signed out; this browser stays signed in
  const thisSession = require('../lib/security').hmac(req.cookies.si_adm || '');
  db.prepare("DELETE FROM sessions WHERE kind = 'admin' AND subject_id = ? AND id_hash != ?").run(a.id, thisSession);
  audit(who(req), 'admin.password_changed', a.email);
  res.flash('success', 'Password updated. Other devices signed in to this admin account were signed out.');
  res.redirect('/admin/team');
});

module.exports = router;
