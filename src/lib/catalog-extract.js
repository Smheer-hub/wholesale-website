'use strict';
/**
 * Catalog extraction: reads an uploaded catalog document and returns the designs found in it.
 *
 *   PDF  (.pdf)        text with positions + embedded photos (photo matched to the nearest reference)
 *   Word (.docx)       paragraphs, tables and embedded photos
 *   Word (.doc)        text and tables (old format: photos cannot be read)
 *   Excel (.xlsx)      every sheet; photos anchored to rows
 *   CSV / TSV (.csv)   rows with a heading row
 *   Text (.txt)        lines or tab-separated tables
 *
 * Nothing here touches the database; see catalog-import.js for that.
 * Every problem a person can fix is thrown as an ImportError with a plain-language message.
 */
const fs = require('fs');
const path = require('path');

class ImportError extends Error {
  constructor(message, code = 'IMPORT') {
    super(message);
    this.userMessage = message;
    this.code = code;
  }
}

const LIMITS = {
  maxPages: 5000,
  maxItems: 100000,
  maxUnzippedBytes: 2000 * 1024 * 1024,
  maxImagePixels: 40e6,
};

/* ------------------------------------------------------------------ */
/* File validation                                                     */
/* ------------------------------------------------------------------ */
const SUPPORTED = { '.pdf': 'pdf', '.docx': 'docx', '.doc': 'doc', '.xlsx': 'xlsx', '.csv': 'csv', '.tsv': 'csv', '.txt': 'txt' };
const TYPE_LABEL = { pdf: 'PDF', docx: 'Word (.docx)', doc: 'Word 97–2003 (.doc)', xlsx: 'Excel (.xlsx)', csv: 'CSV', txt: 'Text' };
const UNSUPPORTED_HINT = {
  '.xls': 'Old Excel files (.xls) can’t be read. Open it in Excel and choose File › Save As › Excel Workbook (.xlsx), then upload that.',
  '.ods': 'Open it in your spreadsheet app and save it as an Excel Workbook (.xlsx), then upload that.',
  '.odt': 'Open it in your word processor and save it as a Word document (.docx) or PDF, then upload that.',
  '.rtf': 'Save it as a Word document (.docx) or PDF, then upload that.',
  '.pages': 'Export it from Pages as a PDF or Word document (.docx), then upload that.',
  '.numbers': 'Export it from Numbers as an Excel file (.xlsx), then upload that.',
  '.pptx': 'Export the presentation as a PDF, then upload that.',
  '.ppt': 'Export the presentation as a PDF, then upload that.',
  '.zip': 'Please upload the catalog file itself, not a ZIP archive.',
  '.jpg': 'A single photo can’t be imported as a catalog. Add photos to designs one at a time, or upload a PDF/Word/Excel catalog that contains them.',
  '.jpeg': 'A single photo can’t be imported as a catalog. Add photos to designs one at a time, or upload a PDF/Word/Excel catalog that contains them.',
  '.png': 'A single photo can’t be imported as a catalog. Add photos to designs one at a time, or upload a PDF/Word/Excel catalog that contains them.',
};
const ACCEPT_EXTS = Object.keys(SUPPORTED);

function readHead(abs, n = 2048) {
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(n);
    const read = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, read);
  } finally { fs.closeSync(fd); }
}

const isZip = (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const isOle = (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));

async function checkZip(abs, mustHave, label) {
  const JSZip = require('jszip');
  let zip;
  try { zip = await JSZip.loadAsync(fs.readFileSync(abs)); } catch (_) {
    throw new ImportError(`This ${label} file is damaged and can’t be opened. Open it on your computer, save a fresh copy and upload again.`, 'CORRUPT');
  }
  if (!zip.file(mustHave)) throw new ImportError(`This doesn’t look like a real ${label} file (its contents are missing). Open it on your computer, save it again and upload the new copy.`, 'BAD_TYPE');
  let total = 0;
  zip.forEach((p, f) => { total += (f._data && f._data.uncompressedSize) || 0; });
  if (total > LIMITS.maxUnzippedBytes) throw new ImportError(`This ${label} file is too large to process when unpacked. Please split it into smaller files.`, 'TOO_LARGE');
}

/**
 * Works out the real type of an uploaded file from its name AND its contents.
 * Throws ImportError with a fix-it message when the file can’t be used.
 */
async function detectType(abs, originalName) {
  const ext = path.extname(String(originalName || '')).toLowerCase();
  if (!SUPPORTED[ext]) {
    const hint = UNSUPPORTED_HINT[ext] || 'Please upload a PDF, Word (.docx or .doc), Excel (.xlsx), CSV or text file.';
    throw new ImportError(`“${originalName}” is not a supported catalog file. ${hint}`, 'BAD_TYPE');
  }
  const st = fs.statSync(abs);
  if (!st.size) throw new ImportError(`“${originalName}” is empty (0 bytes). Please check the file and upload it again.`, 'EMPTY');
  const head = readHead(abs);
  let type = SUPPORTED[ext];

  if (type === 'pdf') {
    if (!head.includes(Buffer.from('%PDF-'))) throw new ImportError(`“${originalName}” is named .pdf but isn’t a real PDF file. Export or save it as PDF again and upload the new file.`, 'BAD_TYPE');
  } else if (type === 'docx' || type === 'xlsx') {
    const label = type === 'docx' ? 'Word' : 'Excel';
    if (isOle(head)) throw new ImportError(`“${originalName}” is password-protected or saved in an old ${label} format. Remove the password (or use File › Save As › ${type === 'docx' ? 'Word Document (.docx)' : 'Excel Workbook (.xlsx)'}) and upload again.`, 'PROTECTED');
    if (!isZip(head)) throw new ImportError(`“${originalName}” is named .${type} but isn’t a real ${label} file. Open it in ${label}, save it again and upload the new copy.`, 'BAD_TYPE');
    await checkZip(abs, type === 'docx' ? 'word/document.xml' : 'xl/workbook.xml', label);
  } else if (type === 'doc') {
    if (isZip(head)) { await checkZip(abs, 'word/document.xml', 'Word'); type = 'docx'; } // a .docx that was renamed .doc
    else if (head.subarray(0, 5).toString() === '{\\rtf') throw new ImportError(`“${originalName}” is really an RTF file. Open it in Word, save it as a Word Document (.docx) and upload that.`, 'BAD_TYPE');
    else if (!isOle(head)) throw new ImportError(`“${originalName}” is named .doc but isn’t a real Word file. Open it in Word, save it again and upload the new copy.`, 'BAD_TYPE');
  } else {
    // csv / txt: must be text, not binary
    const utf16 = (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff);
    if (!utf16 && head.includes(0)) throw new ImportError(`“${originalName}” doesn’t contain plain text. If it’s a spreadsheet, save it as Excel (.xlsx) or CSV and upload again.`, 'BAD_TYPE');
  }
  return type;
}

/* ------------------------------------------------------------------ */
/* Shared text helpers                                                 */
/* ------------------------------------------------------------------ */
const REF_FORMAT = /^[A-Z.]{1,6}\d{1,5}[A-Z]?$/;
// words that look like codes but aren’t (SIZE 35, USD 120, PAGE 12, ...)
const NOT_REF_PREFIX = new Set(['SIZE', 'PRICE', 'RICE', 'RS', 'INR', 'USD', 'US', 'CM', 'MM', 'NO', 'QTY', 'MOQ', 'PCS', 'PC', 'PAGE', 'PG', 'GM', 'GMS', 'KG', 'TEL', 'PH', 'PIN', 'MIN', 'MAX', 'PAIR', 'PAIRS', 'SET', 'SETS', 'EUR', 'GBP', 'AUD', 'CAD', 'INCH', 'IN', 'X', 'VAT', 'GST', 'HSN', 'TOTAL', 'WT', 'WEIGHT', 'LOT', 'YEAR', 'AGE', 'DAY', 'DAYS', 'AND', 'OR', 'THE', 'FOR', 'TO', 'BY', 'AT', 'OF', 'ON']);
// "Ref", "REF NO. -", "Ref. No:", "Reference number", "Item code #", "Design No.", "SKU:", "Code -" ...
const REF_LABEL = /^(?:ref(?:erence)?|code|item|sku|design|model|art(?:icle)?|style|product(?:\s*code)?)\.?\s*(?:(?:no|nos|num(?:ber)?|code|id|#)\b\.?)?\s*[:#.\-–—]*\s*/i;
const REF_AT_START = /^([A-Z]{1,6})[ .\-/]?(\d{2,5})([A-Z]?)(?![A-Za-z0-9])/;
const REF_ANYWHERE = /(?<![A-Za-z0-9])([A-Z]{1,6})[ .\-/]?(\d{2,5})([A-Z]?)(?![A-Za-z0-9])/g;

const squash = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F  -​]/g, ' ').replace(/\s+/g, ' ').trim();

/** Finds a design reference at the start of a line ("EX101", "Ref: EX-101", "Design no. CSR 114"). */
function refAtStart(line) {
  const s = squash(line).replace(REF_LABEL, '');
  const m = s.match(REF_AT_START);
  if (!m || NOT_REF_PREFIX.has(m[1])) return null;
  const ref = `${m[1]}${m[2]}${m[3]}`;
  if (!REF_FORMAT.test(ref)) return null;
  return { ref, rest: squash(s.slice(m[0].length).replace(/^[\s:–\-|,]+/, '')) };
}

function refsIn(line) {
  const out = [];
  for (const m of String(line).matchAll(REF_ANYWHERE)) {
    if (NOT_REF_PREFIX.has(m[1])) continue;
    out.push({ ref: `${m[1]}${m[2]}${m[3]}`, index: m.index });
  }
  return out;
}

/**
 * Turns whatever is in a "Ref / Code / SKU" cell into a reference like EX101.
 * Returns { ref } for a full reference, { number } for a plain number (the importer adds the
 * collection’s letters, e.g. 1001 → CH1001), or null.
 */
function normaliseRefCell(raw) {
  let s = typeof raw === 'number' ? String(raw) : squash(raw).toUpperCase().replace(REF_LABEL, '');
  if (!s) return null;
  s = s.replace(/[^A-Z0-9.]/g, '');
  if (/^\d{1,5}[A-Z]?$/.test(s)) return { number: s };
  return REF_FORMAT.test(s) ? { ref: s } : null;
}

/** "Rows 3, 4, 5 and 12 more" — keeps warning lists short. */
function summarise(list, max = 5) {
  if (list.length <= max) return list.join(', ');
  return `${list.slice(0, max).join(', ')} and ${list.length - max} more`;
}

/** Reads a price: "1.75$", "$ 2", "USD 3.50", "2,25 $", "Rs. 150", "₹150", or a plain number from a price column. */
function parsePrice(raw, { bareNumberOk = false, columnCurrency = null } = {}) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw >= 0 ? { value: round2(raw), currency: columnCurrency || 'USD' } : null;
  const s = squash(raw);
  if (!s) return null;
  const num = '(\\d{1,6}(?:[.,]\\d{1,2})?)';
  const tries = [
    [new RegExp(`${num}\\s*\\$`), 'USD'], [new RegExp(`\\$\\s*${num}`), 'USD'], [new RegExp(`(?:USD|US\\$)\\s*${num}`, 'i'), 'USD'], [new RegExp(`${num}\\s*(?:USD|dollars?)`, 'i'), 'USD'],
    [new RegExp(`(?:₹|Rs\\.?|INR)\\s*${num}`, 'i'), 'INR'], [new RegExp(`${num}\\s*(?:₹|Rs\\.?|INR|rupees?)`, 'i'), 'INR'],
    [new RegExp(`€\\s*${num}|${num}\\s*(?:€|EUR)`, 'i'), 'EUR'], [new RegExp(`£\\s*${num}|${num}\\s*(?:£|GBP)`, 'i'), 'GBP'],
  ];
  for (const [re, currency] of tries) {
    const m = s.match(re);
    if (m) { const v = toNum(m[1] || m[2]); if (v !== null) return { value: v, currency }; }
  }
  if (/\bprice\b|\brate\b|\bcost\b/i.test(s) || bareNumberOk) {
    const m = s.match(/(?:price|rate|cost)?[^0-9]*?(\d{1,6}(?:[.,]\d{1,2})?)(?!\s*(?:cm|mm|inch|in\b|"|”|g\b|gm|gms|kg|pcs|pairs?))/i);
    if (m) { const v = toNum(m[1]); if (v !== null) return { value: v, currency: columnCurrency || 'USD' }; }
  }
  return null;
}
function toNum(t) { const v = parseFloat(String(t).replace(',', '.')); return Number.isFinite(v) ? round2(v) : null; }
function round2(v) { return Math.round(v * 100) / 100; }
const money = (v) => `$${String(round2(v)).replace(/\.0+$/, '')}`;

const SIZE_RE = /\bsize\b\s*[:\-–]?\s*([0-9][0-9.,/ x×]*\s*(?:cm|mm|inch(?:es)?|in\b|"|”)?)|(\d+(?:[.,]\d+)?\s*(?:cm|mm|inch(?:es)?|"|”))/i;
const FINISH_RE = /\b(gold[\s-]*plated|silver[\s-]*plated|rose[\s-]*gold|gold|silver|brass|copper|e[\s-]*coat(?:ing|ed)?|oxidi[sz]ed|antique)\b/i;
function parseSize(s) { const m = squash(s).match(SIZE_RE); return m ? squash(m[1] || m[2]).replace(/\s+(cm|mm)$/i, '$1').toUpperCase() : null; }
function parseFinish(s) { const m = squash(s).match(FINISH_RE); return m ? titleCase(m[1].replace(/[\s-]+/g, ' ')) : null; }
const titleCase = (s) => s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());

const TERMS_HEAD = /^(things to know|terms(?: (?:and|&) conditions)?|conditions|notes?|important|please note|policy|policies)\b/i;
const BULLET = /^[•●▪◦‣∙·*\-–]\s*/;
const SOCIAL = /instagram|facebook|www\.|https?:|@gmail|whatsapp/i;

// phone numbers, lone dashes, and labels with nothing after them ("SIZE -", "Price:")
const PHONE_ONLY = /^(?:(?:ph|phone|tel|mob(?:ile)?|whatsapp|call)\.?\s*[:\-–]?\s*)?\+?\d[\d\s()\-]{7,}\d$/i;
const EMPTY_LABEL = /^(?:[\-–—•.:|]+|[A-Za-z ]{1,20}\s*[:\-–—]+)$/;
const isNoise = (t) => !t || PHONE_ONLY.test(t) || EMPTY_LABEL.test(t);

function cleanTerm(s) {
  return squash(s).replace(BULLET, '').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').replace(/\s+([.,])/g, '$1').trim();
}

/* ------------------------------------------------------------------ */
/* Turning blocks of lines into designs                                */
/* ------------------------------------------------------------------ */
/**
 * block = { ref, lines: [string], image, page }
 * Lines with a size AND a price become a size/price table (variants) when there are 2 or more;
 * everything else is kept as a detail line, like the existing catalog.
 */
function blockToItem(b) {
  const details = [];
  const variantLines = [];
  for (let raw of b.lines) {
    raw = squash(raw);
    if (!raw || raw.length > 160) continue;
    // "SIZE - 3.5cm   PRICE BRASS- 1.75$" → two parts
    const parts = raw.split(/\s{3,}|\s+\|\s+/).map(squash).filter((t) => !isNoise(t));
    if (!parts.length) continue;
    const size = parseSize(raw); const price = parsePrice(raw);
    if (size && price && price.currency === 'USD') variantLines.push({ size, finish: parseFinish(raw) || 'Brass', price: price.value, parts });
    else details.push(...parts);
  }
  let variants = [];
  if (variantLines.length >= 2) {
    variants = variantLines.map((v) => ({ size: v.size, finish: v.finish, price: money(v.price) }));
  } else {
    for (const v of variantLines) details.push(...v.parts);
  }
  const prices = [...variantLines.map((v) => v.price), ...details.map((d) => parsePrice(d)).filter((p) => p && p.currency === 'USD').map((p) => p.value)];
  const otherCurrency = details.map((d) => parsePrice(d)).find((p) => p && p.currency !== 'USD');
  return {
    ref: b.ref, title: b.title || null, details: details.slice(0, 12), variants,
    price_from: prices.length ? Math.min(...prices) : null,
    currency_note: !prices.length && otherCurrency ? otherCurrency.currency : null,
    image: b.image || null, page: b.page || null, collection: b.collection || null, source: b.source || null,
  };
}

/**
 * Reading-order parser for Word, old Word and text files.
 * tokens: [{ text } | { image }] in document order.
 * Photos are matched to designs: a photo just before a reference, or just after it, belongs to it.
 */
function parseFlow(tokens) {
  const blocks = []; const loose = []; const pending = [];
  let cur = null; let inTerms = false;
  for (const t of tokens) {
    if (t.image) {
      if (cur && !cur.image) cur.image = t.image; else pending.push(t.image);
      continue;
    }
    const text = squash(t.text);
    if (!text) continue;
    const r = refAtStart(text);
    if (r) {
      // a line holding several refs ("EX101   EX102   EX103") opens several blocks in turn
      const many = refsIn(text);
      if (many.length > 1 && many.every((m) => REF_FORMAT.test(m.ref))) {
        for (const m of many) { cur = { ref: m.ref, lines: [], image: pending.shift() || null, page: t.page }; blocks.push(cur); }
        cur = null; inTerms = false;
        continue;
      }
      cur = { ref: r.ref, lines: r.rest ? [r.rest] : [], image: pending.shift() || null, page: t.page };
      blocks.push(cur); inTerms = false;
      continue;
    }
    if (TERMS_HEAD.test(text)) { inTerms = true; cur = null; loose.push(text); continue; }
    if (BULLET.test(text) || inTerms || text.length > 120) { loose.push(text); if (BULLET.test(text)) cur = null; continue; }
    if (cur && cur.lines.length < 12) cur.lines.push(text); else loose.push(text);
  }
  // blocks that opened with a run of refs on one line get the following lines in order (one line each is unknowable) — leave them as-is
  return { items: blocks.map(blockToItem), loose, unusedImages: pending.length };
}

/* ------------------------------------------------------------------ */
/* Table parsing (Excel, CSV, Word tables, tab-separated text, PDFs)   */
/* ------------------------------------------------------------------ */
const ROLE_PATTERNS = [
  ['skip', /^(s\.?\s?no\.?|sr\.?\s?no\.?|serial|sl\.?\s?no\.?|#|no\.?|qty|quantity|stock|total|amount)$/i],
  ['ref', /^(ref(erence)?(\s*(no|number|code|#))?|code|item\s*(code|no\.?|number|#|id)|sku|design\s*(no\.?|number|code|#|id)|model(\s*no\.?)?|art(icle)?(\s*no\.?)?|style\s*(no\.?|code|#)?|product\s*(code|id|no\.?)|cat(alog(ue)?)?\s*no\.?|part\s*no\.?)$/i],
  ['title', /^(name|title|product(\s*name)?|item(\s*name)?|design(\s*name)?|description|product\s*description)$/i],
  ['collection', /^(collection|category|range|series|group|line|type|product\s*type)$/i],
  ['image', /^(image|photo|picture|pic|img|thumbnail)s?$/i],
  ['price', /(price|rate|cost|usd|\$|wholesale|mrp|₹|inr|rs\.?)/i],
  ['size', /^(size|sizes|dimension|dimensions|length|diameter|dia|width|height|measurements?)(\s*\(.*\))?$/i],
  ['finish', /^(finish|metal|plating|colou?r|tone)$/i],
  ['details', /^(details?|description|desc|remarks?|notes?|material|materials|stone|stones|gemstone|weight|moq|min(imum)?\s*(order|qty)|features?|specs?|specification)/i],
];

function headerRole(cell) {
  const s = squash(cell).replace(/[:*]+$/, '');
  if (!s || s.length > 40) return null;
  for (const [role, re] of ROLE_PATTERNS) if (re.test(s)) return role;
  return null;
}

function findHeader(rows) {
  let best = null;
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const roles = rows[i].map(headerRole);
    const set = new Set(roles.filter((r) => r && r !== 'skip'));
    const ok = (set.has('ref') || set.has('title')) && (set.has('price') || set.has('size') || set.has('details') || set.has('ref'));
    if (ok && set.size >= 2 && (!best || set.size > best.score)) best = { index: i, roles, score: set.size };
  }
  return best;
}

function priceColumnInfo(header) {
  const h = squash(header);
  let currency = 'USD';
  if (/₹|inr|\brs\.?\b|rupee/i.test(h)) currency = 'INR';
  else if (/€|eur/i.test(h)) currency = 'EUR';
  else if (/£|gbp/i.test(h)) currency = 'GBP';
  const finish = parseFinish(h);
  return { currency, finish };
}

/**
 * rows: array of arrays of cell values. rowImages: Map(rowIndex → image). meta: { sheet, page }
 * Returns { items, warnings, matched } — matched=false means no heading row was recognised.
 */
function parseTable(rows, { rowImages = new Map(), sheet = null, rowPages = null } = {}) {
  const warnings = [];
  const header = findHeader(rows);
  if (!header) return { items: [], warnings, matched: false };
  const heads = rows[header.index].map((c) => squash(c));
  const col = { ref: -1, title: -1, collection: -1, image: -1, size: -1, finish: -1, price: [], details: [] };
  header.roles.forEach((r, i) => {
    if (!r || r === 'skip') return;
    if (r === 'price' || r === 'details') col[r].push(i);
    else if (col[r] === -1) col[r] = i;
    else if (r === 'title') col.details.push(i); // second "description"-like column → details
  });
  const where = sheet ? `in sheet “${sheet}”` : '';
  const skippedEmpty = []; const skippedNoPrice = []; const badRefs = [];
  const byRef = new Map(); const order = [];
  let seen = 0;
  for (let r = header.index + 1; r < rows.length; r++) {
    const cells = rows[r].map((c) => (typeof c === 'number' ? c : squash(c)));
    if (!cells.some((c) => c !== '' && c !== null && c !== undefined)) continue;
    if (findHeader([rows[r]])) continue; // repeated heading row (e.g. on each printed page)
    seen++;
    const get = (i) => (i >= 0 && i < cells.length ? cells[i] : '');
    const rawRef = get(col.ref);
    const title = squash(get(col.title)) || null;
    const norm = col.ref >= 0 ? normaliseRefCell(rawRef) : null;
    let ref = norm && norm.ref ? norm.ref : null;
    const refNumber = norm && norm.number ? norm.number : null;
    if (col.ref < 0 && title) { const r2 = refAtStart(title); if (r2) ref = r2.ref; }
    const size = squash(get(col.size)) || null;
    const rowFinish = squash(get(col.finish)) || null;
    const prices = [];
    for (const i of col.price) {
      const info = priceColumnInfo(heads[i]);
      const p = parsePrice(get(i), { bareNumberOk: true, columnCurrency: info.currency });
      if (p) prices.push({ ...p, finish: info.finish || (rowFinish ? titleCase(rowFinish) : 'Brass') });
    }
    const details = [];
    for (const i of col.details) {
      const v = squash(get(i));
      if (!v) continue;
      details.push(/^(details?|description|desc|remarks?|notes?)$/i.test(heads[i]) ? v : `${heads[i].replace(/[:*]+$/, '')}: ${v}`);
    }
    if (!ref && !refNumber && !title && !prices.length) { skippedEmpty.push(r + 1); continue; }
    if (!ref && !refNumber && !prices.length && !rowImages.get(r)) { skippedNoPrice.push(r + 1); continue; }
    if (squash(rawRef) && !ref && !refNumber) badRefs.push(`“${squash(rawRef)}”`);
    const key = ref || (refNumber ? `#${refNumber}` : `__row${r}`);
    let e = byRef.get(key);
    if (!e) {
      e = { ref, refNumber, title, rows: [], details: [], image: null, collection: squash(get(col.collection)) || sheet || null, page: rowPages ? rowPages[r] : null, rowNo: r + 1 };
      byRef.set(key, e); order.push(key);
    } else if (!e.title && title) e.title = title;
    e.rows.push({ size, prices, finish: rowFinish });
    for (const d of details) if (!e.details.includes(d)) e.details.push(d);
    if (!e.image && rowImages.get(r)) e.image = rowImages.get(r);
  }
  if (skippedEmpty.length) warnings.push(`Skipped row${skippedEmpty.length > 1 ? 's' : ''} ${summarise(skippedEmpty)}${where ? ' ' + where : ''}: no reference, name or price.`);
  if (skippedNoPrice.length) warnings.push(`Skipped row${skippedNoPrice.length > 1 ? 's' : ''} ${summarise(skippedNoPrice)}${where ? ' ' + where : ''}: no valid reference and no price.`);
  if (badRefs.length) warnings.push(`${badRefs.length === 1 ? 'Reference' : 'References'} ${summarise(badRefs)}${where ? ' ' + where : ''} ${badRefs.length === 1 ? 'isn’t' : 'aren’t'} in the usual format (letters then numbers, like EX101), so new references were given.`);
  const items = order.map((k) => {
    const e = byRef.get(k);
    const usd = e.rows.flatMap((x) => x.prices.filter((p) => p.currency === 'USD'));
    const nonUsd = e.rows.flatMap((x) => x.prices.filter((p) => p.currency !== 'USD'));
    const totalPrices = e.rows.reduce((n, x) => n + x.prices.length, 0);
    let variants = []; const details = [...e.details];
    if (totalPrices > 1 || (e.rows.length > 1)) {
      for (const x of e.rows) for (const p of x.prices) variants.push({ size: x.size || 'One size', finish: p.finish, price: p.currency === 'USD' ? money(p.value) : `${p.currency} ${p.value}` });
      if (!variants.length) variants = [];
    } else {
      const x = e.rows[0];
      if (x.size) details.unshift(`SIZE - ${x.size}`);
      if (x.finish && !x.prices.length) details.push(`FINISH - ${x.finish}`);
      for (const p of x.prices) details.push(p.currency === 'USD' ? `PRICE${p.finish && p.finish !== 'Brass' ? ' ' + p.finish.toUpperCase() : ''} - ${money(p.value)}` : `PRICE - ${p.currency} ${p.value}`);
    }
    return {
      ref: e.ref, ref_number: e.refNumber, title: e.title, details: details.slice(0, 12), variants,
      price_from: usd.length ? Math.min(...usd.map((p) => p.value)) : null,
      currency_note: !usd.length && nonUsd.length ? nonUsd[0].currency : null,
      image: e.image, page: e.page, collection: e.collection, source: `row ${e.rowNo}`,
    };
  });
  if (!seen) warnings.push(sheet ? `Sheet “${sheet}” has a heading row but no designs under it.` : 'The table has a heading row but no designs under it.');
  return { items, warnings, matched: true };
}

/* ------------------------------------------------------------------ */
/* CSV / text                                                          */
/* ------------------------------------------------------------------ */
function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) { const b = Buffer.from(buf.subarray(2)); b.swap16(); return b.toString('utf16le'); }
  let s = buf.toString('utf8');
  if (s.includes('�')) s = buf.toString('latin1'); // Excel on Windows often saves CSV as Windows-1252
  return s.replace(/^﻿/, '');
}

function parseCsv(text) {
  const firstLines = text.split(/\r?\n/).slice(0, 10).join('\n');
  const delims = [',', ';', '\t', '|'];
  const delim = delims.map((d) => [d, (firstLines.match(new RegExp(d === '|' ? '\\|' : d, 'g')) || []).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = []; let row = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
    } else if (ch === '"' && cell === '') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
    if (rows.length > LIMITS.maxItems * 2) break;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

async function extractCsv(abs) {
  const text = decodeText(fs.readFileSync(abs));
  if (!text.trim()) throw new ImportError('The file has no content.', 'EMPTY');
  const rows = parseCsv(text);
  const t = parseTable(rows);
  if (!t.matched) throw new ImportError('We couldn’t find the column headings. The first row should name the columns, for example: Ref, Name, Size, Price.', 'NO_HEADER');
  return { items: t.items, warnings: t.warnings, terms: [], meta: { rows: rows.length } };
}

function extractFromLines(lines, { photosUnsupported = false } = {}) {
  const warnings = [];
  // tab-separated tables (old Word tables come out like this)
  const tabbed = lines.filter((l) => l.includes('\t'));
  if (tabbed.length >= 2) {
    const t = parseTable(tabbed.map((l) => l.split('\t')));
    if (t.matched && t.items.length) {
      const flow = parseFlow(lines.filter((l) => !l.includes('\t')).map((text) => ({ text })));
      return { items: t.items, warnings: [...t.warnings, ...warnings], terms: termsFrom(flow.loose) };
    }
  }
  const flow = parseFlow(lines.map((text) => ({ text: text.replace(/\t+/g, '   ') })));
  if (photosUnsupported && flow.items.length) warnings.push('Photos can’t be read from old Word (.doc) files. To import photos too, open the file in Word, save it as .docx and upload that instead.');
  return { items: flow.items, warnings, terms: termsFrom(flow.loose) };
}

async function extractTxt(abs) {
  const text = decodeText(fs.readFileSync(abs));
  if (!text.trim()) throw new ImportError('The file has no content.', 'EMPTY');
  return extractFromLines(text.split(/\r?\n/));
}

async function extractDoc(abs) {
  const WordExtractor = require('word-extractor');
  let doc;
  try { doc = await new WordExtractor().extract(abs); } catch (e) {
    if (/encrypt|password/i.test(e.message)) throw new ImportError('This Word file is password-protected. Remove the password in Word and upload again.', 'PROTECTED');
    throw new ImportError('This old Word (.doc) file couldn’t be read. Open it in Word, save it as a Word Document (.docx) and upload that.', 'CORRUPT');
  }
  const body = String(doc.getBody() || '');
  if (!body.trim()) throw new ImportError('This Word file has no readable text.', 'EMPTY');
  return extractFromLines(body.split(/\r?\n/), { photosUnsupported: true });
}

function termsFrom(lines) {
  const out = [];
  let on = false;
  for (const l of lines) {
    const s = squash(l);
    if (TERMS_HEAD.test(s)) { on = true; const rest = s.replace(TERMS_HEAD, '').replace(/^[.:\s]+/, ''); if (rest.length > 6) out.push(rest); continue; }
    if (on || BULLET.test(s) || /minimum (quantity|order)|payment|shipping|non.?allergic|custom design/i.test(s)) {
      for (const part of s.split(/\s*[•●▪]\s*/)) {
        const t = cleanTerm(part);
        if (t.length > 6 && !SOCIAL.test(t) && !TERMS_HEAD.test(t) && !out.includes(t)) out.push(t);
      }
    }
  }
  return out.slice(0, 20).map((t) => t.slice(0, 300));
}

/* ------------------------------------------------------------------ */
/* Excel                                                               */
/* ------------------------------------------------------------------ */
function cellText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return v;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if ('result' in v) return cellText(v.result);
    if ('text' in v) return cellText(v.text);
    if (v.error) return '';
    return '';
  }
  return String(v);
}

/**
 * Reads photos straight from the workbook’s drawing parts: Map(sheetName → Map(row0 → {buffer})).
 * Done by hand because spreadsheet apps write these parts in slightly different ways.
 */
async function xlsxImages(zip) {
  const P = path.posix;
  const read = async (p) => { const f = zip.file(p); return f ? f.async('string') : null; };
  const resolve = (fromFile, target) => (target.startsWith('/') ? target.slice(1) : P.normalize(P.join(P.dirname(fromFile), target)));
  const rels = async (file) => {
    const x = await read(P.join(P.dirname(file), '_rels', `${P.basename(file)}.rels`));
    const map = new Map();
    if (x) for (const m of x.matchAll(/<Relationship\b[^>]*>/g)) {
      const id = (m[0].match(/\bId="([^"]+)"/) || [])[1]; const target = (m[0].match(/\bTarget="([^"]+)"/) || [])[1]; const type = (m[0].match(/\bType="([^"]+)"/) || [])[1] || '';
      if (id && target) map.set(id, { target: resolve(file, target), type });
    }
    return map;
  };
  const out = new Map();
  const wbXml = await read('xl/workbook.xml');
  if (!wbXml) return out;
  const wbRels = await rels('xl/workbook.xml');
  for (const m of wbXml.matchAll(/<(?:\w+:)?sheet\b[^>]*>/g)) {
    const name = (m[0].match(/\bname="([^"]+)"/) || [])[1];
    const rid = (m[0].match(/\br:id="([^"]+)"/) || m[0].match(/\bid="([^"]+)"/) || [])[1];
    const sheetFile = wbRels.get(rid)?.target;
    if (!name || !sheetFile) continue;
    const sRels = await rels(sheetFile);
    const rows = new Map();
    for (const [, rel] of sRels) {
      if (!/\/drawing$/.test(rel.type)) continue;
      const dXml = await read(rel.target);
      if (!dXml) continue;
      const dRels = await rels(rel.target);
      for (const a of dXml.matchAll(/<(?:\w+:)?(?:twoCellAnchor|oneCellAnchor)\b[\s\S]*?<\/(?:\w+:)?(?:twoCellAnchor|oneCellAnchor)>/g)) {
        const row = (a[0].match(/<(?:\w+:)?from>[\s\S]*?<(?:\w+:)?row>(\d+)</) || [])[1];
        const embed = (a[0].match(/r:embed="([^"]+)"/) || [])[1];
        const media = embed && dRels.get(embed);
        if (row === undefined || !media || rows.has(+row)) continue;
        const f = zip.file(media.target);
        if (f) rows.set(+row, { buffer: await f.async('nodebuffer') });
      }
    }
    out.set(decodeXml(name), rows);
  }
  return out;
}
const decodeXml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

async function extractXlsx(abs) {
  const ExcelJS = require('exceljs');
  const JSZip = require('jszip');
  const raw = fs.readFileSync(abs);
  const zip = await JSZip.loadAsync(raw);
  let photos = new Map();
  try { photos = await xlsxImages(zip); } catch (_) { /* photos are a bonus; carry on without them */ }
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(raw); } catch (e) {
    // Some apps write drawings in a way the cell reader trips over: retry with drawings removed (photos were read above).
    try {
      for (const name of Object.keys(zip.files)) {
        if (/^xl\/worksheets\/sheet[^/]*\.xml$/.test(name)) zip.file(name, (await zip.file(name).async('string')).replace(/<(?:\w+:)?(?:drawing|legacyDrawing)\b[^>]*\/>/g, ''));
        if (/^xl\/worksheets\/_rels\/[^/]+\.rels$/.test(name)) zip.file(name, (await zip.file(name).async('string')).replace(/<Relationship\b[^>]*\/(?:drawing|vmlDrawing)"[^>]*\/>/g, ''));
        if (/^xl\/drawings\//.test(name)) zip.remove(name);
      }
      await wb.xlsx.load(await zip.generateAsync({ type: 'nodebuffer' }));
    } catch (_) {
      throw new ImportError('This Excel file couldn’t be opened. It may be damaged or password-protected. Open it in Excel, remove any password, save it again and upload.', 'CORRUPT');
    }
  }
  const items = []; const warnings = []; const terms = [];
  const sheets = wb.worksheets.filter((ws) => ws.state !== 'hidden' && ws.state !== 'veryHidden' && ws.actualRowCount > 0);
  if (!sheets.length) throw new ImportError('This Excel file has no data in it.', 'EMPTY');
  let matchedAny = false;
  for (const ws of sheets) {
    const rows = [];
    ws.eachRow({ includeEmpty: true }, (row, n) => {
      const vals = []; for (let c = 1; c <= Math.min(row.cellCount, 60); c++) vals.push(cellText(row.getCell(c).value));
      rows[n - 1] = vals;
    });
    for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
    const rowImages = photos.get(ws.name) || new Map();
    const t = parseTable(rows, { rowImages, sheet: sheets.length > 1 ? ws.name : null });
    if (!t.matched) {
      if (rows.some((r) => r.some((c) => c !== ''))) warnings.push(`Sheet “${ws.name}” was skipped — no heading row (Ref, Name, Price…) was found.`);
      continue;
    }
    matchedAny = true;
    items.push(...t.items); warnings.push(...t.warnings);
    // free text under/next to the table, e.g. a "Terms" block
    terms.push(...termsFrom(rows.map((r) => r.filter((c) => typeof c === 'string' && c.length > 20).join(' ')).filter(Boolean)));
  }
  if (!matchedAny) throw new ImportError('We couldn’t find the column headings in any sheet. Put a heading row above your designs, for example: Ref, Name, Size, Price.', 'NO_HEADER');
  return { items, warnings, terms };
}

/* ------------------------------------------------------------------ */
/* Word (.docx)                                                        */
/* ------------------------------------------------------------------ */
/** Tiny HTML reader for mammoth’s simple, well-formed output. */
function parseHtml(html) {
  const root = { tag: 'root', children: [] }; const stack = [root];
  const re = /<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/gi;
  let m;
  const VOID = new Set(['img', 'br', 'hr']);
  const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  while ((m = re.exec(html))) {
    const top = stack[stack.length - 1];
    if (m[4] !== undefined) { top.children.push({ text: decode(m[4]) }); continue; }
    const tag = m[2].toLowerCase();
    if (m[1]) { for (let i = stack.length - 1; i > 0; i--) if (stack[i].tag === tag) { stack.length = i; break; } continue; }
    const node = { tag, attrs: m[3], children: [] };
    top.children.push(node);
    if (!VOID.has(tag) && !/\/\s*$/.test(m[3])) stack.push(node);
  }
  return root;
}
const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li']);

/** Flattens a node into reading-order tokens: text lines and photos. */
function flatten(node, images, out = []) {
  let line = '';
  const flush = () => { if (squash(line)) out.push({ text: line }); line = ''; };
  const walk = (n) => {
    if (n.text !== undefined) { line += n.text; return; }
    if (n.tag === 'img') { const s = (n.attrs.match(/src="img:(\d+)"/) || [])[1]; flush(); if (s !== undefined && images[+s]) out.push({ image: images[+s] }); return; }
    if (n.tag === 'br') { flush(); return; }
    if (n.tag === 'table') { flush(); flattenTable(n, images, out); return; }
    const block = BLOCK_TAGS.has(n.tag) || n.tag === 'td' || n.tag === 'th' || n.tag === 'tr';
    if (block) flush();
    n.children.forEach(walk);
    if (block) flush();
  };
  node.children.forEach(walk);
  flush();
  return out;
}
function tableRows(table) {
  const rows = [];
  const walk = (n) => { if (n.tag === 'tr') rows.push(n.children.filter((c) => c.tag === 'td' || c.tag === 'th')); else (n.children || []).forEach(walk); };
  table.children.forEach(walk);
  return rows;
}
function flattenTable(table, images, out) {
  for (const row of tableRows(table)) for (const cell of row) flatten(cell, images, out);
}

async function extractDocx(abs) {
  const mammoth = require('mammoth');
  const images = [];
  let html;
  try {
    const res = await mammoth.convertToHtml({ path: abs }, {
      convertImage: mammoth.images.imgElement(async (img) => {
        try {
          const buffer = await img.read();
          images.push({ buffer: Buffer.from(buffer), contentType: img.contentType });
          return { src: `img:${images.length - 1}` };
        } catch (_) { return { src: '' }; }
      }),
    });
    html = res.value;
  } catch (e) {
    throw new ImportError('This Word file couldn’t be opened. It may be damaged. Open it in Word, save it again and upload the new copy.', 'CORRUPT');
  }
  const root = parseHtml(html);
  const items = []; const warnings = []; const flowTokens = [];
  // Tables that have a heading row (Ref / Name / Price …) are read as tables, everything else in reading order.
  const walkTop = (nodes) => {
    for (const n of nodes) {
      if (n.tag === 'table') {
        const rows = tableRows(n);
        const textRows = rows.map((cells) => cells.map((c) => flatten(c, images).filter((t) => t.text).map((t) => t.text).join(' ')));
        const header = findHeader(textRows);
        if (header) {
          const rowImages = new Map();
          rows.forEach((cells, i) => { const imgTok = cells.flatMap((c) => flatten(c, images)).find((t) => t.image); if (imgTok) rowImages.set(i, imgTok.image); });
          const t = parseTable(textRows, { rowImages });
          items.push(...t.items); warnings.push(...t.warnings);
          continue;
        }
        flattenTable(n, images, flowTokens);
      } else if (n.tag) flatten({ children: [n] }, images, flowTokens);
      else if (squash(n.text)) flowTokens.push({ text: n.text });
    }
  };
  walkTop(root.children);
  const flow = parseFlow(flowTokens);
  items.push(...flow.items);
  if (!items.length && !squash(flowTokens.filter((t) => t.text).map((t) => t.text).join(' '))) {
    throw new ImportError(images.length ? 'This Word file only contains pictures, with no text we can read (reference numbers and prices must be typed text, not part of an image).' : 'This Word file is empty.', images.length ? 'NO_TEXT' : 'EMPTY');
  }
  return { items, warnings, terms: termsFrom(flow.loose), meta: { images: images.length } };
}

/* ------------------------------------------------------------------ */
/* PDF                                                                 */
/* ------------------------------------------------------------------ */
let pdfjsPromise = null;
function pdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}
const PDFJS_DIR = path.dirname(require.resolve('pdfjs-dist/package.json'));

const mul = (m1, m2) => [m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1], m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3], m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5]];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/**
 * Lists the photos drawn on a page with their visible position (top-down coordinates).
 * Design tools (Keynote, Canva, InDesign) often place a large photo and crop it with a clipping frame,
 * so the visible area is the photo box cut down to the current clip, not the full photo size.
 */
async function pageImages(page, OPS, pageH) {
  const ops = await page.getOperatorList();
  const out = [];
  const cut = (a, b) => (!a ? b : !b ? a : { x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });
  const boxOf = (m, x0, y0, x1, y1) => {
    const pts = [apply(m, x0, y0), apply(m, x1, y0), apply(m, x0, y1), apply(m, x1, y1)];
    const xs = pts.map((p) => p[0]); const ys = pts.map((p) => pageH - p[1]);
    return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
  };
  let ctm = [1, 0, 0, 1, 0, 0]; let clip = null; let pathBox = null; const stack = [];
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i]; const a = ops.argsArray[i];
    if (fn === OPS.save) stack.push({ ctm, clip });
    else if (fn === OPS.restore) { const st = stack.pop(); if (st) ({ ctm, clip } = st); }
    else if (fn === OPS.transform) ctm = mul(ctm, a);
    else if (fn === OPS.paintFormXObjectBegin) { stack.push({ ctm, clip }); if (Array.isArray(a[0]) && a[0].length === 6) ctm = mul(ctm, a[0]); }
    else if (fn === OPS.paintFormXObjectEnd) { const st = stack.pop(); if (st) ({ ctm, clip } = st); }
    else if (fn === OPS.constructPath) {
      const mm = a && a[2];
      pathBox = mm && mm.length >= 4 && Number.isFinite(mm[0]) && Number.isFinite(mm[2]) ? boxOf(ctm, mm[0], mm[1], mm[2], mm[3]) : null;
    } else if (fn === OPS.clip || fn === OPS.eoClip) { if (pathBox) clip = cut(clip, pathBox); }
    else if (fn === OPS.endPath) pathBox = null;
    else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
      const full = boxOf(ctm, 0, 0, 1, 1);
      const box = cut(full, clip);
      if (box.x1 - box.x0 < 1 || box.y1 - box.y0 < 1) continue; // fully cropped away
      // crop only for photos drawn upright (no rotation or mirroring)
      const upright = Math.abs(ctm[1]) < 1e-6 && Math.abs(ctm[2]) < 1e-6 && ctm[0] > 0 && ctm[3] > 0;
      out.push({ ...box, full: upright ? full : null, w: box.x1 - box.x0, h: box.y1 - box.y0, ref: fn === OPS.paintImageXObject ? a[0] : null, inline: fn === OPS.paintInlineImageXObject ? a[0] : null, pw: a[1], ph: a[2] });
    }
  }
  return out;
}

function getObj(page, id) {
  const store = String(id).startsWith('g_') ? page.commonObjs : page.objs;
  return new Promise((resolve) => {
    try {
      if (store.has && store.has(id)) return resolve(store.get(id));
      store.get(id, (v) => resolve(v));
      setTimeout(() => resolve(null), 10000);
    } catch (_) { resolve(null); }
  });
}

/** Pixel rectangle of the visible (cropped) part of a photo, or null when the whole photo is visible. */
function visibleCrop(photo, pw, ph) {
  const f = photo.full;
  if (!f || !pw || !ph) return null;
  const fw = f.x1 - f.x0; const fh = f.y1 - f.y0;
  if (fw <= 0 || fh <= 0) return null;
  const left = Math.max(0, Math.floor(((photo.x0 - f.x0) / fw) * pw));
  const top = Math.max(0, Math.floor(((photo.y0 - f.y0) / fh) * ph));
  const width = Math.min(pw - left, Math.ceil((photo.w / fw) * pw));
  const height = Math.min(ph - top, Math.ceil((photo.h / fh) * ph));
  if (width < 20 || height < 20) return null;
  if (width >= pw * 0.98 && height >= ph * 0.98) return null; // not cropped
  return { left, top, width, height };
}

/** Converts pdf.js raw pixel data to a JPEG buffer, cut down to the visible area when the PDF crops the photo. */
async function rawToJpeg(img, photo) {
  const sharp = require('sharp');
  if (!img) return null;
  if (img.bitmap) return null; // only happens in browsers
  const { width, height, kind, data } = img;
  if (!width || !height || !data || width * height > LIMITS.maxImagePixels) return null;
  let channels; let buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (kind === 1) { // 1 bit per pixel, packed
    const stride = Math.ceil(width / 8); const g = Buffer.alloc(width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) g[y * width + x] = (buf[y * stride + (x >> 3)] >> (7 - (x & 7))) & 1 ? 255 : 0;
    buf = g; channels = 1;
  } else if (kind === 2) channels = 3;
  else if (kind === 3) channels = 4;
  else return null;
  if (buf.length < width * height * channels) return null;
  let pipe = sharp(buf, { raw: { width, height, channels } });
  const crop = photo ? visibleCrop(photo, width, height) : null;
  if (crop) pipe = sharp(await pipe.extract(crop).png({ compressionLevel: 0 }).toBuffer());
  return pipe.flatten({ background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer();
}

function rectGap(a, b) {
  const dx = Math.max(0, a.x0 - b.x1, b.x0 - a.x1);
  const dy = Math.max(0, a.y0 - b.y1, b.y0 - a.y1);
  return { dx, dy };
}

/** Groups pdf.js text pieces into line segments (pieces far apart on the same line stay separate). */
function segmentsFromText(items, pageH) {
  const pieces = items.filter((it) => it.str && it.str.trim()).map((it) => {
    const h = Math.abs(it.height || Math.hypot(it.transform[2], it.transform[3])) || 8;
    const x = it.transform[4]; const base = pageH - it.transform[5];
    return { str: it.str, x0: x, x1: x + (it.width || it.str.length * h * 0.5), y0: base - h, y1: base, h };
  }).sort((a, b) => a.y1 - b.y1 || a.x0 - b.x0);
  const lines = [];
  for (const p of pieces) {
    const line = lines.find((l) => Math.abs(l.y1 - p.y1) <= Math.max(2, 0.45 * Math.min(l.h, p.h)));
    if (line) line.pieces.push(p); else lines.push({ y1: p.y1, h: p.h, pieces: [p] });
  }
  const segs = [];
  for (const l of lines) {
    l.pieces.sort((a, b) => a.x0 - b.x0);
    let cur = null;
    for (const p of l.pieces) {
      if (cur && p.x0 - cur.x1 <= Math.max(2.2 * p.h, 14)) {
        cur.text += (p.x0 - cur.x1 > 0.15 * p.h && !/\s$/.test(cur.text) ? (p.x0 - cur.x1 > 1.2 * p.h ? '   ' : ' ') : '') + p.str;
        cur.x1 = Math.max(cur.x1, p.x1); cur.y0 = Math.min(cur.y0, p.y0); cur.y1 = Math.max(cur.y1, p.y1); cur.h = Math.max(cur.h, p.h);
      } else { cur = { text: p.str, x0: p.x0, x1: p.x1, y0: p.y0, y1: p.y1, h: p.h }; segs.push(cur); }
    }
  }
  return segs.map((s) => ({ ...s, text: s.text.replace(/\s+$/, '') }));
}

/**
 * Lays out one page: finds reference numbers, attaches nearby text to them (preferring text
 * below a reference, as in a photo-and-caption catalog), then matches each photo to a design.
 */
function layoutPage(segs, imgs, pageNo, pageW, pageH) {
  // Watermarks: the same non-price text printed 3+ times on one page (a shop name or phone on every photo),
  // and bare phone numbers. They aren't captions, and attaching them to a design pulls its text box over
  // the neighbouring photo, which breaks photo matching.
  const count = new Map();
  for (const sg of segs) { const k = squash(sg.text).toLowerCase(); count.set(k, (count.get(k) || 0) + 1); }
  segs = segs.filter((sg) => {
    const t = squash(sg.text);
    if (refAtStart(t) || parsePrice(t)) return true;
    return !(isNoise(t) || count.get(t.toLowerCase()) >= 3);
  });
  // split a segment that holds several refs side by side ("EX101    EX102")
  const expanded = [];
  for (const s of segs) {
    const refs = refsIn(s.text);
    if (refs.length > 1 && refAtStart(s.text)) {
      const per = (s.x1 - s.x0) / Math.max(1, s.text.length);
      refs.forEach((r, i) => {
        const end = i + 1 < refs.length ? refs[i + 1].index : s.text.length;
        expanded.push({ ...s, text: s.text.slice(r.index, end).trim(), x0: s.x0 + r.index * per, x1: s.x0 + end * per });
      });
    } else expanded.push(s);
  }
  const refSegs = []; const other = [];
  for (const s of expanded) { const r = refAtStart(s.text); if (r) refSegs.push({ ...s, ref: r.ref, rest: r.rest }); else other.push(s); }
  // reading order: designs in the same row (captions a few points apart vertically) go left to right
  refSegs.sort((a, b) => a.y0 - b.y0);
  let rowTop = null; let row = 0;
  for (const r of refSegs) { if (rowTop === null || r.y0 - rowTop > Math.max(3 * r.h, 30)) { rowTop = r.y0; row++; } r.row = row; }
  refSegs.sort((a, b) => a.row - b.row || a.x0 - b.x0);
  const blocks = refSegs.map((r) => ({ ref: r.ref, page: pageNo, lines: r.rest ? [{ text: r.rest, y: r.y0 }] : [], box: { x0: r.x0, x1: r.x1, y0: r.y0, y1: r.y1 }, anchor: r }));
  const loose = [];
  for (const s of other) {
    let best = null;
    for (const b of blocks) {
      const r = b.anchor;
      const dx = Math.abs(s.x0 - r.x0);
      const dy = s.y0 - r.y0;
      if (dx > Math.max(0.3 * pageW, 120)) continue;
      let cost;
      if (dy >= -0.6 * r.h) { if (dy > 9 * r.h + 40) continue; cost = dx + dy; } // below (or same line)
      else { if (-dy > 3 * r.h + 10) continue; cost = dx + 3 * -dy; } // above, discouraged
      if (s.x0 > r.x0 + 4 * r.h && Math.abs(dy) < r.h) cost += 10; // same line, to the right: fine but weaker
      if (!best || cost < best.cost) best = { b, cost };
    }
    if (best && !TERMS_HEAD.test(s.text.trim()) && !BULLET.test(s.text.trim())) {
      best.b.lines.push({ text: s.text, y: s.y0, x: s.x0 });
      const bx = best.b.box; bx.x0 = Math.min(bx.x0, s.x0); bx.x1 = Math.max(bx.x1, s.x1); bx.y0 = Math.min(bx.y0, s.y0); bx.y1 = Math.max(bx.y1, s.y1);
    } else loose.push(s.text);
  }
  // photos: ignore tiny logos/icons and full-page backgrounds
  const photos = imgs.filter((im) => im.w >= 25 && im.h >= 25 && (im.pw || 999) >= 40 && (im.ph || 999) >= 40 && im.w * im.h < 0.6 * pageW * pageH);
  // A catalog page normally follows one layout. Try each (photo above the text, below it, or beside it)
  // and keep whichever pairs up the most photos with the least distance.
  const match = (layout) => {
    const pairs = [];
    photos.forEach((im, pi) => blocks.forEach((b, bi) => {
      const { dx, dy } = rectGap(im, b.box);
      const above = im.y1 <= b.box.y0 + 4; const below = im.y0 >= b.box.y1 - 4;
      const hOverlap = Math.min(im.x1, b.box.x1) - Math.max(im.x0, b.box.x0) > -0.25 * im.w;
      let cost;
      if (!above && !below) cost = dx * (layout === 'side' ? 1 : 1.2) + 5;
      else if (hOverlap && ((above && layout === 'above') || (below && layout === 'below'))) cost = dy + dx;
      else if (hOverlap) cost = dy * 2.5 + 20 + dx;
      else cost = (dx + dy) * 3 + 60;
      if (cost <= Math.max(140, 0.6 * Math.max(im.w, im.h))) pairs.push({ pi, bi, cost });
    }));
    pairs.sort((a, b) => a.cost - b.cost);
    const usedP = new Set(); const usedB = new Set(); const chosen = []; let total = 0;
    for (const p of pairs) {
      if (usedP.has(p.pi) || usedB.has(p.bi)) continue;
      usedP.add(p.pi); usedB.add(p.bi); chosen.push(p); total += p.cost;
    }
    return { chosen, total };
  };
  const best = ['above', 'below', 'side'].map(match).sort((a, b) => b.chosen.length - a.chosen.length || a.total - b.total)[0];
  for (const p of best.chosen) blocks[p.bi].photo = photos[p.pi];
  for (const b of blocks) b.lines.sort((a, c) => a.y - c.y || (a.x || 0) - (c.x || 0));
  return { blocks, loose, unmatchedPhotos: photos.length - best.chosen.length, photoCount: photos.length };
}

async function extractPdf(abs) {
  const lib = await pdfjs();
  const data = new Uint8Array(fs.readFileSync(abs));
  let doc;
  try {
    doc = await lib.getDocument({
      data, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0,
      isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
      standardFontDataUrl: path.join(PDFJS_DIR, 'standard_fonts') + path.sep,
      cMapUrl: path.join(PDFJS_DIR, 'cmaps') + path.sep, cMapPacked: true,
    }).promise;
  } catch (e) {
    if (e && e.name === 'PasswordException') throw new ImportError('This PDF is password-protected. Save a copy without a password (or “Print to PDF”) and upload that.', 'PROTECTED');
    if (e && /Invalid PDF|InvalidPDF|FormatError/i.test(`${e.name} ${e.message}`)) throw new ImportError('This PDF is damaged and can’t be read. Export or save it as PDF again and upload the new file.', 'CORRUPT');
    throw new ImportError('This PDF couldn’t be opened. Export or save it as PDF again and upload the new file.', 'CORRUPT');
  }
  try {
    if (doc.numPages > LIMITS.maxPages) throw new ImportError(`This PDF has ${doc.numPages} pages. The limit is ${LIMITS.maxPages} per upload — please split it into smaller catalogs.`, 'TOO_LARGE');
    const items = []; const warnings = []; const loose = []; const tableRows = []; const tableRowPages = []; const tableRowImgs = [];
    let textChars = 0; let photoCount = 0; let unmatched = 0; let pagesWithOnlyImages = 0;
    for (let n = 1; n <= doc.numPages; n++) {
      let page;
      try { page = await doc.getPage(n); } catch (_) { warnings.push(`Page ${n} couldn’t be read and was skipped.`); continue; }
      try {
        const vp = page.getViewport({ scale: 1 });
        const tc = await page.getTextContent();
        const segs = segmentsFromText(tc.items, vp.height);
        textChars += segs.reduce((k, s) => k + s.text.replace(/\s/g, '').length, 0);
        let imgs = [];
        try { imgs = await pageImages(page, lib.OPS, vp.height); } catch (_) { warnings.push(`Photos on page ${n} couldn’t be read.`); }
        if (!segs.length && imgs.length) pagesWithOnlyImages++;
        const lay = layoutPage(segs, imgs, n, vp.width, vp.height);
        photoCount += lay.photoCount;
        if (lay.blocks.length) unmatched += lay.unmatchedPhotos; // photos on cover/intro pages (no design codes) aren't designs
        for (const b of lay.blocks) {
          let image = null;
          if (b.photo) {
            const obj = b.photo.inline || (b.photo.ref ? await getObj(page, b.photo.ref) : null);
            try { const buf = await rawToJpeg(obj, b.photo); if (buf) image = { buffer: buf }; } catch (_) { /* unreadable photo */ }
            if (!image) warnings.push(`The photo for ${b.ref} (page ${n}) couldn’t be read.`);
          }
          items.push(blockToItem({ ref: b.ref, lines: b.lines.map((l) => l.text), image, page: n, source: `page ${n}` }));
        }
        loose.push(...lay.loose);
        // keep a row-by-row copy in case this PDF is a price-list table instead of a photo catalog
        const byLine = new Map();
        for (const s of segs) { const k = Math.round(s.y1 / 3); if (!byLine.has(k)) byLine.set(k, []); byLine.get(k).push(s); }
        for (const [, ss] of [...byLine.entries()].sort((a, b) => a[0] - b[0])) {
          ss.sort((a, b) => a.x0 - b.x0);
          tableRows.push(ss.map((s) => s.text)); tableRowPages.push(n);
          tableRowImgs.push({ page, imgs, y0: Math.min(...ss.map((s) => s.y0)), y1: Math.max(...ss.map((s) => s.y1)) });
        }
      } finally { page.cleanup(); }
      if (items.length > LIMITS.maxItems) throw new ImportError(`This file has more than ${LIMITS.maxItems} designs. Please split it into smaller catalogs.`, 'TOO_LARGE');
    }
    if (textChars < 20) {
      if (photoCount || pagesWithOnlyImages) throw new ImportError('This PDF is made of scanned pictures, so the reference numbers and prices can’t be read as text. Please upload the original file the catalog was made from (for example the Word, Excel or Canva/PDF export with real text).', 'NO_TEXT');
      throw new ImportError('This PDF has no readable text.', 'NO_TEXT');
    }
    // Price-list style PDF (a table with Code / Name / Price columns)?
    const t = parseTable(tableRows, { rowPages: tableRowPages });
    if (t.matched && t.items.length > items.length) {
      warnings.push('This PDF was read as a price-list table.');
      return { items: t.items, warnings: [...warnings, ...t.warnings], terms: termsFrom(loose), meta: { pages: doc.numPages, photos: 0 } };
    }
    if (unmatched > 0 && items.length) warnings.push(`${unmatched} photo${unmatched === 1 ? '' : 's'} in the PDF couldn’t be matched to a reference number and ${unmatched === 1 ? 'was' : 'were'} not imported.`);
    return { items, warnings, terms: termsFrom(loose), meta: { pages: doc.numPages, photos: photoCount } };
  } finally {
    try { await doc.destroy(); } catch (_) { /* ignore */ }
  }
}

/* ------------------------------------------------------------------ */
const EXTRACTORS = { pdf: extractPdf, docx: extractDocx, doc: extractDoc, xlsx: extractXlsx, csv: extractCsv, txt: extractTxt };

/**
 * Main entry: returns { items, warnings, terms, meta }.
 * items: [{ ref|null, title, details[], variants[], price_from, currency_note, image:{buffer}|null, page, collection, source }]
 */
/**
 * A reference can appear twice in one file, e.g. in a "new items" list near the front and again on its
 * own page with photo and price. Keep one design per reference: the most complete copy, filling in a
 * missing photo, price or details from the other copy.
 */
function mergeDuplicates(items) {
  const score = (i) => (i.image ? 4 : 0) + (i.price_from != null ? 2 : 0) + (i.variants?.length ? 1 : 0) + Math.min(i.details?.length || 0, 3) * 0.1;
  const byRef = new Map(); const out = [];
  for (const it of items) {
    if (!it.ref) { out.push(it); continue; }
    const prev = byRef.get(it.ref);
    if (!prev) { byRef.set(it.ref, it); out.push(it); continue; }
    const [keep, other] = score(it) > score(prev) ? [it, prev] : [prev, it];
    if (!keep.image && other.image) keep.image = other.image;
    if (keep.price_from == null && other.price_from != null) { keep.price_from = other.price_from; keep.currency_note = null; }
    if (!keep.variants?.length && other.variants?.length) keep.variants = other.variants;
    if (!keep.details?.length && other.details?.length) keep.details = other.details;
    // the complete copy decides the position, so designs listed early (e.g. in a "new items" list) keep their normal place
    if (keep !== prev) { out[out.indexOf(prev)] = null; out.push(keep); byRef.set(it.ref, keep); }
  }
  return out.filter(Boolean);
}

async function extractCatalog(abs, type) {
  const fn = EXTRACTORS[type];
  if (!fn) throw new ImportError('This file type isn’t supported.', 'BAD_TYPE');
  const res = await fn(abs);
  res.items = mergeDuplicates(res.items || []);
  res.meta = res.meta || {};
  res.warnings = res.warnings || [];
  res.terms = res.terms || [];
  if (res.items.length > LIMITS.maxItems) throw new ImportError(`This file has more than ${LIMITS.maxItems} designs. Please split it into smaller catalogs.`, 'TOO_LARGE');
  return res;
}

module.exports = {
  ImportError, detectType, extractCatalog, ACCEPT_EXTS, TYPE_LABEL, REF_FORMAT,
  // exported for tests
  _internal: { refAtStart, parsePrice, parseSize, parseTable, parseFlow, parseCsv, normaliseRefCell, termsFrom, blockToItem },
};
