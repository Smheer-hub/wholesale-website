'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const config = require('../config');

const INCOMING = path.join(config.uploadDir, 'incoming');
fs.mkdirSync(INCOMING, { recursive: true });

const ALLOWED = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

/** Verifies the real file type from its first bytes (never trust the browser's mimetype). */
function sniff(file) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(16);
  fs.readSync(fd, buf, 0, 16, 0);
  fs.closeSync(fd);
  if (buf.slice(0, 4).toString() === '%PDF') return 'application/pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, INCOMING),
  filename: (req, file, cb) => cb(null, crypto.randomBytes(18).toString('hex')),
});

function makeUploader(fields, maxFiles = 10) {
  return multer({
    storage,
    limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: maxFiles, fields: 60, fieldSize: 20000 },
    fileFilter: (req, file, cb) => {
      if (!ALLOWED[file.mimetype]) {
        const err = new Error(`“${file.originalname}” is not a supported file type. Please upload PDF, JPG, PNG or WEBP.`);
        err.code = 'BAD_TYPE';
        return cb(err);
      }
      cb(null, true);
    },
  }).fields(fields);
}

/** Validates sniffed type and moves files into a private, non-public folder. Returns metadata. */
function persistFiles(files, subdir) {
  const destDir = path.join(config.uploadDir, subdir);
  fs.mkdirSync(destDir, { recursive: true });
  const out = [];
  // check every file BEFORE moving any, so a bad file never leaves half an application on disk
  for (const f of files) {
    if (!sniff(f.path)) {
      removeTemp(files);
      try { if (!fs.readdirSync(destDir).length) fs.rmdirSync(destDir); } catch (_) { /* not empty / gone */ }
      const err = new Error(`“${f.originalname}” doesn’t look like a valid PDF or image file.`);
      err.code = 'BAD_TYPE';
      throw err;
    }
  }
  for (const f of files) {
    const real = sniff(f.path);
    if (!real) {
      removeTemp(files);
      const err = new Error(`“${f.originalname}” doesn’t look like a valid PDF or image file.`);
      err.code = 'BAD_TYPE';
      throw err;
    }
    const stored = `${f.filename}${ALLOWED[real]}`;
    fs.renameSync(f.path, path.join(destDir, stored));
    out.push({ field: f.fieldname, original: f.originalname.slice(0, 180), stored, mime: real, size: f.size });
  }
  return out;
}

function removeTemp(files) {
  for (const f of files || []) { try { fs.unlinkSync(f.path); } catch (_) { /* gone */ } }
}

function flatten(reqFiles) {
  if (!reqFiles) return [];
  return Object.values(reqFiles).flat();
}

module.exports = { makeUploader, persistFiles, removeTemp, flatten, sniff, ALLOWED };
