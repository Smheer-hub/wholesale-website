(function () {
  'use strict';
  var form = document.getElementById('apply-form');
  if (!form) return;

  var MAX_MB = parseInt(form.getAttribute('data-max-mb'), 10) || 8;
  var MAX_TOTAL_MB = 75; // the web server accepts up to 80 MB per request
  var DRAFT = 'apply_draft_v3';
  var sending = false;
  var TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
  var EXT = /\.(pdf|jpe?g|png|webp)$/i;
  var submit = document.getElementById('submit-btn');
  var errBox = document.getElementById('form-error');
  var files = {}; // field -> [File]

  /* ---------- validation rules (mirrors the server) ---------- */
  var RULES = {
    email: function (v) { return window.SITE.EMAIL.test(v); },
    phone: function (v) { return /^\+?[0-9 ()-]{7,20}$/.test(v) && v.replace(/\D/g, '').length >= 7; },
    instagram: function (v) { return /^@?[A-Za-z0-9._]{1,30}$/.test(v.replace(/^https?:\/\/(www\.)?instagram\.com\//i, '').replace(/[/?#].*$/, '')); },
    website: function (v) { return !v || /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,24}(\/\S*)?$/i.test(v); },
  };

  function validate(input) {
    var f = input.closest('.field'); if (!f) return true;
    var v = input.type === 'checkbox' ? (input.checked ? 'on' : '') : (input.value || '').trim();
    var ok = true;
    if (input.required && !v) ok = false;
    else if (v && RULES[input.name] && !RULES[input.name](v)) ok = false;
    var err = f.querySelector('.err');
    if (err && !ok) err.textContent = input.getAttribute('data-msg') || 'Please check this field.';
    f.classList.toggle('invalid', !ok);
    f.classList.toggle('valid', ok && !!v && input.type !== 'checkbox');
    return ok;
  }

  form.querySelectorAll('input:not([type=file]):not([type=radio]), select, textarea').forEach(function (i) {
    i.addEventListener('blur', function () { if (i.value || i.closest('.field.invalid')) validate(i); });
    i.addEventListener('input', function () { if (i.closest('.field.invalid')) validate(i); });
    i.addEventListener('change', function () { validate(i); });
  });

  /* checks every field, plus "at least one way to verify the business"; focuses the first problem */
  function validateAll() {
    var ok = true; var first = null;
    form.querySelectorAll('input:not([type=file]):not([type=hidden]):not([type=radio]), select, textarea').forEach(function (i) {
      if (i.closest('.hp')) return;
      if (!validate(i)) { ok = false; first = first || i; }
    });
    var has = hasProof();
    document.getElementById('documents-field').classList.toggle('invalid', !has);
    if (!has) { ok = false; first = first || form.elements.website; }
    if (!ok && first) { first.focus && first.focus({ preventScroll: true }); first.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    return ok;
  }

  /* one way to verify the business is enough: a file, a website or an Instagram handle */
  function hasProof() {
    var w = (form.elements.website.value || '').trim(); var ig = (form.elements.instagram.value || '').trim();
    return (files.doc_proof || []).length > 0 || (!!w && RULES.website(w)) || (!!ig && RULES.instagram(ig));
  }
  ['website', 'instagram'].forEach(function (k) {
    form.elements[k].addEventListener('input', function () { if (hasProof()) document.getElementById('documents-field').classList.remove('invalid'); });
  });

  /* ---------- drag & drop uploads ---------- */
  function fmtSize(b) { return b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'; }
  function render(zone) {
    var key = zone.getAttribute('data-field');
    var ul = zone.querySelector('.dz-files'); ul.innerHTML = '';
    (files[key] || []).forEach(function (f, idx) {
      var li = document.createElement('li');
      if (/^image\//.test(f.type)) { var img = document.createElement('img'); img.alt = ''; img.src = URL.createObjectURL(f); img.onload = function () { URL.revokeObjectURL(img.src); }; li.appendChild(img); }
      else { var p = document.createElement('span'); p.className = 'pdf'; p.textContent = 'PDF'; li.appendChild(p); }
      var nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = f.name; li.appendChild(nm);
      var sz = document.createElement('span'); sz.className = 'sz'; sz.textContent = fmtSize(f.size); li.appendChild(sz);
      var rm = document.createElement('button'); rm.type = 'button'; rm.setAttribute('aria-label', 'Remove ' + f.name); rm.innerHTML = '&times;';
      rm.addEventListener('click', function () { files[key].splice(idx, 1); render(zone); });
      li.appendChild(rm); ul.appendChild(li);
    });
    if (hasProof()) document.getElementById('documents-field').classList.remove('invalid');
  }
  function addFiles(zone, list) {
    var key = zone.getAttribute('data-field'); var max = parseInt(zone.getAttribute('data-max'), 10) || 1;
    files[key] = files[key] || [];
    Array.prototype.forEach.call(list, function (f) {
      if (TYPES.indexOf(f.type) === -1 && !EXT.test(f.name)) { window.toast('“' + f.name + '” isn’t a supported file. Please use PDF, JPG, PNG or WEBP.', 'error'); return; }
      if (f.size > MAX_MB * 1048576) { window.toast('“' + f.name + '” is larger than ' + MAX_MB + ' MB. Please compress it or upload a photo instead.', 'error'); return; }
      if (files[key].length >= max) { window.toast('You can add up to ' + max + ' files.', 'error'); return; }
      if (files[key].some(function (x) { return x.name === f.name && x.size === f.size; })) return;
      var total = 0; Object.keys(files).forEach(function (k) { files[k].forEach(function (x) { total += x.size; }); });
      if (total + f.size > MAX_TOTAL_MB * 1048576) { window.toast('All your files together must stay under ' + MAX_TOTAL_MB + ' MB. Please use smaller photos or PDFs.', 'error'); return; }
      files[key].push(f);
    });
    render(zone);
  }
  document.querySelectorAll('.dropzone').forEach(function (zone) {
    var input = zone.querySelector('input[type=file]');
    input.addEventListener('change', function () { addFiles(zone, input.files); input.value = ''; });
    ['dragenter', 'dragover'].forEach(function (ev) { zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.add('drag'); }); });
    ['dragleave', 'drop'].forEach(function (ev) { zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.remove('drag'); }); });
    zone.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files) addFiles(zone, e.dataTransfer.files); });
  });

  /* ---------- submit with progress ---------- */
  var overlay = document.getElementById('progress');
  var bar = document.getElementById('progress-bar');
  var ptext = document.getElementById('progress-text');
  var ptitle = document.getElementById('progress-title');

  function showServerErrors(errors) {
    Object.keys(errors || {}).forEach(function (k) {
      var el = form.elements[k];
      var f = k === 'documents' ? document.getElementById('documents-field') : (el && el.closest ? el.closest('.field') : null);
      if (!f) return;
      f.classList.add('invalid');
      var e = f.querySelector('.err'); if (e) e.textContent = errors[k];
    });
  }

  function done() { sending = false; overlay.hidden = true; submit.classList.remove('is-loading'); submit.disabled = false; }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (sending) return; // double-click / Enter while the first submission is still uploading
    errBox.hidden = true;
    if (!validateAll()) { window.toast('Please complete the highlighted fields.', 'error'); return; }
    var fd = new FormData();
    Array.prototype.forEach.call(form.elements, function (el) {
      if (!el.name || el.type === 'file' || el.disabled) return;
      if (el.type === 'checkbox' || el.type === 'radio') { if (el.checked) fd.append(el.name, el.value && el.value !== 'on' ? el.value : 'on'); return; }
      fd.append(el.name, el.value);
    });
    Object.keys(files).forEach(function (k) { files[k].forEach(function (f) { fd.append(k, f, f.name); }); });

    sending = true; submit.disabled = true;
    submit.classList.add('is-loading');
    overlay.hidden = false; bar.style.width = '0%'; ptext.textContent = '0%'; ptitle.textContent = (files.doc_proof || []).length ? 'Uploading your documents…' : 'Sending your application…';
    var xhr = new XMLHttpRequest();
    xhr.open('POST', form.action);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.setRequestHeader('X-CSRF-Token', form.elements._csrf.value);
    xhr.upload.addEventListener('progress', function (ev) {
      if (!ev.lengthComputable) return;
      var pct = Math.round(ev.loaded / ev.total * 100);
      bar.style.width = pct + '%'; ptext.textContent = pct + '%';
      if (pct >= 100) { ptitle.textContent = 'Securing your application…'; ptext.textContent = 'Almost done'; }
    });
    xhr.onload = function () {
      var res = {};
      try { res = JSON.parse(xhr.responseText); } catch (_) { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300 && res.ok) {
        ptitle.textContent = 'Submitted!';
        try { sessionStorage.removeItem(DRAFT); } catch (_) { /* storage unavailable */ }
        window.location.href = res.redirect || '/request-access/submitted';
        return;
      }
      done();
      var msg = res.error || (xhr.status === 413 ? 'Your files are too large. Please upload smaller files.'
        : xhr.status === 429 ? 'Too many submissions from your network. Please try again later or contact us on WhatsApp.'
          : xhr.status === 403 ? 'Your session expired. Please refresh the page and submit again — your answers are kept.'
            : 'We couldn’t submit your request. Please try again.');
      if (res.errors) showServerErrors(res.errors);
      errBox.textContent = msg; errBox.hidden = false;
      if (res.login) { var a = document.createElement('a'); a.href = '/login'; a.textContent = ' Sign in →'; errBox.appendChild(a); }
      window.toast(msg, 'error');
    };
    function netFail(msg) {
      done();
      errBox.textContent = msg; errBox.hidden = false;
      window.toast(msg, 'error');
    }
    xhr.onerror = function () { netFail('Network problem. Check your connection and try again. Nothing was lost.'); };
    xhr.ontimeout = function () { netFail('The upload is taking too long. Check your connection (or use smaller files) and try again. Nothing was lost.'); };
    xhr.timeout = 5 * 60 * 1000;
    xhr.send(fd);
  });

  /* ---------- keep typed answers if the page is refreshed by accident (files can't be kept) ---------- */
  function saveDraft() {
    var d = {};
    Array.prototype.forEach.call(form.elements, function (el) {
      if (!el.name || el.name === 'confirm' || el.type === 'file' || el.type === 'hidden' || el.closest('.hp')) return;
      if (el.type === 'radio') { if (el.checked) d[el.name] = el.value; return; }
      if (el.type === 'checkbox') { d[el.name] = d[el.name] || []; if (el.checked) d[el.name].push(el.value); return; }
      d[el.name] = el.value;
    });
    try { sessionStorage.setItem(DRAFT, JSON.stringify(d)); } catch (_) { /* storage unavailable */ }
  }
  (function restoreDraft() {
    var d; try { d = JSON.parse(sessionStorage.getItem(DRAFT) || 'null'); } catch (_) { d = null; }
    if (!d) return;
    Array.prototype.forEach.call(form.elements, function (el) {
      if (!el.name || !(el.name in d) || el.type === 'file' || el.type === 'hidden') return;
      if (el.type === 'radio') el.checked = el.value === d[el.name];
      else if (el.type === 'checkbox') el.checked = Array.isArray(d[el.name]) && d[el.name].indexOf(el.value) >= 0;
      else if (!el.value) el.value = d[el.name];
    });
  })();
  form.addEventListener('input', saveDraft);
  form.addEventListener('change', saveDraft);

  /* Back button after submitting brings the page back from memory: don't show the old "Submitted!" overlay */
  window.addEventListener('pageshow', function (e) { if (e.persisted) done(); });
})();
