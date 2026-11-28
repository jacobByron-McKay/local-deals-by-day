/* ============================================================================
   Devonport Free Walking Tour: language selection and translation lookups
   ----------------------------------------------------------------------------
   Loaded in <head>, before the page paints, so a Chinese visitor never sees an
   English flash. Same rules as the main Local Deals by Day page (I18N.md):

     1. ?lang=zh, or ?utm_content=zh (the printed Chinese poster's QR), picks
        Chinese and saves it. ?lang=en picks English and saves it. Other
        utm_content values (the en, de, fr, es and it posters) are only tracking
        and change nothing, exactly as on the main page.
     2. Otherwise the saved choice in localStorage "ldbd_lang". The main page on
        the same origin reads and writes the same key, so the choice carries both ways.
     3. Otherwise a phone set to that language (navigator.language "zh...").
     4. Otherwise English.

   English is the source text and needs no file. Every other language is ONE file,
   i18n/<code>.json, holding
       { "ui": { "<exact English UI string>": "<translation>" },
         "content": { "<i18nKey(English)>": { "en": "...", "<code>": "..." } } }
   "content" is the stop, route and op shop text from tour-data.json, keyed by a
   hash of the exact English, so edited or new English shows in English until it
   is translated again, never a stale translation. To add German: write
   i18n/de.json and add  de: 'Deutsch'  to LANGS below. Top up and check with
       python tools/i18n_missing.py --tour [--lang de]

   In English mode t() and tc() hand back their input untouched and no file is
   fetched, so the English page is exactly what it was before this existed.
   ========================================================================== */
(function () {
  'use strict';

  var LANG_KEY = 'ldbd_lang';
  // Languages that have a translation file, in switch order. The value is the
  // label on the header switch, written in that language.
  var LANGS = { en: 'EN', zh: '中文' };
  var HTML_LANG = { en: 'en', zh: 'zh-CN' };

  function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function save(l) { try { localStorage.setItem(LANG_KEY, l); } catch (e) {} }

  var LANG = (function () {
    var lang = 'en';
    try {
      var q = new URLSearchParams(location.search);
      var ql = (q.get('lang') || '').toLowerCase();
      var uc = (q.get('utm_content') || '').toLowerCase();
      var saved = null;
      try { saved = localStorage.getItem(LANG_KEY); } catch (e) {}
      // A translated language: ?lang=zh / zh-CN, or the exact poster tag ?utm_content=zh.
      var pick = Object.keys(LANGS).filter(function (k) {
        return k !== 'en' && (ql.indexOf(k) === 0 || uc === k);
      })[0];
      if (pick) { lang = pick; save(lang); }
      else if (ql === 'en') { lang = 'en'; save(lang); }
      else if (saved && has(LANGS, saved)) { lang = saved; }
      else {
        var nl = ((navigator.languages && navigator.languages[0]) || navigator.language || '').toLowerCase();
        Object.keys(LANGS).forEach(function (k) { if (k !== 'en' && nl.indexOf(k) === 0) lang = k; });
      }
    } catch (e) {}
    return lang;
  })();
  var IS_EN = LANG === 'en';

  var UI = {}, CONTENT = {};
  var root = document.documentElement;
  if (!IS_EN) {
    root.lang = HTML_LANG[LANG] || LANG;
    root.classList.add('i18n-loading');
    // Never leave the page hidden if the translation file is slow or missing.
    setTimeout(function () { root.classList.remove('i18n-loading'); }, 3000);
  }
  var ready = IS_EN ? Promise.resolve() :
    fetch('i18n/' + LANG + '.json', { cache: 'no-cache' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .catch(function () { return {}; })
      .then(function (doc) { UI = (doc && doc.ui) || {}; CONTENT = (doc && doc.content) || {}; });

  // FNV-1a 32-bit over the UTF-8 bytes, then "_" and the byte length. Must stay
  // identical to i18nKey() on the main page and i18n_key() in tools/i18n_missing.py.
  function i18nKey(s) {
    var b = new TextEncoder().encode(s), h = 0x811c9dc5;
    for (var i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 0x01000193) >>> 0; }
    return 'h' + ('0000000' + h.toString(16)).slice(-8) + '_' + b.length;
  }

  // UI string. `vars` fills {name} placeholders in either language.
  function t(en, vars) {
    var s = (!IS_EN && has(UI, en)) ? UI[en] : en;
    if (vars) {
      s = String(s).replace(/\{(\w+)\}/g, function (m, k) { return has(vars, k) ? vars[k] : m; });
    }
    return s;
  }
  // Data text from tour-data.json. Falls back to the English it was given.
  function tc(en) {
    if (IS_EN || !en) return en;
    var e = CONTENT[i18nKey(String(en))];
    return (e && e[LANG]) || en;
  }

  // Translate the static HTML once: every text node and label attribute whose
  // trimmed text is a "ui" key. Anything under [data-no-i18n] is left alone.
  function applyStatic() {
    if (IS_EN) return;
    if (has(UI, 'page.title')) document.title = UI['page.title'];
    var md = document.querySelector('meta[name="description"]');
    if (md && has(UI, 'page.description')) md.setAttribute('content', UI['page.description']);
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    var nodes = [], n;
    while ((n = walker.nextNode())) nodes.push(n);
    nodes.forEach(function (node) {
      var p = node.parentNode;
      if (!p || /^(SCRIPT|STYLE)$/.test(p.nodeName) || (p.closest && p.closest('[data-no-i18n]'))) return;
      var raw = node.nodeValue, key = raw.replace(/\s+/g, ' ').trim();
      var lead = '';
      // A separator dot that starts a node (" · next link") is kept, only the words are looked up.
      if (/^·\s/.test(key)) { lead = '· '; key = key.slice(2); }
      if (key && has(UI, key)) node.nodeValue = lead + UI[key];
    });
    document.querySelectorAll('[aria-label],[placeholder],[title]').forEach(function (el) {
      if (el.closest('[data-no-i18n]')) return;
      ['aria-label', 'placeholder', 'title'].forEach(function (a) {
        var v = el.getAttribute(a);
        if (v && has(UI, v.trim())) el.setAttribute(a, UI[v.trim()]);
      });
    });
  }

  // The header switch, built from LANGS so a new language needs no HTML edit.
  function buildSwitch() {
    var host = document.getElementById('langSwitch');
    if (!host) return;
    host.innerHTML = Object.keys(LANGS).map(function (k) {
      return '<button type="button" data-lang-set="' + k + '" lang="' + (HTML_LANG[k] || k) + '"' +
        ' aria-pressed="' + (k === LANG) + '"' + (k === LANG ? ' class="active"' : '') + '>' +
        LANGS[k] + '</button>';
    }).join('');
    host.querySelectorAll('[data-lang-set]').forEach(function (b) {
      b.addEventListener('click', function () { setLang(b.getAttribute('data-lang-set')); });
    });
  }

  function setLang(l) {
    if (!has(LANGS, l)) return;
    save(l);
    if (l === LANG) return;
    // The URL outranks the saved choice, so drop the URL's own language hint first.
    var u = new URL(location.href);
    u.searchParams.delete('lang');
    var uc = (u.searchParams.get('utm_content') || '').toLowerCase();
    if (uc !== 'en' && has(LANGS, uc)) u.searchParams.delete('utm_content');
    if (u.toString() === location.href) location.reload(); else location.replace(u.toString());
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', buildSwitch);
  else buildSwitch();

  window.TOUR_I18N = {
    lang: LANG,
    isEn: IS_EN,
    ready: ready,
    t: t,
    tc: tc,
    key: i18nKey,
    applyStatic: applyStatic,
    setLang: setLang,
    shown: function () { root.classList.remove('i18n-loading'); }
  };
})();
