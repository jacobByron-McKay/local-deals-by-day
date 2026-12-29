/* ============================================================================
   Devonport Free Walking Tour
   ----------------------------------------------------------------------------
   One file, no build step, no framework, same as the rest of Local Deals by Day.

   How it fits together:
     tour-data.json  holds stops, the preset routes, the precomputed walking legs
                     between stops, and the op shop list. Nothing here is fetched
                     from a third party at runtime except the map tiles and the
                     weather, and both of those fail soft.
     A "route" is just an ordered list of stop slugs. Choosing a duration selects
     one. After that the visitor is free to tick stops on and off, and everything
     recalculates: the order stays canonical (the walk runs roughly south to
     north along the waterfront then up the hill), the legs re-stitch, and the
     arrival time at every stop is recomputed from the start time.

   The two things that must never break:
     1. The stop list and the write-ups. They work with no map and no network.
     2. The close button on the modal. See the CSS note.
   ========================================================================== */
(function () {
  'use strict';

  var DATA = null;
  var MAP = null, LAYER = null, LINE = null, ME = null, WATCH = null;

  // Ratings and comments share the Supabase project and the Netlify functions
  // used by the deals sites. The "akl-tour-" namespace keeps a rating of the
  // walking stop separate from a rating of that venue's deal on the main site.
  var SUPABASE_URL = 'https://mnzyobedleurvsixnfzr.supabase.co';
  var SUPABASE_KEY = 'sb_publishable_3CF7IrbvtllW5eMqFu8toQ_VTYtdU9A';
  var SLUG_PREFIX  = 'akl-tour-';

  var DEVONPORT = { lat: -36.8322, lng: 174.7958 };
  var WALK_KMH  = 4.0;   // an unhurried tourist pace, not a commuter's
  var DAY_KEYS  = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  var DAY_NAMES = { mon:'Monday', tue:'Tuesday', wed:'Wednesday', thu:'Thursday', fri:'Friday', sat:'Saturday', sun:'Sunday' };

  // Language. i18n.js (loaded in <head>) picks it and holds the translations.
  // t() is interface text, tc() is text from tour-data.json. In English both hand
  // back their input, so every English string below renders exactly as before.
  // Slugs, ratings keys, sorting and saved state always use the English data.
  var I18N = window.TOUR_I18N || {
    lang: 'en', isEn: true, ready: Promise.resolve(), applyStatic: function () {}, shown: function () {},
    tc: function (x) { return x; },
    t: function (x, v) {
      return v ? String(x).replace(/\{(\w+)\}/g, function (m, k) { return k in v ? v[k] : m; }) : x;
    }
  };
  var t = I18N.t, tc = I18N.tc;
  var H24 = !I18N.isEn;   // a 24-hour clock everywhere but English
  function dayName(k) { return t(DAY_NAMES[k]); }
  function dayShort(k) { return t(DAY_NAMES[k].slice(0, 3)); }
  function catLabel(c) { return tc((DATA.cat_labels && DATA.cat_labels[c]) || c); }

  // Words used by the stop photos and their credit line, kept together so a
  // translation pass finds them in one place. The credit reads
  // "Photo: <author>, <licence>, Wikimedia Commons".
  var PHOTO_TEXT = {
    credit: 'Photo',
    source: 'Wikimedia Commons'
  };

  var state = {
    routeId: null,
    on: {},            // slug -> true when the stop is in the walk
    startMin: 10 * 60, // minutes past midnight, NZ wall clock
    day: 'sat',
    daylight: false,
    nearSlug: null
  };

  /* ---------------------------------------------------------------- helpers */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c];
    });
  }

  /* --------------------------------------------------------- Amap (高德地图) */
  // Chinese mode only. Google Maps and OpenStreetMap tiles are blocked for
  // visitors roaming on Chinese carriers, so every Google Maps link on the page
  // gets a 高德地图 (Amap) link beside it. Amap's marker URI takes LONGITUDE
  // first. Any other language shows none, so its HTML is exactly as before.
  var AMAP_ON = I18N.lang === 'zh';
  var AMAP_FERRY = { slug: 'devonport-ferry-terminal', name: 'Devonport Ferry Terminal', lat: -36.8333687, lng: 174.7956315 };
  // The shared Devonport placeholder in venues.json (see build_legs.py): a pin
  // there would be confidently wrong, so it never gets a link.
  function amapUrl(name, lat, lng) {
    if (typeof lat !== 'number' || typeof lng !== 'number' || !isFinite(lat) || !isFinite(lng)) return '';
    if (Math.round(lat * 1e5) === -3682973 && Math.round(lng * 1e5) === 17479754) return '';
    return 'https://uri.amap.com/marker?position=' + lng.toFixed(6) + ',' + lat.toFixed(6) +
      '&name=' + encodeURIComponent(name || '') + '&src=localdealsbyday&coordinate=wgs84&callnative=1';
  }
  // label is the name on Amap's pin, as this page shows it; gaName is the English
  // name, so the GA4 event reads the same in every language.
  function amapLink(cls, label, gaName, lat, lng) {
    if (!AMAP_ON) return '';
    var u = amapUrl(label, lat, lng);
    return u ? '<a class="' + cls + '" href="' + esc(u) + '" target="_blank" rel="noopener" data-amap-venue="' +
      esc(gaName) + '">高德地图</a>' : '';
  }
  // GA4 event on every Amap click. Never allowed to throw: gtag can be missing,
  // or its script blocked behind the firewall.
  function trackAmap(name) {
    try { if (typeof window.gtag === 'function') window.gtag('event', 'amap_click', { venue: name, page: 'tour' }); } catch (e) {}
  }
  if (AMAP_ON) document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[data-amap-venue]');
    if (a) trackAmap(a.getAttribute('data-amap-venue'));
  }, true);

  /* ----------------------------------------------------------------- photos */
  // Stop photos are self-hosted, openly licensed files (img/stops/). A stop
  // without one, and any photo that fails to load, gets the same placeholder,
  // so the browser's broken-image icon can never show.
  var PHOTO_PH_SVG = '<svg viewBox="0 0 48 48" focusable="false" aria-hidden="true">' +
    '<path d="M3 39 L16 24 L24 32 L31 25 L45 39 Z" fill="currentColor" opacity=".5"/>' +
    '<circle cx="33" cy="14" r="5" fill="currentColor" opacity=".75"/></svg>';

  function photoPlaceholder(cls) {
    return '<span class="' + cls + ' ph-photo" aria-hidden="true">' + PHOTO_PH_SVG + '</span>';
  }

  function photoImg(src, cls, alt, lazy) {
    if (!src) return photoPlaceholder(cls);
    return '<img class="' + cls + '" src="' + esc(src) + '" alt="' + esc(alt) + '"' +
      (lazy ? ' loading="lazy"' : '') + ' onerror="tourPhotoFailed(this)">';
  }

  // Called from each <img>'s onerror, so it has to be global.
  window.tourPhotoFailed = function (img) {
    if (!img || !img.parentNode) return;
    var credit = img.nextElementSibling;
    if (credit && credit.classList.contains('photo-credit')) credit.parentNode.removeChild(credit);
    var holder = document.createElement('span');
    holder.innerHTML = photoPlaceholder(img.className);
    img.parentNode.replaceChild(holder.firstChild, img);
  };

  function photoCredit(c) {
    if (!c || !c.author) return '';
    var who = c.source_url
      ? '<a href="' + esc(c.source_url) + '" target="_blank" rel="noopener">' + esc(c.author) + '</a>'
      : esc(c.author);
    var lic = c.license_url
      ? '<a href="' + esc(c.license_url) + '" target="_blank" rel="noopener">' + esc(c.license) + '</a>'
      : esc(c.license || '');
    // PHOTO_TEXT.credit ("Photo") is the English of these two templates.
    return '<p class="photo-credit">' + (lic
      ? t('Photo: {who}, {licence}, {source}', { who: who, licence: lic, source: esc(PHOTO_TEXT.source) })
      : t('Photo: {who}, {source}', { who: who, source: esc(PHOTO_TEXT.source) })) + '</p>';
  }

  function slugify(s) {
    return String(s).toLowerCase().replace(/&/g, ' and ')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  // Minutes past midnight -> "9:45am". Lower case am/pm, no space, which is how
  // times are written everywhere else on the site.
  function fmtMin(mins) {
    var m = ((Math.round(mins) % 1440) + 1440) % 1440;
    var h = Math.floor(m / 60), mm = m % 60;
    if (H24) return h + ':' + pad2(mm);
    var ap = h < 12 ? 'am' : 'pm';
    var h12 = h % 12; if (h12 === 0) h12 = 12;
    return h12 + ':' + pad2(mm) + ap;
  }
  function fmtDur(mins) {
    var m = Math.round(mins);
    if (m < 60) return t('{n} min', { n: m });
    var h = Math.floor(m / 60), r = m % 60;
    if (!r) return h === 1 ? t('{n} hour', { n: h }) : t('{n} hours', { n: h });
    return t('{h}h {m}m', { h: h, m: r });
  }
  function hhmmToMin(s) {
    var p = String(s).split(':');
    return (parseInt(p[0], 10) || 0) * 60 + (parseInt(p[1], 10) || 0);
  }
  function haversine(a, b) {
    var R = 6371000, r = Math.PI / 180;
    var dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
    var la1 = a.lat * r, la2 = b.lat * r;
    var x = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.sqrt(x));
  }

  /* -------------------------------------------------- New Zealand wall clock */
  // The page has to show Auckland time even when someone is planning the trip
  // from London. Every clock value in the app is "minutes past midnight in
  // Pacific/Auckland", and this is the only place that conversion happens.
  var NZ_PARTS = new Intl.DateTimeFormat('en-NZ', {
    timeZone: 'Pacific/Auckland', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit'
  });
  function nzParts(date) {
    var out = {};
    NZ_PARTS.formatToParts(date || new Date()).forEach(function (p) {
      if (p.type !== 'literal') out[p.type] = p.value;
    });
    return {
      y: +out.year, m: +out.month, d: +out.day,
      min: (+out.hour % 24) * 60 + (+out.minute)
    };
  }
  function nzWeekdayKey(date) {
    var wd = new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', weekday: 'short' })
      .format(date || new Date()).toLowerCase().slice(0, 3);
    return DAY_KEYS.indexOf(wd) >= 0 ? wd : 'sat';
  }

  /* --------------------------------------------------------- sun, computed  */
  // NOAA solar position, the same maths SunCalc uses, inlined so the page makes
  // no network call for sunrise and sunset. A weather API can be down. The sun
  // cannot. Returns minutes past NZ midnight.
  var RAD = Math.PI / 180, J1970 = 2440588, J2000 = 2451545, DAY_MS = 86400000;
  var OBLIQ = RAD * 23.4397;
  function toJulian(d) { return d.valueOf() / DAY_MS - 0.5 + J1970; }
  function fromJulian(j) { return new Date((j + 0.5 - J1970) * DAY_MS); }
  function toDays(d) { return toJulian(d) - J2000; }
  function solarMeanAnomaly(d) { return RAD * (357.5291 + 0.98560028 * d); }
  function eclipticLongitude(M) {
    var C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    return M + C + RAD * 102.9372 + Math.PI;
  }
  function declination(L) { return Math.asin(Math.sin(OBLIQ) * Math.sin(L)); }
  function julianCycle(d, lw) { return Math.round(d - 0.0009 - lw / (2 * Math.PI)); }
  function approxTransit(Ht, lw, n) { return 0.0009 + (Ht + lw) / (2 * Math.PI) + n; }
  function solarTransitJ(ds, M, L) { return J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L); }
  function hourAngle(h, phi, dec) {
    var x = (Math.sin(h) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
    if (x > 1) x = 1; if (x < -1) x = -1;   // polar guard, harmless at 36 south
    return Math.acos(x);
  }
  // angle in degrees -> { rise, set } as Date
  function sunEvent(date, lat, lng, angleDeg) {
    var lw = RAD * -lng, phi = RAD * lat, d = toDays(date);
    var n = julianCycle(d, lw), ds = approxTransit(0, lw, n);
    var M = solarMeanAnomaly(ds), L = eclipticLongitude(M), dec = declination(L);
    var Jnoon = solarTransitJ(ds, M, L);
    var w = hourAngle(RAD * angleDeg, phi, dec);
    var Jset = solarTransitJ(approxTransit(w, lw, n), M, L);
    return { set: fromJulian(Jset), rise: fromJulian(Jnoon - (Jset - Jnoon)) };
  }
  // Exposed so the test harness can check the astronomy against an independent
  // source across a whole year, including both daylight saving transitions,
  // rather than trusting that it looks about right on the day it was written.
  // See test/sun-test.mjs.
  function sunToday(date) {
    var lat = (DATA && DATA.sun && DATA.sun.lat) || DEVONPORT.lat;
    var lng = (DATA && DATA.sun && DATA.sun.lng) || DEVONPORT.lng;
    // Anchor on NZ local noon so the day boundary is the Auckland one.
    var p = nzParts(date);
    var anchor = new Date(Date.UTC(p.y, p.m - 1, p.d, 0, 0, 0));
    var day    = sunEvent(anchor, lat, lng, -0.833);
    var golden = sunEvent(anchor, lat, lng, 6);
    var dusk   = sunEvent(anchor, lat, lng, -6);
    return {
      sunrise:     nzParts(day.rise).min,
      sunset:      nzParts(day.set).min,
      goldenStart: nzParts(golden.set).min,
      duskEnd:     nzParts(dusk.set).min
    };
  }

  // Open-Meteo hands back sunrise and sunset in the same request as the weather,
  // and its numbers agree with the reference services to under a minute where the
  // local computation runs a few minutes late on sunrise. So when the network is
  // there, prefer its figures; when it is not, the local ones carry the page.
  // Only ever applied to today, since that is all we ask it for.
  var SUN_NET = null;   // { day: 'YYYY-MM-DD', sunrise, sunset }

  function nzDateKey(date) {
    var p = nzParts(date);
    return p.y + '-' + pad2(p.m) + '-' + pad2(p.d);
  }
  function sunNow() {
    var local = sunToday(new Date());
    if (SUN_NET && SUN_NET.day === nzDateKey(new Date())) {
      // Golden hour and civil dusk have no equivalent in the feed, so they stay
      // local. They are "set" computations and are accurate to under a minute.
      var shift = SUN_NET.sunset - local.sunset;
      return {
        sunrise: SUN_NET.sunrise,
        sunset: SUN_NET.sunset,
        goldenStart: local.goldenStart + shift,
        duskEnd: local.duskEnd + shift
      };
    }
    return local;
  }

  window.__tourDebug = { sunToday: sunToday, sunNow: sunNow, nzParts: nzParts, fmtMin: fmtMin };

  /* ------------------------------------------------------------ opening hours */
  // hours: { mon: [["07:00","15:00"]], tue: [], ... }  an empty array means closed.
  function hoursFor(stop, dayKey) {
    if (!stop.hours) return null;
    var h = stop.hours[dayKey];
    return Array.isArray(h) ? h : null;
  }
  function openAt(stop, dayKey, mins) {
    var h = hoursFor(stop, dayKey);
    if (!h) return null;              // unknown, say nothing rather than guess
    if (!h.length) return false;      // closed that day
    for (var i = 0; i < h.length; i++) {
      var o = hhmmToMin(h[i][0]), c = hhmmToMin(h[i][1]);
      if (c <= o) c += 1440;          // past midnight
      if (mins >= o && mins <= c) return true;
    }
    return false;
  }
  function opensNext(stop, dayKey, mins) {
    var h = hoursFor(stop, dayKey);
    if (!h || !h.length) return null;
    for (var i = 0; i < h.length; i++) {
      var o = hhmmToMin(h[i][0]);
      if (o > mins) return o;
    }
    return null;
  }

  /* ------------------------------------------------------------------- legs */
  // A stop with no coordinates is a data gap, not a crash. It stays in the list
  // and the write-up still reads, it just contributes no distance and no pin.
  // Without this guard one unplaced stop produced an 82,000 km walk and a
  // 20,000 hour finishing time, which is how the bug was found.
  function placed(s) { return s && typeof s.lat === 'number' && typeof s.lng === 'number'; }

  function legBetween(a, b) {
    if (!placed(a) || !placed(b)) return { m: 0, min: 0, geom: null, unknown: true };
    var key = a.slug + '|' + b.slug;
    var leg = DATA.legs && DATA.legs[key];
    if (leg) return { m: leg.m, min: leg.min, geom: leg.geom || null };
    var rev = DATA.legs && DATA.legs[b.slug + '|' + a.slug];
    if (rev) {
      return { m: rev.m, min: rev.min, geom: rev.geom ? rev.geom.slice().reverse() : null };
    }
    // No precomputed leg. Straight-line distance with a detour factor, which is
    // honest enough for a village this size and never leaves a gap in the route.
    var m = haversine(a, b) * 1.3;
    return { m: m, min: (m / 1000) / WALK_KMH * 60, geom: null, approx: true };
  }

  /* --------------------------------------------------------------- itinerary */
  function stopBySlug(slug) { return DATA._bySlug[slug]; }

  // Selected stops, always in the canonical walking order.
  function selectedStops() {
    return DATA.stops.filter(function (s) { return state.on[s.slug]; })
                     .sort(function (a, b) { return a.order - b.order; });
  }

  // A preset can set its own pace: the classic route treats Torpedo Bay as a look,
  // not a swim. Any stop the route does not mention keeps its normal time.
  function dwellFor(s) {
    var d = (currentRoute().dwell || {})[s.slug];
    return d || s.dwell_min || 10;
  }

  function buildItinerary() {
    var stops = selectedStops();
    var sun = sunNow();
    var t = state.startMin;
    var rows = [], walkMin = 0, walkM = 0, dwellMin = 0;

    for (var i = 0; i < stops.length; i++) {
      var s = stops[i], leg = null;
      if (i > 0) {
        leg = legBetween(stops[i - 1], s);
        t += leg.min;
        walkMin += leg.min;
        walkM += leg.m;
      }
      var arrive = t;
      var dwell = dwellFor(s);
      t += dwell;
      dwellMin += dwell;
      rows.push({
        stop: s, leg: leg, arrive: arrive, depart: t,
        open: openAt(s, state.day, arrive),
        opensAt: opensNext(s, state.day, arrive),
        afterDark: !!s.daylight_only && arrive > sun.sunset
      });
    }
    return {
      rows: rows, sun: sun,
      total: rows.length ? (t - state.startMin) : 0,
      walkMin: walkMin, walkM: walkM, dwellMin: dwellMin,
      finish: rows.length ? t : state.startMin
    };
  }

  /* ------------------------------------------------------------------ render */
  function currentRoute() {
    return DATA.routes.filter(function (r) { return r.id === state.routeId; })[0] || DATA.routes[0];
  }

  function renderDurations() {
    var host = $('durSeg');
    host.innerHTML = DATA.routes.map(function (r) {
      return '<button type="button" data-route="' + esc(r.id) + '" aria-pressed="' +
             (r.id === state.routeId) + '">' +
             '<span class="big">' + esc(tc(r.label)) + '</span>' +
             '<span class="sml">' + esc(tc(r.sub || '')) + '</span></button>';
    }).join('');
    host.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () { applyRoute(b.dataset.route); });
    });
  }

  function applyRoute(id) {
    var r = DATA.routes.filter(function (x) { return x.id === id; })[0];
    if (!r) return;
    state.routeId = id;
    state.on = {};
    r.stops.forEach(function (slug) {
      if (DATA._bySlug[slug]) state.on[slug] = true;
      else if (window.console) console.warn('Route "' + id + '" names an unknown stop: ' + slug);
    });
    if (state.daylight) trimToDaylight();
    renderAll();
  }

  // "Finish in daylight": walk backwards from the end dropping the stops that
  // would land after sunset, viewpoints first, until the finish fits.
  function trimToDaylight() {
    var guard = 0;
    while (guard++ < 40) {
      var it = buildItinerary();
      if (!it.rows.length || it.finish <= it.sun.sunset) return;
      var victim = null;
      for (var i = it.rows.length - 1; i >= 0; i--) {
        if (!it.rows[i].stop.essential) { victim = it.rows[i].stop.slug; break; }
      }
      if (!victim) return;
      delete state.on[victim];
    }
  }

  function renderChooser() {
    var host = $('chooserGroups');
    var cats = {};
    DATA.stops.forEach(function (s) { (cats[s.cat] = cats[s.cat] || []).push(s); });

    // Categories in walking-sense order, stops inside each strictly alphabetical,
    // which is what was asked for and is also how you find a name you half remember.
    var order = DATA.cat_order || Object.keys(cats);
    host.innerHTML = order.filter(function (c) { return cats[c]; }).map(function (c) {
      var list = cats[c].slice().sort(function (a, b) { return a.name.localeCompare(b.name, 'en'); });
      return '<div class="cat-group"><h4>' + esc(catLabel(c)) + '</h4>' +
        '<div class="toggle-list">' + list.map(function (s) {
          return '<button type="button" class="toggle" data-toggle="' + esc(s.slug) + '" aria-pressed="' +
            (!!state.on[s.slug]) + '">' +
            '<span class="box" aria-hidden="true">' + (state.on[s.slug] ? '&#10003;' : '') + '</span>' +
            '<span class="nm">' + esc(tc(s.name)) + '</span>' +
            '<span class="mn">' + t('{n} min', { n: dwellFor(s) }) + '</span></button>';
        }).join('') + '</div></div>';
    }).join('');

    host.querySelectorAll('[data-toggle]').forEach(function (b) {
      b.addEventListener('click', function () {
        var slug = b.dataset.toggle;
        if (state.on[slug]) delete state.on[slug]; else state.on[slug] = true;
        renderAll();
      });
    });

    // Count what is actually on the walk, not what is in the state object, so
    // this can never disagree with the number of stops drawn below it.
    var n = selectedStops().length;
    $('chooserCount').textContent = t('({n} of {total} selected)', { n: n, total: DATA.stops.length });
  }

  function renderSun(it) {
    var s = it.sun, bits = [];
    bits.push('<span>' + t('Sunrise <b>{time}</b>', { time: fmtMin(s.sunrise) }) + '</span>');
    bits.push('<span>' + t('Sunset <b>{time}</b>', { time: fmtMin(s.sunset) }) + '</span>');
    bits.push('<span>' + t('Golden hour from <b>{time}</b>', { time: fmtMin(s.goldenStart) }) + '</span>');
    if (it.rows.length) {
      var left = s.sunset - it.finish;
      if (left >= 0) {
        bits.push('<span>' + t('You would finish <b>{dur}</b> before sunset.', { dur: fmtDur(left) }) + '</span>');
      } else if (it.finish <= s.duskEnd) {
        // Between sunset and civil dusk it is past golden hour but still light
        // enough to walk. Worth saying, rather than a flat warning that makes a
        // perfectly fine 6pm finish look dangerous.
        bits.push('<span class="sun-warn">' +
                  t('You would finish {dur} after sunset. Still light enough to walk until about {time}, but you will miss the view from the hill.',
                    { dur: fmtDur(-left), time: fmtMin(s.duskEnd) }) + '</span>');
      } else {
        bits.push('<span class="sun-warn">' +
                  t('You would finish in the dark, after {time}. Start earlier, or tap Finish in daylight.',
                    { time: fmtMin(s.duskEnd) }) + '</span>');
      }
    }
    $('sunStrip').innerHTML = bits.join('');
  }

  function renderSummary(it) {
    var r = currentRoute(), target = r ? r.mins : 0;
    var over = target && it.total > target + 15;
    var el = $('summary');
    if (!it.rows.length) {
      el.innerHTML = '<span class="hint">' + t('No stops selected. Tap a duration above, or open Your stops and tick a few.') + '</span>';
      return;
    }
    el.innerHTML =
      '<span>' + t('{dur} total', { dur: '<span class="num' + (over ? ' over' : '') + '">' + fmtDur(it.total) + '</span>' }) + '</span>' +
      '<span>' + (it.rows.length === 1 ? t('{n} stop', { n: 1 }) : t('{n} stops', { n: it.rows.length })) + '</span>' +
      '<span>' + t('{km} km walking', { km: (it.walkM / 1000).toFixed(1) }) + '</span>' +
      '<span>' + t('Finish about <b>{time}</b>', { time: fmtMin(it.finish) }) + '</span>' +
      (over ? '<span class="over">' + t('That is longer than the {route} you picked. Untick a stop or two.', { route: esc(tc(r.label)) }) +
              '</span>' : '');
  }

  function renderList(it) {
    var host = $('stopList');
    if (!it.rows.length) {
      host.innerHTML = '<li class="hint" style="padding:16px 4px;">' + t('Nothing selected yet.') + '</li>';
      return;
    }
    host.innerHTML = it.rows.map(function (row, i) {
      var s = row.stop, out = '';
      if (row.leg && !row.leg.unknown) {
        out += '<li class="leg"><span class="line"></span>' +
               t('{n} min walk', { n: Math.round(row.leg.min) }) +
               (row.leg.m ? ' &middot; ' + t('{n} m', { n: Math.round(row.leg.m) }) : '') +
               (row.leg.approx ? ' ' + t('(approx)') : '') + '</li>';
      }
      var arrive = t('Arrive about {time}', { time: fmtMin(row.arrive) });
      var shut = false;
      if (row.open === false) {
        shut = true;
        arrive += ' &middot; ' + (row.opensAt ? t('shut, opens {time}', { time: fmtMin(row.opensAt) })
                                              : t('closed {day}', { day: dayName(state.day) }));
      }
      if (row.afterDark) { shut = true; arrive += ' &middot; ' + t('after dark'); }

      out += '<li><button type="button" class="stop' + (state.nearSlug === s.slug ? ' near' : '') +
        '" data-open="' + esc(s.slug) + '">' +
        '<span class="no">' + (i + 1) + '</span>' +
        '<span class="body">' +
          (state.nearSlug === s.slug ? '<span class="near-flag">' + t('You are here') + '</span><br>' : '') +
          '<span class="nm">' + esc(tc(s.name)) + '</span>' +
          '<span class="meta">' + esc(s.short ? tc(s.short) : ((DATA.cat_labels && DATA.cat_labels[s.cat]) ? catLabel(s.cat) : '')) +
            (s.google_rating ? ' &middot; &#9733; ' + s.google_rating +
              (s.review_count ? ' (' + s.review_count + ')' : '') : '') +
            (s.free ? ' &middot; ' + t('Free') : '') + '</span>' +
          '<span class="arrive' + (shut ? ' shut' : '') + '">' + arrive + '</span>' +
        '</span>' +
        photoImg(s.photo, 'thumb', '', true) +
        '</button></li>';

      var closed = closedNote(s);
      if (closed) out += '<li><p class="tip-row"><strong>' + esc(closed) + '</strong></p></li>';
      if (s.tip) out += '<li><p class="tip-row">' + esc(tc(s.tip)) + '</p></li>';
      return out;
    }).join('');

    host.querySelectorAll('[data-open]').forEach(function (b) {
      b.addEventListener('click', function () { openStop(b.dataset.open); });
    });
  }

  /* --------------------------------------------------------------------- map */
  function ensureMap() {
    if (MAP) return MAP;
    MAP = L.map('map', { scrollWheelZoom: false, tap: true, zoomControl: false })
           .setView([DEVONPORT.lat, DEVONPORT.lng], 15);
    // Leaflet's own zoom control, added by hand only so its button titles translate.
    L.control.zoom({ zoomInTitle: t('Zoom in'), zoomOutTitle: t('Zoom out') }).addTo(MAP);
    var tiles = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap'
    });
    if (AMAP_ON) watchTiles(tiles);
    tiles.addTo(MAP);
    MAP.on('click', function () { /* keeps taps from falling through to the page */ });
    LAYER = L.layerGroup().addTo(MAP);
    return MAP;
  }

  // Chinese mode only. OpenStreetMap tiles are blocked for China-routed phones,
  // which leaves a blank grey map, so after about 6 seconds without a single
  // tile, lay a small notice over the map with an Amap link to the ferry
  // terminal, where every visitor starts. Counted from the first tile request,
  // not the first tileerror, because a firewall often stalls a request for far
  // longer than 6 s before it errors. The notice goes as soon as any tile loads.
  function watchTiles(layer) {
    var loaded = false, timer = null, box = null;
    function show() {
      if (loaded || box || !MAP) return;
      var f = stopBySlug(AMAP_FERRY.slug) || AMAP_FERRY;
      var lat = typeof f.lat === 'number' ? f.lat : AMAP_FERRY.lat, lng = typeof f.lng === 'number' ? f.lng : AMAP_FERRY.lng;
      box = L.DomUtil.create('div', 'amap-fallback', MAP.getContainer());
      box.setAttribute('role', 'status');
      box.innerHTML = '<span>地图无法加载？<a href="' + esc(amapUrl(tc(f.name), lat, lng)) +
        '" target="_blank" rel="noopener" data-amap-venue="' + esc(f.name) + '">请用高德地图打开</a></span>' +
        '<button type="button" aria-label="关闭">&times;</button>';
      L.DomEvent.disableClickPropagation(box);
      L.DomEvent.disableScrollPropagation(box);
      box.querySelector('button').addEventListener('click', function () { if (box) { box.remove(); box = null; } });
    }
    function arm() { if (!timer && !loaded) timer = setTimeout(show, 6000); }
    layer.on('loading tileerror', arm);
    layer.on('tileload', function () {
      loaded = true; clearTimeout(timer);
      if (box) { box.remove(); box = null; }
    });
  }

  function renderMap(it) {
    if (typeof L === 'undefined') { $('mapNote').textContent = t('Map unavailable. The stop list below still works.'); return; }
    ensureMap();
    LAYER.clearLayers();
    if (LINE) { MAP.removeLayer(LINE); LINE = null; }

    var pts = [];
    // The drawn line follows the precomputed footpath geometry where we have it,
    // so it hugs the waterfront path rather than cutting across the harbour.
    var path = [], prevPlaced = null;
    it.rows.forEach(function (row, i) {
      var s = row.stop;
      if (!placed(s)) return;
      if (row.leg && row.leg.geom && row.leg.geom.length) {
        path = path.concat(row.leg.geom);
      } else if (prevPlaced) {
        path.push([prevPlaced.lat, prevPlaced.lng], [s.lat, s.lng]);
      }
      prevPlaced = s;
      var icon = L.divIcon({
        className: '', html: '<div class="pin">' + (i + 1) + '</div>',
        iconSize: [30, 30], iconAnchor: [15, 15]
      });
      var mk = L.marker([s.lat, s.lng], { icon: icon, title: tc(s.name) }).addTo(LAYER);
      mk.bindPopup(
        '<b>' + esc(tc(s.name)) + '</b><br>' +
        esc(tc(s.short || '')) + '<br>' +
        (s.google_rating ? '<span class="pop-rating">&#9733; ' + s.google_rating +
          (s.review_count ? ' <span>' + t('({n} Google reviews)', { n: s.review_count }) + '</span>' : '') + '</span><br>' : '') +
        '<span style="color:#5a6478;">' + t('Arrive about {time}', { time: fmtMin(row.arrive) }) + '</span><br>' +
        '<div class="pop-actions">' +
          (s.google_maps_url ? '<a class="pop-btn pop-gmaps" href="' + esc(s.google_maps_url) +
            '" target="_blank" rel="noopener">' + t('Open in Google Maps') + '</a>' +
            amapLink('pop-btn pop-amap', tc(s.name), s.name, s.lat, s.lng) : '') +
          '<button type="button" class="pop-btn pop-more" data-pop="' + esc(s.slug) + '">' + t('More about this stop') + '</button>' +
        '</div>',
        // keep the popup clear of the zoom buttons in the top-left corner
        { autoPanPaddingTopLeft: L.point(56, 16) }
      );
      pts.push([s.lat, s.lng]);

      // The choices behind a "pick one" stop get small lettered pins, so the
      // visitor can see where each one is before deciding.
      pickShops(s).forEach(function (o, k) {
        if (typeof o.lat !== 'number' || typeof o.lng !== 'number') return;
        var pi = L.divIcon({
          className: '', html: '<div class="pin pick-pin">' + PICK_LETTERS.charAt(k) + '</div>',
          iconSize: [22, 22], iconAnchor: [11, 11]
        });
        L.marker([o.lat, o.lng], { icon: pi, title: o.name, zIndexOffset: -100 }).addTo(LAYER)
          .bindPopup('<b>' + esc(o.name) + '</b><br>' +
            '<span style="color:#5a6478;">' + t('Op shop option {letter}', { letter: PICK_LETTERS.charAt(k) }) + ' &middot; ' + esc(opHoursToday(o)) + '</span>' +
            '<div class="pop-actions">' +
              (o.google_maps_url ? '<a class="pop-btn pop-gmaps" href="' + esc(o.google_maps_url) +
                '" target="_blank" rel="noopener">' + t('Open in Google Maps') + '</a>' +
                amapLink('pop-btn pop-amap', o.name, o.name, o.lat, o.lng) : '') +
            '</div>', { autoPanPaddingTopLeft: L.point(56, 16) });
      });
    });

    if (path.length > 1) {
      LINE = L.polyline(path, { color: '#c2432f', weight: 5, opacity: .85, lineJoin: 'round' }).addTo(MAP);
    }
    if (pts.length) {
      MAP.fitBounds(L.latLngBounds(pts).pad(0.18), { animate: false });
    }
  }

  // Leaflet popups are rebuilt each open, so the button is wired by delegation.
  document.addEventListener('click', function (e) {
    var t = e.target.closest && e.target.closest('[data-pop]');
    if (t) openStop(t.dataset.pop);
  });

  // Days a stop is shut that its weekly hours don't show. Each note goes by itself after
  // `until`, NZ time. Add the wording to i18n/zh.json too.
  var CLOSED_NOTES = { dulcie: { until: '2027-01-02', text: 'Shut on 1 and 2 January.' } };
  function closedNote(s) {
    var n = CLOSED_NOTES[s.slug];
    if (!n || new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(new Date()) > n.until) return '';
    return t(n.text);
  }

  /* ------------------------------------------------------------ stop detail */
  function hoursTable(s) {
    if (!s.hours) return '<p class="hint">' + t('Hours not listed. Worth a quick check before you set off.') + '</p>';
    return '<table class="hours-tbl"><tbody>' + ['mon','tue','wed','thu','fri','sat','sun'].map(function (k) {
      var h = s.hours[k];
      var txt = !Array.isArray(h) ? t('Not listed')
              : !h.length ? t('Closed')
              : (h.length === 1 && hhmmToMin(h[0][0]) === 0 && hhmmToMin(h[0][1]) >= 1439) ? t('Open 24 hours')
              : h.map(function (p) {
                  return t('{from} to {to}', { from: fmtMin(hhmmToMin(p[0])), to: fmtMin(hhmmToMin(p[1])) });
                }).join(t(', '));
      return '<tr' + (k === state.day ? ' class="now"' : '') + '><td>' +
             dayShort(k) + '</td><td>' + esc(txt) + '</td></tr>';
    }).join('') + '</tbody></table>';
  }

  function reviewsBlock(s) {
    if (!s.reviews || !s.reviews.length) return '';
    return '<div class="sec-title">' + t('What people say on Google') + '</div>' +
      s.reviews.map(function (r) {
        return '<div class="rev"><p>&ldquo;' + esc(tc(r.quote)) + '&rdquo;</p>' +
          '<p class="who">' + esc(r.author || t('Google review')) +
          (r.rating ? ' &middot; ' + r.rating + '&#9733;' : '') + '</p></div>';
      }).join('') +
      (s.google_maps_url ? '<p class="hint"><a href="' + esc(s.google_maps_url) +
        '" target="_blank" rel="noopener">' + t('Read all {n} reviews on Google', { n: s.review_count || '' }) +
        '</a></p>' : '');
  }

  function socialBlock(slug) {
    var key = SLUG_PREFIX + slug;
    return '<div class="sec-title">' + t('Rate this stop') + '</div>' +
      '<div class="vr" data-vr-slug="' + esc(key) + '">' +
        '<div class="vr-stars" role="group" aria-label="' + esc(t('Rate this stop out of 5')) + '">' +
          [1,2,3,4,5].map(function (i) {
            return '<button type="button" class="vr-star" data-star="' + i +
                   '" aria-label="' + esc(i > 1 ? t('{n} stars', { n: i }) : t('{n} star', { n: i })) + '">&#9733;</button>';
          }).join('') +
        '</div><div class="vr-summary" data-vr-summary>' + t('Loading...') + '</div></div>' +
      '<div class="sec-title">' + t('Comments') + '</div>' +
      '<div class="vc" data-vc-slug="' + esc(key) + '">' +
        '<div class="vc-list" data-vc-list><p class="hint">' + t('Loading comments...') + '</p></div>' +
        '<form class="vc-form" data-vc-form>' +
          '<input type="text" class="vc-hp" name="hp" tabindex="-1" autocomplete="off" aria-hidden="true">' +
          '<textarea class="vc-input" data-vc-input maxlength="1000" rows="2" ' +
            'placeholder="' + esc(t('Been here? Leave a tip for the next person. No account needed')) + '"></textarea>' +
          '<div class="vc-row"><span class="vc-note" data-vc-note>' + t('Posts instantly, be kind') + '</span>' +
          '<button type="submit" class="btn primary small vc-submit">' + t('Post') + '</button></div>' +
        '</form></div>';
  }

  // A "pick one" stop (the op shops) lists its choices by slug from DATA.opshops.
  function pickShops(s) {
    if (!s || !s.pick) return [];
    return s.pick.map(function (slug) {
      return (DATA.opshops || []).filter(function (o) { return (o.slug || slugify(o.name)) === slug; })[0];
    }).filter(Boolean);
  }
  var PICK_LETTERS = 'ABC';

  // Op shop hours come as "10:00-16:00" or "Closed", not the stop format.
  function opHoursToday(o) {
    var h = o.hours && o.hours[state.day];
    if (!h) return t('Hours not listed');
    if (!/\d/.test(h)) return t('Closed {day}', { day: dayName(state.day) });
    var p = h.split('-');
    return t('Open {from} to {to} {day}', { from: fmtMin(hhmmToMin(p[0])), to: fmtMin(hhmmToMin(p[1])), day: dayName(state.day) });
  }

  // The op shop data keeps that "10:00-16:00" / "Closed" format (opHoursToday
  // reads it), but the detail table reads the stop format, [["10:00","16:00"]]
  // per day and [] for closed. Convert for the table only. A value that does
  // not parse is left out, so it shows as "Not listed" rather than "Closed".
  function opHoursForTable(h) {
    if (!h) return null;
    var out = {};
    ['mon','tue','wed','thu','fri','sat','sun'].forEach(function (k) {
      var v = h[k];
      if (Array.isArray(v)) { out[k] = v; return; }
      if (v == null || v === '') return;
      if (!/\d/.test(v)) { out[k] = []; return; }
      var spans = String(v).split(/\s*,\s*/).map(function (r) {
        return r.split(/\s*-\s*/);
      }).filter(function (p) {
        return p.length === 2 && /^\d{1,2}:\d{2}$/.test(p[0]) && /^\d{1,2}:\d{2}$/.test(p[1]);
      });
      if (spans.length) out[k] = spans;
    });
    return out;
  }

  function pickBlock(s) {
    var shops = pickShops(s);
    if (!shops.length) return '';
    return '<div class="sec-title">' + t('Pick one') + '</div>' +
      shops.map(function (o, i) {
        var oslug = o.slug || slugify(o.name);
        return '<div class="op">' +
          '<h4><span class="pin pick-pin inline">' + PICK_LETTERS.charAt(i) + '</span> ' +
          '<button type="button" class="op-open" data-opshop="' + esc(oslug) + '">' + esc(o.name) + '</button></h4>' +
          '<p class="op-meta">' + esc(o.address || '') +
            (o.walk_from_wharf_min ? ' &middot; ' + t('{n} min from the wharf', { n: o.walk_from_wharf_min }) : '') + '<br>' +
            (o.google_rating ? '&#9733; ' + o.google_rating + (o.review_count ? ' ' + (o.review_count === 1 ? t('({n} Google review)', { n: 1 }) : t('({n} Google reviews)', { n: o.review_count })) + ' &middot; ' : ' &middot; ') : '') +
            esc(opHoursToday(o)) + '</p>' +
          (o.google_maps_url ? '<a class="btn small" href="' + esc(o.google_maps_url) +
            '" target="_blank" rel="noopener">' + t('Open in Google Maps') + '</a>' +
            amapLink('btn small', o.name, o.name, o.lat, o.lng) : '') +
        '</div>';
      }).join('') +
      '<p class="hint">' + t('The rest are under the Op shops button at the top.') + '</p>';
  }

  // Shared by tour stops and op shops. An op shop is the same shape of thing
  // from the visitor's point of view (a place, a rating, some reviews, a
  // write-up, directions), it just is not on the numbered walk, so it has no
  // arrival time and no daylight logic.
  function detailHtml(s, row) {
    var stats = [];
    if (s.google_rating) stats.push('<span class="chip g">&#9733; ' + s.google_rating +
      (s.review_count ? ' &middot; ' + t('{n} Google reviews', { n: s.review_count }) : '') + '</span>');
    if (s.free) stats.push('<span class="chip free">' + t('Free') + '</span>');
    else if (s.cost) stats.push('<span class="chip">' + esc(tc(s.cost)) + '</span>');
    stats.push('<span class="chip">' + t('Allow {n} min', { n: dwellFor(s) }) + '</span>');
    if (row) stats.push('<span class="chip">' + t('Arrive about {time}', { time: fmtMin(row.arrive) }) + '</span>');

    var openLine = '';
    if (row && row.open === false) {
      openLine = '<p class="tip-row" style="margin-top:12px;">' +
        (row.opensAt ? t('Shut when you would get here. Opens {time} on {day}.', { time: fmtMin(row.opensAt), day: dayName(state.day) })
                     : t('Shut when you would get here on {day}.', { day: dayName(state.day) })) + '</p>';
    }

    // Order matters and was specified: photo, name, the Google reviews, then the
    // write-up explaining why this stop earned its place.
    return photoImg(s.photo, 'mh-photo', tc(s.name), false) +
      (s.photo ? photoCredit(s.photo_credit) : '') +
      '<span class="mh-cat">' + esc(catLabel(s.cat)) + '</span>' +
      '<h2 class="mh-name" id="stopModalName">' + esc(tc(s.name)) + '</h2>' +
      '<p class="mh-meta">' + esc(s.address || 'Devonport, Auckland') + '</p>' +
      '<div class="mh-stats">' + stats.join('') + '</div>' +
      openLine +
      (closedNote(s) ? '<p class="tip-row" style="margin-top:12px;"><strong>' + esc(closedNote(s)) + '</strong></p>' : '') +
      reviewsBlock(s) +
      (s.writeup
        ? '<div class="sec-title">' + t('Why it is on the walk') + '</div>' +
          s.writeup.split('\n\n').map(function (p) { return '<p class="why">' + esc(tc(p)) + '</p>'; }).join('')
        : '') +
      (s.tip ? '<p class="tip-row" style="margin-top:12px;">' + esc(tc(s.tip)) + '</p>' : '') +
      // Access matters more than usual here: a good share of the audience is
      // older, and some of these stops are a genuine climb or have a step at
      // the door. Say it plainly where we know it, say nothing where we do not.
      (s.access || s.access_note
        ? '<div class="sec-title">' + t('Getting in') + '</div><p class="why">' +
          esc(tc(s.access_note || s.access)) + '</p>'
        : '') +
      (s.pick ? pickBlock(s) : '<div class="sec-title">' + t('Opening hours') + '</div>' + hoursTable(s)) +
      '<div class="mh-actions">' +
        (s.google_maps_url ? '<a class="btn primary" href="' + esc(s.google_maps_url) +
          '" target="_blank" rel="noopener">' + t('Open in Google Maps') + '</a>' +
          amapLink('btn', tc(s.name), s.name, s.lat, s.lng) : '') +
        (s.website ? '<a class="btn" href="' + esc(s.website) + '" target="_blank" rel="noopener">' + t('Website') + '</a>' : '') +
        (s.phone ? '<a class="btn" href="tel:' + esc(s.phone.replace(/\s/g, '')) + '">' + t('Call') + '</a>' : '') +
      '</div>' +
      socialBlock(s.slug);
  }

  function openStop(slug) {
    var s = stopBySlug(slug);
    if (!s) return;
    var it = buildItinerary();
    var row = it.rows.filter(function (r) { return r.stop.slug === slug; })[0];
    $('stopModalBody').innerHTML = detailHtml(s, row);
    $('stopModalBody').querySelectorAll('[data-opshop]').forEach(function (b) {
      b.addEventListener('click', function () { openOpShop(b.dataset.opshop); });
    });
    openModal('stopModal');
    if (window.hydrateSocial) window.hydrateSocial($('stopModalBody'));
    if (window.gtag) gtag('event', 'tour_stop_open', { stop: s.slug });
  }

  function openOpShop(slug) {
    var o = (DATA.opshops || []).filter(function (x) {
      return (x.slug || slugify(x.name)) === slug;
    })[0];
    if (!o) return;
    // The op shop modal opens on top of the op shop list, so closing it drops
    // the visitor back into the list rather than back to the whole page.
    var rec = {
      slug: 'opshop-' + slug, name: o.name, cat: 'opshop', address: o.address,
      google_rating: o.google_rating, review_count: o.review_count,
      google_maps_url: o.google_maps_url, website: o.website, phone: o.phone,
      lat: o.lat, lng: o.lng,   // only read by the Chinese-mode Amap link
      hours: opHoursForTable(o.hours), photo: o.photo, photo_credit: o.photo_credit,
      reviews: o.reviews || [],
      writeup: o.writeup || '', free: false, dwell_min: o.dwell_min || 20,
      access_note: o.access_note || null, tip: o.caveat || ''
    };
    $('stopModalBody').innerHTML = detailHtml(rec, null);
    openModal('stopModal');
    if (window.hydrateSocial) window.hydrateSocial($('stopModalBody'));
    if (window.gtag) gtag('event', 'tour_opshop_open', { shop: slug });
  }

  /* ---------------------------------------------------------------- op shops */
  function openOpShops() {
    var all = (DATA.opshops || []).slice().sort(function (a, b) { return a.name.localeCompare(b.name, 'en'); });
    // Alphabetical, but split first: a 71 minute walk to Hauraki is a bus trip,
    // not an op shop crawl, and burying it in one alphabetical run would send
    // somebody off across the peninsula without realising.
    var core = all.filter(function (o) { return o.in_village !== false; });
    var away = all.filter(function (o) { return o.in_village === false; });

    function card(o) {
        var oslug = o.slug || slugify(o.name);
        return '<div class="op">' +
          '<h4><button type="button" class="op-open" data-opshop="' + esc(oslug) + '">' +
            esc(o.name) + '</button></h4>' +
          '<p class="op-meta">' + esc(o.address || '') +
            (o.walk_from_wharf_min ? ' &middot; ' + t('{n} min from the wharf', { n: o.walk_from_wharf_min }) : '') +
            (o.google_rating ? ' &middot; &#9733; ' + o.google_rating +
              (o.review_count ? ' (' + o.review_count + ')' : '') : '') + '</p>' +
          (o.caveat ? '<p class="tip-row" style="margin-bottom:8px;">' + esc(tc(o.caveat)) + '</p>' : '') +
          (o.reviews || []).slice(0, 2).map(function (r) {
            return '<div class="rev"><p>&ldquo;' + esc(tc(r.quote)) + '&rdquo;</p>' +
              '<p class="who">' + esc(r.author || t('Google review')) +
              (r.rating ? ' &middot; ' + r.rating + '&#9733;' : '') + '</p></div>';
          }).join('') +
          '<div class="mh-actions">' +
            (o.google_maps_url ? '<a class="btn small primary" href="' + esc(o.google_maps_url) +
              '" target="_blank" rel="noopener">' + t('Open in Google Maps') + '</a>' +
              amapLink('btn small', o.name, o.name, o.lat, o.lng) : '') +
            (o.website ? '<a class="btn small" href="' + esc(o.website) +
              '" target="_blank" rel="noopener">' + t('Website') + '</a>' : '') +
          '</div></div>';
    }

    $('opModalBody').innerHTML =
      '<h2 class="mh-name" id="opModalTitle" style="margin-top:14px;">' + t('Devonport op shops') + '</h2>' +
      (all.length
        ? '<p class="mh-meta">' + t('{n} in the village, all within a few minutes of the ferry. Most are run by volunteers, so the hours move around.', { n: core.length }) + '</p>' +
          core.map(card).join('') +
          (away.length
            ? '<div class="sec-title">' + t('Further out, if you have the day') + '</div>' +
              '<p class="mh-meta" style="margin-bottom:10px;">' + t('These are off the walk. The last one is a bus ride, not a stroll.') + '</p>' +
              away.map(card).join('')
            : '')
        : '<p class="hint">' + t('The op shop list is being checked. Back shortly.') + '</p>');

    $('opModalBody').querySelectorAll('[data-opshop]').forEach(function (b) {
      b.addEventListener('click', function () { openOpShop(b.dataset.opshop); });
    });
    openModal('opModal');
    if (window.gtag) gtag('event', 'tour_opshops_open');
  }

  /* ----------------------------------------------------------------- weather */
  // Open-Meteo: no key, permissive CORS, and it will not disappear behind a
  // paywall mid-season. If it fails we say so and hand the visitor MetService,
  // rather than showing a spinner forever.
  var WX_URL = 'https://api.open-meteo.com/v1/forecast' +
    '?latitude=-36.8322&longitude=174.7958' +
    '&current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_gusts_10m' +
    '&hourly=temperature_2m,precipitation_probability,weather_code' +
    '&daily=sunrise,sunset,uv_index_max' +
    // Two days, not one. With a single day the "next few hours" strip is empty
    // for anyone opening the page in the evening, because every hour in the
    // response is already in the past.
    '&forecast_days=2&timezone=Pacific%2FAuckland';

  // One shared, cached fetch. The weather button and the daylight strip both
  // want the same response, and a tourist reopening the panel three times in an
  // hour should not cost three calls. Twenty minutes is well inside how often
  // the underlying model updates, and it keeps us far under the free tier.
  var WX_CACHE_MIN = 20;
  var wxPromise = null;
  function getWeather(force) {
    if (wxPromise && !force) return wxPromise;
    var cached = null;
    try {
      cached = JSON.parse(localStorage.getItem('devo_wx') || 'null');
    } catch (e) {}
    if (!force && cached && (Date.now() - cached.at) < WX_CACHE_MIN * 60000) {
      wxPromise = Promise.resolve(cached.data);
      return wxPromise;
    }
    wxPromise = fetch(WX_URL).then(function (r) {
      if (!r.ok) throw new Error('http ' + r.status);
      return r.json();
    }).then(function (d) {
      try { localStorage.setItem('devo_wx', JSON.stringify({ at: Date.now(), data: d })); } catch (e) {}
      return d;
    }).catch(function (err) {
      wxPromise = null;                    // let a later tap try again
      if (cached) return cached.data;      // stale beats nothing
      throw err;
    });
    return wxPromise;
  }

  // Fired once on load, quietly. If it lands, the daylight strip switches to
  // Open-Meteo's sunrise and sunset. If it does not, nothing visible happens.
  function primeSun() {
    getWeather(false).then(function (d) {
      if (!d || !d.daily || !d.daily.sunrise) return;
      // Take the entry for today by name rather than assuming index 0, so a
      // response cached just before midnight does not label tomorrow's sunset
      // as today's.
      var i = d.daily.time.indexOf(nzDateKey(new Date()));
      if (i < 0) return;
      SUN_NET = {
        day: d.daily.time[i],
        sunrise: hhmmToMin(d.daily.sunrise[i].slice(11, 16)),
        sunset: hhmmToMin(d.daily.sunset[i].slice(11, 16))
      };
      renderSun(buildItinerary());
    }).catch(function () { /* local sun times already on screen */ });
  }

  var WX_TEXT = {
    0:'Clear', 1:'Mostly clear', 2:'Partly cloudy', 3:'Overcast', 45:'Fog', 48:'Fog',
    51:'Light drizzle', 53:'Drizzle', 55:'Heavy drizzle', 61:'Light rain', 63:'Rain',
    65:'Heavy rain', 66:'Freezing rain', 67:'Freezing rain', 71:'Snow', 73:'Snow', 75:'Snow',
    80:'Showers', 81:'Showers', 82:'Heavy showers', 95:'Thunderstorm', 96:'Thunderstorm', 99:'Thunderstorm'
  };

  function openWeather() {
    $('wxBody').innerHTML = '<h2 class="mh-name" id="wxTitle" style="margin-top:14px;">' + t('Devonport right now') + '</h2>' +
      '<p class="hint">' + t('Checking...') + '</p>';
    openModal('wxModal');
    getWeather(false).then(function (d) {
      var c = d.current || {};
      // Open-Meteo returns wall-clock strings with no offset, e.g. "2026-08-30T06:00".
      // Because timezone=Pacific/Auckland was requested they are already NZ local
      // time, so they must be compared as strings against NZ local time and never
      // passed to new Date(), which would read them as the viewer's own timezone.
      // That is the difference between right and an hour out for anyone planning
      // the trip from overseas.
      var p = nzParts(new Date());
      var nowKey = p.y + '-' + pad2(p.m) + '-' + pad2(p.d) + 'T' +
                   pad2(Math.floor(p.min / 60)) + ':' + pad2(p.min % 60);
      var hours = [];
      if (d.hourly && d.hourly.time) {
        for (var i = 0; i < d.hourly.time.length && hours.length < 8; i++) {
          if (d.hourly.time[i] < nowKey) continue;
          hours.push({
            t: hhmmToMin(d.hourly.time[i].slice(11, 16)),
            temp: Math.round(d.hourly.temperature_2m[i]),
            rain: d.hourly.precipitation_probability ? d.hourly.precipitation_probability[i] : null
          });
        }
      }
      $('wxBody').innerHTML =
        '<h2 class="mh-name" id="wxTitle" style="margin-top:14px;">' + t('Devonport right now') + '</h2>' +
        '<div class="wx-now"><span class="wx-temp">' + Math.round(c.temperature_2m) + '&deg;</span>' +
        '<span><b>' + esc(WX_TEXT[c.weather_code] ? t(WX_TEXT[c.weather_code]) : t('See forecast')) + '</b><br>' +
        '<span class="hint">' + t('Feels like {temp}&deg; &middot; wind {wind} km/h', {
          temp: Math.round(c.apparent_temperature), wind: Math.round(c.wind_speed_10m) }) +
        (c.wind_gusts_10m ? t(', gusting {n}', { n: Math.round(c.wind_gusts_10m) }) : '') +
        (d.daily && d.daily.uv_index_max ? ' &middot; UV ' + Math.round(d.daily.uv_index_max[0]) : '') +
        '</span></span></div>' +
        (d.daily && d.daily.uv_index_max && d.daily.uv_index_max[0] >= 8
          ? '<p class="tip-row" style="margin-top:12px;">' + t('UV is extreme today. There is almost no shade on Mount Victoria or on the beach, so take a hat and sunscreen.') + '</p>'
          : '') +
        (hours.length ? '<div class="sec-title">' + t('Next few hours') + '</div><div class="wx-hours">' +
          hours.map(function (h) {
            // "4pm" in English; a 24-hour clock keeps its ":00" so "16" is not left bare.
            return '<div class="wx-h"><div>' + (H24 ? fmtMin(h.t) : fmtMin(h.t).replace(':00', '')) + '</div>' +
              '<div class="t">' + h.temp + '&deg;</div>' +
              (h.rain != null ? '<div class="hint">' + h.rain + '%</div>' : '') + '</div>';
          }).join('') + '</div>' : '') +
        // Attribution is required by Open-Meteo's CC BY 4.0 licence and has to sit
        // next to the data, not buried in a page footer.
        '<p class="wx-src">' + t('{openmeteo}, which serves New Zealand from the ECMWF and other global models. For an official warning or a marine forecast use {metservice}.', {
          openmeteo: '<a href="https://open-meteo.com/" target="_blank" rel="noopener">' + t('Weather data by Open-Meteo.com') + '</a>',
          metservice: '<a href="https://www.metservice.com/towns-cities/locations/auckland" ' +
            'target="_blank" rel="noopener">MetService</a>' }) + '</p>';
    }).catch(function () {
      $('wxBody').innerHTML =
        '<h2 class="mh-name" id="wxTitle" style="margin-top:14px;">' + t('Devonport weather') + '</h2>' +
        '<p>' + t('Could not load the live forecast just now.') + '</p>' +
        '<div class="mh-actions">' +
        '<a class="btn primary" href="https://www.metservice.com/towns-cities/locations/auckland" target="_blank" rel="noopener">MetService</a>' +
        '<a class="btn" href="https://www.accuweather.com/en/nz/devonport/2568928/weather-forecast/2568928" target="_blank" rel="noopener">AccuWeather</a>' +
        '</div>';
    });
    if (window.gtag) gtag('event', 'tour_weather_open');
  }

  /* ------------------------------------------------------------------ modals */
  // Modals stack: an op shop detail opens on top of the op shop list. "Topmost"
  // has to mean most recently opened, not last in the document, because the stop
  // modal is declared before the op shop modal in the HTML. Keying off DOM order
  // meant Escape from an op shop closed the list underneath it and left the
  // detail stranded on screen.
  var modalStack = [];
  var focusStack = [];
  function openModal(id) {
    var m = $(id);
    if (modalStack.indexOf(m) < 0) {
      modalStack.push(m);
      focusStack.push(document.activeElement);
    }
    // Same reason for the paint order: every .modal shares z-index 1000, so
    // without this the op shop list (later in the HTML) covered the op shop
    // detail opened from it, and tapping a shop looked like it did nothing.
    m.style.zIndex = String(1000 + modalStack.indexOf(m));
    m.classList.add('open');
    document.body.style.overflow = 'hidden';
    var x = m.querySelector('[data-close]');
    if (x) x.focus();
  }
  function closeModal(m) {
    m.classList.remove('open');
    m.style.zIndex = '';
    var i = modalStack.indexOf(m);
    var restore = null;
    if (i >= 0) {
      modalStack.splice(i, 1);
      restore = focusStack.splice(i, 1)[0];
    }
    // Only release the page scroll once nothing is left open, or the list
    // underneath scrolls the page behind it.
    if (!modalStack.length) document.body.style.overflow = '';
    if (restore && restore.focus) restore.focus();
  }
  function closeTopModal() {
    if (modalStack.length) closeModal(modalStack[modalStack.length - 1]);
  }
  document.querySelectorAll('.modal').forEach(function (m) {
    m.addEventListener('click', function (e) {
      // Backdrop taps close. So does the big X. Two ways out, both large.
      if (e.target === m) closeModal(m);
      if (e.target.closest && e.target.closest('[data-close]')) closeModal(m);
    });
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    // Close the topmost only, so escape from an op shop detail returns to the
    // op shop list rather than dumping the visitor back to the page.
    closeTopModal();
  });

  /* ------------------------------------------- ratings and comments (shared) */
  (function () {
    function sbGet(path) {
      return fetch(SUPABASE_URL + '/rest/v1/' + path, {
        headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY }
      }).then(function (r) { return r.ok ? r.json() : []; }).catch(function () { return []; });
    }
    function deviceId() {
      var k = 'wd_device', v = localStorage.getItem(k);
      if (!v) {
        v = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now());
        localStorage.setItem(k, v);
      }
      return v;
    }
    function timeAgo(iso) {
      var s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
      if (s < 60) return t('just now');
      var m = Math.floor(s / 60); if (m < 60) return t('{n}m ago', { n: m });
      var h = Math.floor(m / 60); if (h < 24) return t('{n}h ago', { n: h });
      var d = Math.floor(h / 24); if (d < 7) return t('{n}d ago', { n: d });
      return new Date(iso).toLocaleDateString(I18N.lang === 'zh' ? 'zh-CN' : 'en-NZ', { day: 'numeric', month: 'short' });
    }
    function paint(wrap, v) {
      wrap.querySelectorAll('.vr-star').forEach(function (b) {
        b.classList.toggle('on', Number(b.dataset.star) <= v);
      });
    }
    function summaryText(avg, n) {
      return !n ? t('No ratings yet. Tap a star to be the first')
                : n === 1 ? t('<b>{avg}</b> &#9733; ({n} rating)', { avg: Number(avg).toFixed(1), n: n })
                : t('<b>{avg}</b> &#9733; ({n} ratings)', { avg: Number(avg).toFixed(1), n: n });
    }
    function hydrateRating(wrap) {
      var slug = wrap.dataset.vrSlug;
      var summary = wrap.querySelector('[data-vr-summary]');
      var mine = Number(localStorage.getItem('wd_vote_' + slug) || 0);
      var st = { avg: 0, count: 0 };
      sbGet('rating_summary?venue_slug=eq.' + encodeURIComponent(slug) + '&select=avg_stars,num_ratings')
        .then(function (rows) {
          if (rows && rows[0]) { st.avg = Number(rows[0].avg_stars) || 0; st.count = Number(rows[0].num_ratings) || 0; }
          summary.innerHTML = summaryText(st.avg, st.count);
          paint(wrap, mine || Math.round(st.avg));
        });
      wrap.querySelectorAll('.vr-star').forEach(function (star) {
        star.addEventListener('click', function () {
          var val = Number(star.dataset.star);
          paint(wrap, val); summary.textContent = t('Saving...');
          localStorage.setItem('wd_vote_' + slug, String(val));
          fetch('/.netlify/functions/rate', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ venue_slug: slug, stars: val, device_id: deviceId() })
          }).then(function (r) { return r.json(); }).then(function (res) {
            summary.innerHTML = (res && res.ok)
              ? summaryText(res.avg, res.count) + ' &middot; ' + t('you: {n}&#9733;', { n: val })
              : t('Could not save, try again');
          }).catch(function () { summary.innerHTML = t('Could not save, try again'); });
        });
      });
    }
    function commentHtml(c) {
      return '<div class="vc-item"><p>' + esc(c.body) + '</p><span class="vc-time">' + timeAgo(c.created_at) + '</span></div>';
    }
    function hydrateComments(wrap) {
      var slug = wrap.dataset.vcSlug;
      var list = wrap.querySelector('[data-vc-list]');
      var form = wrap.querySelector('[data-vc-form]');
      var input = wrap.querySelector('[data-vc-input]');
      var note = wrap.querySelector('[data-vc-note]');
      sbGet('comments?venue_slug=eq.' + encodeURIComponent(slug) +
            '&select=body,created_at&order=created_at.desc&limit=100').then(function (rows) {
        list.innerHTML = (rows && rows.length)
          ? rows.map(commentHtml).join('')
          : '<p class="hint">' + t('No comments yet. Say something.') + '</p>';
      });
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var b = (input.value || '').trim(); if (!b) return;
        var btn = form.querySelector('.vc-submit');
        btn.disabled = true; note.textContent = t('Posting...');
        fetch('/.netlify/functions/comment', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ venue_slug: slug, body: b, hp: form.querySelector('.vc-hp').value })
        }).then(function (r) { return r.json(); }).then(function (res) {
          btn.disabled = false;
          if (res && res.ok && res.comment) {
            if (list.querySelector('.hint')) list.innerHTML = '';
            list.insertAdjacentHTML('afterbegin', commentHtml(res.comment));
            input.value = ''; note.textContent = t('Posted, thanks');
          } else { note.textContent = (res && res.error) ? res.error : t('Could not post, try again'); }
        }).catch(function () { btn.disabled = false; note.textContent = t('Could not post, try again'); });
      });
    }
    window.hydrateSocial = function (root) {
      var vr = root.querySelector('[data-vr-slug]'); if (vr) hydrateRating(vr);
      var vc = root.querySelector('[data-vc-slug]'); if (vc) hydrateComments(vc);
    };
  })();

  /* ------------------------------------------------------------- where am I */
  function toggleLocate(btn) {
    if (WATCH != null) {
      navigator.geolocation.clearWatch(WATCH); WATCH = null;
      if (ME && MAP) { MAP.removeLayer(ME); ME = null; }
      state.nearSlug = null;
      btn.setAttribute('aria-pressed', 'false');
      btn.textContent = t('Show where I am');
      renderAll();
      return;
    }
    if (!navigator.geolocation) { btn.textContent = t('Location not available'); return; }
    btn.setAttribute('aria-pressed', 'true');
    btn.textContent = t('Finding you...');
    WATCH = navigator.geolocation.watchPosition(function (pos) {
      btn.textContent = t('Stop following me');
      var here = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      ensureMap();
      if (!ME) {
        ME = L.circleMarker([here.lat, here.lng], {
          radius: 8, color: '#fff', weight: 3, fillColor: '#0e7c7b', fillOpacity: 1
        }).addTo(MAP);
      } else { ME.setLatLng([here.lat, here.lng]); }
      // Nearest selected stop within 120 m gets flagged, which is what makes the
      // "walk up to it and tap" behaviour work without any beacons or nonsense.
      var best = null, bestD = 121;
      selectedStops().forEach(function (s) {
        if (!placed(s)) return;
        var d = haversine(here, s);
        if (d < bestD) { bestD = d; best = s.slug; }
      });
      if (best !== state.nearSlug) { state.nearSlug = best; renderList(buildItinerary()); }
    }, function () {
      btn.setAttribute('aria-pressed', 'false');
      btn.textContent = t('Could not get your location');
      WATCH = null;
    }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 });
  }

  /* ------------------------------------------------------------------ wiring */
  function renderAll() {
    var it = buildItinerary();
    renderDurations();
    renderChooser();
    renderSun(it);
    renderSummary(it);
    renderList(it);
    renderMap(it);
    saveState();
  }

  function saveState() {
    try {
      localStorage.setItem('devo_tour', JSON.stringify({
        routeId: state.routeId, on: state.on, startMin: state.startMin,
        day: state.day, daylight: state.daylight
      }));
    } catch (e) { /* private mode, no harm done */ }
  }
  function loadState() {
    try {
      var s = JSON.parse(localStorage.getItem('devo_tour') || 'null');
      if (!s || !s.on) return false;

      // Prune anything the current data no longer knows about. A returning
      // visitor's saved selection is from whatever the stop list looked like the
      // day they last used the page, and stops get renamed, split and dropped.
      // Without this the header counted seven selected stops while the walk drew
      // three, because four of the saved slugs no longer existed.
      var on = {}, kept = 0, lost = 0;
      Object.keys(s.on).forEach(function (slug) {
        if (DATA._bySlug[slug]) { on[slug] = true; kept++; } else { lost++; }
      });
      if (lost && window.console) {
        console.info('Dropped ' + lost + ' saved stop(s) that no longer exist.');
      }
      // If most of what they had is gone the saved walk is not really theirs any
      // more, so start clean rather than show them a mangled version of it.
      if (!kept || lost > kept) return false;

      state.on = on;
      state.routeId = (s.routeId && DATA.routes.some(function (r) { return r.id === s.routeId; }))
        ? s.routeId : state.routeId;
      if (typeof s.startMin === 'number' && s.startMin >= 0 && s.startMin < 1440) state.startMin = s.startMin;
      if (DAY_KEYS.indexOf(s.day) >= 0) state.day = s.day;
      state.daylight = !!s.daylight;
      return true;
    } catch (e) {}
    return false;
  }

  function wire() {
    $('startTime').value = pad2(Math.floor(state.startMin / 60)) + ':' + pad2(state.startMin % 60);
    $('startTime').addEventListener('change', function () {
      var v = this.value; if (!v) return;
      state.startMin = hhmmToMin(v);
      if (state.daylight) trimToDaylight();
      renderAll();
    });
    $('dayPick').value = state.day;
    $('dayPick').addEventListener('change', function () { state.day = this.value; renderAll(); });

    $('daylightBtn').addEventListener('click', function () {
      state.daylight = !state.daylight;
      this.setAttribute('aria-pressed', String(state.daylight));
      if (state.daylight) trimToDaylight();
      renderAll();
    });

    $('chooserToggle').addEventListener('click', function () {
      var body = $('chooserBody'), open = !body.hidden;
      body.hidden = open;
      this.setAttribute('aria-expanded', String(!open));
      $('chooserCaret').textContent = open ? t('Show') : t('Hide');
    });
    $('selAll').addEventListener('click', function () {
      DATA.stops.forEach(function (s) { state.on[s.slug] = true; }); renderAll();
    });
    $('selNone').addEventListener('click', function () { state.on = {}; renderAll(); });
    $('selReset').addEventListener('click', function () { applyRoute(state.routeId); });
    $('opShopBtn').addEventListener('click', openOpShops);
    $('wxBtn').addEventListener('click', openWeather);

    var locate = document.createElement('button');
    locate.type = 'button';
    locate.className = 'btn small';
    locate.style.marginTop = '6px';
    locate.setAttribute('aria-pressed', 'false');
    locate.textContent = t('Show where I am');
    locate.addEventListener('click', function () { toggleLocate(locate); });
    $('mapNote').after(locate);
  }

  /* -------------------------------------------------------------------- boot */
  // In a translated language the page is hidden (i18n.js) until both the data and
  // the translation file are in, so nobody sees the English flash first.
  Promise.all([fetch('tour-data.json?v=' + Date.now())
    .then(function (r) {
      if (!r.ok) throw new Error('tour-data.json ' + r.status);
      return r.json();
    }), I18N.ready])
    .then(function (res) {
      var d = res[0];
      DATA = d;
      I18N.applyStatic();
      DATA._bySlug = {};
      DATA.stops.forEach(function (s, i) {
        if (s.order == null) s.order = i;
        if (!s.slug) s.slug = slugify(s.name);
        DATA._bySlug[s.slug] = s;
      });

      if (DATA.meta && DATA.meta.name) {
        // The green pill already says Free, so the name does not say it twice.
        // The Chinese name has to match the printed poster, so there the pill goes.
        var brand = tc(DATA.meta.name).replace(/^Free\s+/i, '');
        $('tourName').textContent = brand;
        if (brand.indexOf(t('Free')) !== -1) document.querySelector('.pill-free').style.display = 'none';
        // The <title> in the HTML is written for search ("Devonport Free Walking
        // Tour", which is what a tourist types) and is deliberately left alone.
        // Only the on-page brand name follows the data.
      }
      if (DATA.meta && DATA.meta.instagram) {
        var ig = $('igLink');
        ig.href = 'https://www.instagram.com/' + DATA.meta.instagram + '/';
        ig.textContent = '@' + DATA.meta.instagram;
        ig.parentNode.hidden = false;
      }
      if (DATA.meta && DATA.meta.intro) $('introLine').textContent = tc(DATA.meta.intro);
      if (DATA.meta && DATA.meta.updated) {
        $('updatedLine').textContent = t('Stops and hours last checked {date}.', { date: DATA.meta.updated });
      }

      // Sensible opening state: today, starting now rounded up to the next
      // quarter hour. Outside walking hours "now" is a useless default (opening
      // the page at 11pm proposed an 11:30pm start and a 3:35am finish), so
      // anything outside 8am to 4pm falls back to a 10am start.
      var now = nzParts(new Date());
      state.day = nzWeekdayKey(new Date());
      var rounded = Math.ceil(now.min / 15) * 15;
      state.startMin = (rounded >= 8 * 60 && rounded <= 16 * 60) ? rounded : 10 * 60;
      state.routeId = (DATA.routes[1] || DATA.routes[0]).id;

      var restored = loadState();
      if (!restored) applyRoute(state.routeId);

      wire();
      renderAll();
      // Summer holidays: shows up to and including 5 January, NZ time, then stops by
      // itself. Here and not in renderSummary, which runs again on every tap.
      if (new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(new Date()) <= '2027-01-05') {
        $('summary').insertAdjacentHTML('afterend', '<p class="tip-row" id="holidayNote" style="margin-top:12px;">' +
          t('Holiday hours: until 5 January some places open later or close early, so check before you go.') + '</p>');
      }
      I18N.shown();
      primeSun();
    })
    .catch(function (err) {
      I18N.shown();
      document.querySelector('.main').innerHTML =
        '<div class="fatal"><h2>' + t('The walk did not load') + '</h2>' +
        '<p>' + t('Something went wrong fetching the tour. Give the page a refresh.') + '</p>' +
        '<p class="hint">' + esc(err.message) + '</p></div>';
    });
})();
