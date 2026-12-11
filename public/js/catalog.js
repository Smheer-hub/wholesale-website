(function () {
  'use strict';
  // one enquiry list per buyer, so two people sharing a computer never see each other's list
  var owner = (document.getElementById('list-owner') || {}).value || 'x';
  var KEY = 'si_enquiry_v2_' + owner;
  try { var old = localStorage.getItem('si_enquiry_v1'); if (old && !localStorage.getItem(KEY)) localStorage.setItem(KEY, old); localStorage.removeItem('si_enquiry_v1'); } catch (_) { /* storage unavailable */ }
  function load() { try { return JSON.parse(localStorage.getItem(KEY) || '[]') || []; } catch (_) { return []; } }
  function save(list) { try { localStorage.setItem(KEY, JSON.stringify(list)); } catch (_) { /* storage unavailable */ } updateFab(); markCards(); }
  function money(n) { if (n === '' || n === null || n === undefined || isNaN(n)) return ''; var x = Math.round(parseFloat(n) * 100) / 100; return '$' + (x % 1 ? x.toFixed(2) : x.toFixed(0)); }
  var waNum = (document.getElementById('wa-number') || {}).value || '';

  function updateFab() {
    var fab = document.getElementById('list-fab'); if (!fab) return;
    var n = load().length;
    document.getElementById('list-count').textContent = n;
    fab.hidden = n === 0;
  }
  function markCards() {
    var refs = load().map(function (i) { return i.ref; });
    document.querySelectorAll('[data-product]').forEach(function (c) { var b = c.querySelector('.in-list'); if (b) b.hidden = refs.indexOf(c.getAttribute('data-ref')) === -1; });
  }

  /* A photo that fails to load shows “Photo on request” instead of a broken-image icon */
  function photoMissing(img) {
    var box = img.closest('.pcard .im, .ctile .im'); if (!box) return;
    img.remove();
    if (!box.querySelector('.noimg')) { var s = document.createElement('span'); s.className = 'noimg'; s.textContent = 'Photo on request'; box.insertBefore(s, box.firstChild); }
  }
  document.addEventListener('error', function (e) { if (e.target && e.target.tagName === 'IMG') photoMissing(e.target); }, true);
  document.querySelectorAll('.pcard .im img, .ctile .im img').forEach(function (img) { if (img.complete && img.naturalWidth === 0 && img.getAttribute('src')) photoMissing(img); });

  /* auto-submit sort */
  document.querySelectorAll('[data-autosubmit]').forEach(function (s) { s.addEventListener('change', function () { s.form.submit(); }); });

  /* ---------------- product modal ---------------- */
  var modal = document.getElementById('pmodal');
  if (modal) {
    var current = null; var selVariant = null;
    var qty = document.getElementById('pm-qty');
    function open(card) {
      current = {
        ref: card.getAttribute('data-ref'), coll: card.getAttribute('data-coll'), full: card.getAttribute('data-full'),
        price: card.getAttribute('data-price'),
        details: JSON.parse(card.getAttribute('data-details') || '[]'), variants: JSON.parse(card.getAttribute('data-variants') || '[]'),
      };
      selVariant = null;
      var img = document.getElementById('pm-img');
      img.removeAttribute('src');
      var thumb = card.querySelector('.im img');
      var holder = img.parentNode.querySelector('.noimg'); if (holder) holder.remove();
      img.hidden = !thumb && !current.full;
      if (img.hidden) { holder = document.createElement('span'); holder.className = 'noimg'; holder.textContent = 'Photo on request'; img.parentNode.appendChild(holder); }
      img.onerror = function () { if (!img.getAttribute('src')) return; img.hidden = true; if (!img.parentNode.querySelector('.noimg')) { var h = document.createElement('span'); h.className = 'noimg'; h.textContent = 'Photo on request'; img.parentNode.appendChild(h); } };
      if (thumb) img.src = thumb.src; // instant preview, then swap to full size
      if (current.full) { var hi = new Image(); hi.onload = function () { if (current && hi.src.indexOf(current.full) !== -1) img.src = hi.src; }; hi.src = current.full; }
      img.alt = current.ref;
      document.getElementById('pm-ref').textContent = current.ref;
      document.getElementById('pm-coll').textContent = current.coll;
      document.getElementById('pm-price').textContent = current.price ? (current.variants.length ? 'From ' : '') + money(current.price) + ' per pair · brass' : 'Price on request';
      var ul = document.getElementById('pm-details'); ul.innerHTML = '';
      current.details.forEach(function (d) { var li = document.createElement('li'); li.textContent = d; ul.appendChild(li); });
      var vt = document.getElementById('pm-variants'); var tb = vt.querySelector('tbody'); tb.innerHTML = '';
      vt.hidden = !current.variants.length;
      current.variants.forEach(function (v, i) {
        var tr = document.createElement('tr');
        [v.size, v.finish, v.price].forEach(function (t) { var td = document.createElement('td'); td.textContent = t; tr.appendChild(td); });
        var td = document.createElement('td'); var b = document.createElement('button'); b.type = 'button'; b.className = 'linkish small'; b.textContent = 'Select';
        b.addEventListener('click', function () { selVariant = v; tb.querySelectorAll('tr').forEach(function (r) { r.classList.remove('sel'); }); tr.classList.add('sel'); });
        td.appendChild(b); tr.appendChild(td); tb.appendChild(tr);
      });
      var existing = load().filter(function (i) { return i.ref === current.ref; })[0];
      qty.value = existing ? existing.qty : 5;
      document.getElementById('pm-add').textContent = existing ? 'Update enquiry list' : 'Add to enquiry list';
      document.getElementById('pm-wa').href = 'https://wa.me/' + waNum + '?text=' + encodeURIComponent('Hello, I have a question about design ' + current.ref + ' (' + current.coll + ').');
      if (typeof modal.showModal === 'function') modal.showModal(); else modal.setAttribute('open', '');
    }
    document.addEventListener('click', function (e) {
      var card = e.target.closest('[data-product]');
      if (card) { e.preventDefault(); open(card); }
    });
    modal.addEventListener('click', function (e) { if (e.target === modal || e.target.hasAttribute('data-close')) modal.close(); });
    modal.querySelectorAll('[data-q]').forEach(function (b) { b.addEventListener('click', function () { var v = (parseInt(qty.value, 10) || 5) + parseInt(b.getAttribute('data-q'), 10); qty.value = Math.max(5, v); }); });
    qty.addEventListener('change', function () { var v = parseInt(qty.value, 10); qty.value = isNaN(v) || v < 5 ? 5 : v; });
    document.getElementById('pm-add').addEventListener('click', function () {
      var q = Math.max(5, parseInt(qty.value, 10) || 5);
      var list = load().filter(function (i) { return i.ref !== current.ref; });
      list.push({ ref: current.ref, qty: q, variant: selVariant ? (selVariant.size + ' ' + selVariant.finish).trim() : '' });
      save(list);
      modal.close();
      window.toast(current.ref + ' × ' + q + ' added to your enquiry list.', 'success');
    });
  }
  updateFab(); markCards();

  /* ---------------- enquiry page ---------------- */
  var body = document.getElementById('enq-body');
  if (body) {
    var wrap = document.getElementById('enq-wrap'); var empty = document.getElementById('enq-empty'); var loading = document.getElementById('enq-loading');
    var items = {};
    function waText() {
      var lines = load().map(function (i) { return '• ' + i.ref + ' × ' + i.qty + (i.variant ? ' (' + i.variant + ')' : ''); });
      var note = document.getElementById('enq-note').value.trim();
      return 'Hello, I would like to enquire about:\n' + lines.join('\n') + (note ? '\n\nNotes: ' + note : '');
    }
    function renderList() {
      var list = load();
      loading.hidden = true;
      empty.hidden = list.length > 0; wrap.hidden = list.length === 0;
      body.innerHTML = '';
      list.forEach(function (it) {
        var d = items[it.ref] || {};
        var tr = document.createElement('tr');
        var td0 = document.createElement('td');
        if (d.thumb) { var im = document.createElement('img'); im.src = d.thumb; im.alt = it.ref; td0.appendChild(im); }
        var td1 = document.createElement('td'); td1.innerHTML = '<b></b><div class="small muted"></div>';
        td1.querySelector('b').textContent = it.ref; td1.querySelector('div').textContent = (d.collection || '') + (it.variant ? ' · ' + it.variant : '');
        var td2 = document.createElement('td'); td2.textContent = d.price_from !== undefined && d.price_from !== null ? money(d.price_from) : '—';
        var td3 = document.createElement('td'); var q = document.createElement('input'); q.type = 'number'; q.min = 5; q.value = it.qty; q.className = 'input'; q.setAttribute('aria-label', 'Quantity for ' + it.ref); q.style.width = '90px';
        q.addEventListener('change', function () { var v = Math.max(5, parseInt(q.value, 10) || 5); q.value = v; save(load().map(function (x) { if (x.ref === it.ref) x.qty = v; return x; })); setWa(); });
        td3.appendChild(q);
        var td4 = document.createElement('td'); var rm = document.createElement('button'); rm.type = 'button'; rm.className = 'linkish small'; rm.textContent = 'Remove';
        rm.addEventListener('click', function () { save(load().filter(function (x) { return x.ref !== it.ref; })); renderList(); });
        td4.appendChild(rm);
        if (!items[it.ref] && Object.keys(items).length) td1.querySelector('div').textContent = 'No longer available';
        [td0, td1, td2, td3, td4].forEach(function (t) { tr.appendChild(t); });
        body.appendChild(tr);
      });
      setWa();
    }
    function setWa() { document.getElementById('enq-wa').href = 'https://wa.me/' + waNum + '?text=' + encodeURIComponent(waText()); }
    document.getElementById('enq-note').addEventListener('input', setWa);
    var refs = load().map(function (i) { return i.ref; });
    if (!refs.length) renderList();
    else {
      fetch('/catalog/items?refs=' + encodeURIComponent(refs.join(',')), { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
        .then(function (r) { if (!r.ok) throw new Error('auth'); return r.json(); })
        .then(function (data) {
          (data.items || []).forEach(function (i) { items[i.ref] = i; });
          // designs that were removed or hidden since they were added can't be ordered: take them off the list
          var gone = load().filter(function (i) { return !items[i.ref]; }).map(function (i) { return i.ref; });
          if (gone.length) { save(load().filter(function (i) { return items[i.ref]; })); window.toast(gone.join(', ') + (gone.length === 1 ? ' is' : ' are') + ' no longer available and ' + (gone.length === 1 ? 'was' : 'were') + ' removed from your list.', 'info'); }
          renderList();
        })
        .catch(function () { renderList(); });
    }
    document.getElementById('enq-clear').addEventListener('click', function () { if (window.confirm('Remove all designs from your enquiry list?')) { save([]); renderList(); } });
    var send = document.getElementById('enq-send'); var sending = false;
    send.addEventListener('click', function () {
      var list = load(); if (!list.length || sending) return; // ignore double-clicks / repeated Enter
      sending = true; send.disabled = true;
      send.classList.add('is-loading');
      fetch('/catalog/enquiry', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': document.getElementById('csrf').value },
        body: JSON.stringify({ items: list, note: document.getElementById('enq-note').value }),
      }).then(function (r) {
        return r.json().catch(function () { return { error: r.status === 403 ? 'Your session expired. Please refresh the page and try again — your list is kept.' : 'Could not send your enquiry. Please try again.' }; })
          .then(function (j) { return { ok: r.ok, j: j || {} }; });
      })
        .then(function (res) {
          send.classList.remove('is-loading'); sending = false;
          if (!res.ok || !res.j.ok) { send.disabled = false; window.toast(res.j.error || 'Could not send your enquiry. Please try again.', 'error'); return; }
          save([]);
          var done = document.getElementById('enq-done');
          done.hidden = false; done.textContent = 'Enquiry ' + res.j.id + ' sent. We’ve emailed you a copy and will reply shortly with availability and final pricing.';
          body.innerHTML = ''; document.getElementById('enq-note').value = ''; setWa();
          window.toast('Enquiry ' + res.j.id + ' sent.', 'success');
        })
        .catch(function () { sending = false; send.disabled = false; send.classList.remove('is-loading'); window.toast('Network problem. Please try again — your list is kept.', 'error'); });
    });
  }
})();
