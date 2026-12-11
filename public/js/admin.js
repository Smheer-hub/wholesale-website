(function () {
  'use strict';
  var menu = document.getElementById('adm-menu'); var side = document.getElementById('adm-side');
  if (menu) menu.addEventListener('click', function () { side.classList.toggle('open'); });
  document.addEventListener('click', function (e) {
    if (side && side.classList.contains('open') && !side.contains(e.target) && e.target !== menu) side.classList.remove('open');
    var row = e.target.closest('tr[data-href]');
    if (row && !e.target.closest('a, button, input, select, label, td.sel')) window.location.href = row.getAttribute('data-href');
  });
  /* product photos that are missing on the server: show a note instead of a broken picture */
  function noPhoto(img) { var s = document.createElement('span'); s.className = 'tiny text-bad'; s.textContent = 'Photo file missing'; img.replaceWith(s); }
  document.addEventListener('error', function (e) { var t = e.target; if (t && t.tagName === 'IMG' && /\/catalog\/media\//.test(t.src)) noPhoto(t); }, true);
  document.querySelectorAll('img[src*="/catalog/media/"]').forEach(function (img) { if (img.complete && img.naturalWidth === 0) noPhoto(img); });
  document.querySelectorAll('[data-autosubmit]').forEach(function (s) { s.addEventListener('change', function () { s.form.submit(); }); });

  /* ---------- Catalog upload: check the file before sending it ---------- */
  var up = document.getElementById('catalog-upload');
  if (up) {
    var input = document.getElementById('cat-file'); var drop = document.getElementById('cat-drop');
    var nameEl = document.getElementById('cat-file-name'); var errEl = document.getElementById('cat-file-err');
    var maxMb = parseInt(up.getAttribute('data-max-mb'), 10) || 0; // 0 = no limit
    var warnMb = parseInt(up.getAttribute('data-warn-mb'), 10) || 60;
    var bigOk = false; // set once the admin confirms a large file
    var dlg = document.getElementById('big-file-dlg');
    var mb = function (f) { return (f.size / 1048576).toFixed(1) + ' MB'; };
    var accept = (up.getAttribute('data-accept') || '').split(',');
    var field = input.closest('.field');
    var problem = function (f) {
      if (!f) return 'Please choose a catalog file to upload.';
      var ext = (f.name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
      if (ext === '.xls') return 'Old Excel files (.xls) can’t be read. Save it as an Excel Workbook (.xlsx) first.';
      if (accept.indexOf(ext) < 0) return '“' + f.name + '” isn’t a supported file. Please choose a PDF, Word, Excel, CSV or text file.';
      if (!f.size) return '“' + f.name + '” is empty.';
      if (maxMb > 0 && f.size > maxMb * 1048576) return '“' + f.name + '” is ' + mb(f) + '. The limit is ' + maxMb + ' MB.';
      return null;
    };
    var show = function () {
      var f = input.files && input.files[0]; var p = f ? problem(f) : null;
      nameEl.hidden = !f; nameEl.textContent = f ? f.name + ' · ' + (f.size > 1048576 ? (f.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(f.size / 1024)) + ' KB') : '';
      field.classList.toggle('invalid', !!p); if (p) errEl.textContent = p;
      var t = document.getElementById('cat-title'); if (f && t && !t.value) t.placeholder = f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
    };
    input.addEventListener('change', function () { bigOk = false; show(); });
    ['dragenter', 'dragover'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('drag'); }); });
    ['dragleave', 'drop'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('drag'); }); });
    drop.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files.length) { input.files = e.dataTransfer.files; bigOk = false; show(); } });
    var coll = document.getElementById('cat-coll'); var nc = document.getElementById('new-coll-field');
    var syncColl = function () { nc.hidden = coll.value !== 'new'; };
    coll.addEventListener('change', syncColl); syncColl();
    up.addEventListener('submit', function (e) {
      var p = problem(input.files && input.files[0]);
      if (p) { e.preventDefault(); errEl.textContent = p; field.classList.add('invalid'); if (window.toast) window.toast(p, 'error'); return; }
      var f = input.files[0];
      if (f.size > warnMb * 1048576) {
        if (!bigOk && dlg && dlg.showModal) {
          // large file: ask first, then send the form again once confirmed
          e.preventDefault();
          document.getElementById('big-file-name').textContent = f.name;
          document.getElementById('big-file-size').textContent = mb(f);
          dlg.showModal();
          return;
        }
        up.setAttribute('data-keep-busy', ''); // a big upload can take minutes: keep the button locked until the page changes
        var note = document.getElementById('big-upload-note'); if (note) note.hidden = false;
      } else up.removeAttribute('data-keep-busy');
    });
    if (dlg) {
      document.getElementById('big-file-cancel').addEventListener('click', function () { dlg.close(); });
      document.getElementById('big-file-ok').addEventListener('click', function () {
        dlg.close(); bigOk = true;
        if (up.requestSubmit) up.requestSubmit(up.querySelector('button[type=submit]')); else up.submit();
      });
    }
  }

  /* ---------- Extracted designs: select all, confirm delete ---------- */
  document.querySelectorAll('[data-select-all]').forEach(function (all) {
    all.addEventListener('change', function () { all.form.querySelectorAll('input[type=checkbox][name^="sel_"]').forEach(function (c) { c.checked = all.checked; }); });
  });
  document.querySelectorAll('[data-select-all-name]').forEach(function (all) {
    var name = all.getAttribute('data-select-all-name');
    all.addEventListener('change', function () { all.form.querySelectorAll('input[type=checkbox][name="' + name + '"]').forEach(function (c) { c.checked = all.checked; }); });
  });
  /* bulk buttons need at least one ticked row */
  document.querySelectorAll('form[data-needs-selection], #apps-bulk').forEach(function (f) {
    f.addEventListener('submit', function (e) {
      if (e.submitter && e.submitter.getAttribute('data-no-selection')) return;
      if (!f.querySelector('input[type=checkbox][name=ids]:checked')) { e.preventDefault(); e.stopImmediatePropagation(); if (window.toast) window.toast('Tick at least one row first.', 'error'); }
    });
  });
  /* "Move to collection" needs a target */
  document.querySelectorAll('[data-needs-target]').forEach(function (b) {
    b.addEventListener('click', function (e) { var sel = b.form.querySelector('select[name=target]'); if (sel && !sel.value) { e.preventDefault(); sel.focus(); if (window.toast) window.toast('Choose the collection to move them to.', 'error'); } });
  });
  document.querySelectorAll('[data-confirm-click]').forEach(function (b) {
    b.addEventListener('click', function (e) { if (!window.confirm(b.getAttribute('data-confirm-click'))) e.preventDefault(); });
  });

  /* ---------- While a catalog is being read, check every 2 seconds and reload when done ---------- */
  var busy = document.getElementById('cat-busy');
  if (busy && window.fetch) {
    var url = busy.getAttribute('data-status-url'); var tries = 0;
    var poll = function () {
      fetch(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (d) {
        if (d.status !== 'queued' && d.status !== 'processing') window.location.reload();
        else if (++tries < 600) setTimeout(poll, 2000);
      }).catch(function () { if (++tries < 600) setTimeout(poll, 4000); });
    };
    setTimeout(poll, 1500);
  }
  var viewer = document.getElementById('viewer');
  if (viewer) {
    document.addEventListener('click', function (e) {
      var t = e.target.closest('[data-view]'); if (!t) return;
      e.preventDefault();
      var body = document.getElementById('viewer-body'); body.innerHTML = '';
      document.getElementById('viewer-name').textContent = t.getAttribute('data-name') || '';
      var url = t.getAttribute('data-view');
      var el;
      if (t.getAttribute('data-pdf')) { el = document.createElement('iframe'); el.src = url; el.title = 'Document'; }
      else { el = document.createElement('img'); el.src = url; el.alt = t.getAttribute('data-name') || ''; }
      body.appendChild(el);
      viewer.showModal();
    });
    viewer.addEventListener('click', function (e) { if (e.target === viewer || e.target.hasAttribute('data-close')) viewer.close(); });
  }
})();

/* Catalog: a "Settings" link (…#settings) opens the collection settings fold-out */
(function () {
  function openSettings() {
    var d = document.getElementById('settings');
    if (d && d.tagName === 'DETAILS' && location.hash === '#settings') { d.open = true; d.scrollIntoView({ block: 'start' }); }
  }
  openSettings();
  window.addEventListener('hashchange', openSettings);
})();
