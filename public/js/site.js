(function () {
  'use strict';
  /* Mobile drawer */
  var drawer = document.getElementById('drawer');
  var openBtn = document.querySelector('[data-drawer-open]');
  function setDrawer(open) {
    if (!drawer) return;
    drawer.classList.toggle('open', open);
    drawer.setAttribute('aria-hidden', open ? 'false' : 'true');
    if (openBtn) openBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    document.body.style.overflow = open ? 'hidden' : '';
  }
  if (openBtn) openBtn.addEventListener('click', function () { setDrawer(true); });
  document.querySelectorAll('[data-drawer-close]').forEach(function (el) { el.addEventListener('click', function () { setDrawer(false); }); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') setDrawer(false); });

  /* Toasts */
  var toasts = document.getElementById('toasts');
  window.toast = function (message, type) {
    if (!toasts) return;
    var t = document.createElement('div');
    t.className = 'toast ' + (type || 'info');
    t.setAttribute('role', 'status');
    t.textContent = message;
    var b = document.createElement('button'); b.type = 'button'; b.setAttribute('aria-label', 'Dismiss'); b.innerHTML = '&times;';
    t.appendChild(b);
    toasts.appendChild(t);
    document.body.classList.add('has-toast');
    setTimeout(function () { dismiss(t); }, type === 'error' ? 9000 : 5000);
  };
  function dismiss(t) { if (!t || !t.parentNode) return; t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(function () { t.remove(); if (!toasts.children.length) document.body.classList.remove('has-toast'); }, 300); }
  if (toasts) {
    toasts.addEventListener('click', function (e) { if (e.target.tagName === 'BUTTON') dismiss(e.target.parentNode); });
    Array.prototype.forEach.call(toasts.children, function (t) { document.body.classList.add('has-toast'); setTimeout(function () { dismiss(t); }, 6000); });
  }

  /* Reveal on scroll */
  var els = document.querySelectorAll('.reveal');
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); } });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.05 });
    els.forEach(function (el) { io.observe(el); });
  } else { els.forEach(function (el) { el.classList.add('in'); }); }

  /* Generic real-time validation for simple forms */
  var EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,24}$/i;
  function check(input) {
    var f = input.closest('.field'); if (!f) return true;
    var v = (input.value || '').trim(); var ok = true;
    if (input.required && !v) ok = false;
    else if (v && input.type === 'email' && !EMAIL.test(v)) ok = false;
    else if (v && input.minLength > 0 && v.length < input.minLength) ok = false;
    f.classList.toggle('invalid', !ok);
    f.classList.toggle('valid', ok && !!v);
    return ok;
  }
  window.SITE = { check: check, EMAIL: EMAIL };
  document.querySelectorAll('form[data-validate]').forEach(function (form) {
    form.querySelectorAll('input, select, textarea').forEach(function (i) {
      i.addEventListener('blur', function () { if (i.value) check(i); });
      i.addEventListener('input', function () { if (i.closest('.field.invalid')) check(i); });
    });
    form.addEventListener('submit', function (e) {
      var ok = true;
      form.querySelectorAll('input[required], select[required], textarea[required], input[type=email]').forEach(function (i) { if (!check(i)) ok = false; });
      if (!ok) { e.preventDefault(); var first = form.querySelector('.field.invalid input, .field.invalid textarea, .field.invalid select'); if (first) first.focus(); window.toast('Please correct the highlighted fields.', 'error'); }
    });
  });

  /* Confirm prompts for dangerous admin/customer actions (registered first, so a "Cancel" stops everything below) */
  document.querySelectorAll('form[data-confirm]').forEach(function (form) {
    form.addEventListener('submit', function (e) { if (!window.confirm(form.getAttribute('data-confirm'))) e.preventDefault(); });
  });

  /* Loading state + double-submit guard for normal (page-reloading) forms.
     The decision is made after every other submit handler has run, so a form that was stopped
     (failed check, cancelled confirm) never ends up with a stuck "loading" button. */
  function resetBusy(form) {
    form.removeAttribute('data-busy');
    form.querySelectorAll('.is-loading').forEach(function (b) { b.classList.remove('is-loading'); b.removeAttribute('aria-busy'); });
  }
  document.querySelectorAll('form').forEach(function (form) {
    if (form.hasAttribute('data-ajax')) return; // forms sent with JavaScript manage their own state
    form.addEventListener('submit', function (e) {
      if (form.getAttribute('data-busy') === '1') { e.preventDefault(); return; } // second click / Enter while sending
      var submitter = e.submitter;
      setTimeout(function () {
        if (e.defaultPrevented) return;
        form.setAttribute('data-busy', '1');
        var btn = (submitter && submitter.hasAttribute('data-loading') ? submitter : null) || form.querySelector('[data-loading]');
        if (btn) { btn.classList.add('is-loading'); btn.setAttribute('aria-busy', 'true'); }
        // GET forms (search, filters) and downloads don't always leave the page — unlock after a while
        if (!form.hasAttribute('data-keep-busy')) setTimeout(function () { resetBusy(form); }, (form.method || 'get').toLowerCase() === 'get' ? 1500 : 20000);
      }, 0);
    });
  });
  /* Coming back with the Back button shows the page from the browser's memory: unlock its forms */
  window.addEventListener('pageshow', function (e) { if (e.persisted) document.querySelectorAll('form').forEach(resetBusy); });

  /* Password fields: show / hide, "type it again" check, simple strength meter */
  document.querySelectorAll('[data-toggle-pw]').forEach(function (b) {
    b.addEventListener('click', function () {
      var i = document.getElementById(b.getAttribute('data-toggle-pw')); if (!i) return;
      var show = i.type === 'password'; i.type = show ? 'text' : 'password';
      b.textContent = show ? 'Hide' : 'Show'; b.setAttribute('aria-pressed', show ? 'true' : 'false'); b.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    });
  });
  document.querySelectorAll('input[data-match]').forEach(function (c) {
    var other = document.getElementById(c.getAttribute('data-match')); var f = c.closest('.field');
    var test = function () { if (!c.value) return; var ok = c.value === other.value; f.classList.toggle('invalid', !ok); f.classList.toggle('valid', ok); };
    c.addEventListener('input', function () { if (f.classList.contains('invalid') || c.value.length >= other.value.length) test(); });
    c.addEventListener('blur', test);
    if (c.form) c.form.addEventListener('submit', function (e) { if (c.value !== other.value) { e.preventDefault(); f.classList.add('invalid'); c.focus(); } });
  });
  document.querySelectorAll('input[data-strength]').forEach(function (i) {
    var meter = i.closest('.field').querySelector('.pw-meter'); if (!meter) return;
    i.addEventListener('input', function () {
      var v = i.value; var lvl = 0;
      if (v.length >= (i.minLength || 10)) lvl++;
      if (v.length >= 14) lvl++;
      if (/[a-z]/i.test(v) && /[0-9\W_]/.test(v)) lvl++;
      if (/\s/.test(v.trim()) || v.length >= 18) lvl++;
      if (!v) lvl = 0;
      meter.setAttribute('data-level', lvl); meter.firstElementChild.style.width = (lvl * 25) + '%';
    });
  });

  /* Auto-advance one-time-code input */
  var code = document.querySelector('.code-input');
  if (code) code.addEventListener('input', function () {
    code.value = code.value.replace(/\D/g, '').slice(0, 6);
    if (code.value.length === 6 && code.form.getAttribute('data-busy') !== '1') {
      // requestSubmit runs the normal submit handlers (loading state + double-submit guard)
      if (code.form.requestSubmit) code.form.requestSubmit(); else code.form.submit();
    }
  });
})();
