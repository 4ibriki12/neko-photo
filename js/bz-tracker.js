/*! bz-tracker v1.1 — универсальный сборщик данных о посетителе → Google Таблица
 *  Без зависимостей, ES5, один файл. Работает на любом сайте (статика, CMS, лендинг).
 *
 *  v1.1 — исправлено «время на сайте = 0»:
 *    раньше tick() проверял document.hidden, который к моменту visibilitychange/pagehide
 *    уже равен true → последние секунды (а заодно и вся визиты короче heartbeat) терялись,
 *    и в таблицу уходил dwell_ms = 0. Теперь состояние видимости хранится в скрипте,
 *    tick() вызывается перед каждым событием и отправкой, уход в фон отправляется beacon-ом.
 *
 *  Подключение — одна строка перед </body>:
 *
 *    <script src="/js/bz-tracker.js" defer
 *            data-endpoint="https://script.google.com/macros/s/AKfycbXXXX/exec"
 *            data-site="danangvisarun"
 *            data-secret="KLY42"
 *            data-heartbeat="60"
 *            data-events="1"></script>
 *
 *  Сервер — Google Apps Script (файл Code.gs в этой папке), инструкция — README.md.
 *
 *  Что собирается:
 *    IP + гео (страна/регион/город/координаты/провайдер; запрос с клиента, 1 раз за визит);
 *    click ID из URL (gclid, fbclid, yclid, msclkid, vk_hold_out_id…) + utm-метки,
 *      хранятся 90 дней, поэтому атрибуция не теряется при переходах по сайту;
 *    страница (путь, заголовок, URL, реферер), device/браузер/ОС, язык, экран, часовой пояс;
 *    время пребывания на странице (только пока вкладка видна) — heartbeat + финальный leave;
 *    события: клики по ссылкам/кнопкам, отправка форм, глубина прокрутки 25/50/75/100 %.
 *
 *  Транспорт: sendBeacon → fetch(no-cors, keepalive) → image pixel. Очереди и пакетная отправка.
 *  Ручные события: bzTracker.event('goal', 'quiz_done', 1); bzTracker.info(); bzTracker.flush();
 */
(function (w, d) {
  'use strict';

  /* ---------------------------------------------------------------- конфигурация */
  var ME = w.document.currentScript || (function () {
    var a = d.getElementsByTagName('script'), i;
    for (i = a.length - 1; i >= 0; i--) if (/bz-tracker/.test(a[i].src || '')) return a[i];
    return a[a.length - 1];
  })();

  function att(n, def) {
    var v = ME && ME.getAttribute ? ME.getAttribute('data-' + n) : null;
    return (v === null || v === '') ? def : v;
  }
  function num(v, def) { v = parseFloat(v); return isFinite(v) ? v : def; }
  function arr(v, def) {
    var out = String(v || '').split(/[,\s]+/), r = [], i;
    for (i = 0; i < out.length; i++) if (out[i]) r.push(out[i]);
    return r.length ? r : def;
  }

  var CFG = {
    endpoint: att('endpoint', ''),
    site: att('site', '') || (d.location.hostname || 'local').replace(/^www\./, ''),
    secret: att('secret', ''),
    clickParams: arr(att('clickid', ''), ['gclid', 'fbclid', 'yclid', 'msclkid',
      'vk_hold_out_id', 'vid', 'pdnaid', 'otnd', 'dclid', 'ttclid']),
    utmParams: arr(att('utm', ''), ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']),
    heartbeat: Math.max(10, num(att('heartbeat', ''), 60)),
    events: att('events', '1') !== '0',
    geoWait: num(att('geo-wait', ''), 1200),
    geoApi: att('geo', ''),
    sessionIdle: Math.max(1, num(att('session-idle', ''), 30)) * 6e5,
    clickTtl: Math.max(1, num(att('click-ttl', ''), 90)) * 864e5,
    batch: Math.max(1, num(att('batch', ''), 20)),
    flushMs: Math.max(2, num(att('flush-in', ''), 6)) * 1000,
    debug: att('debug', '0') === '1'
  };

  var L = null, SS = null;
  try { L = w.localStorage; } catch (e) {}
  try { SS = w.sessionStorage; } catch (e) {}

  function ld(st, k) { try { return st ? st.getItem(k) : null; } catch (e) { return null; } }
  function st_(st, k, v) { try { if (st) st.setItem(k, v); } catch (e) {} }
  function json(s, def) { try { return s ? JSON.parse(s) : def; } catch (e) { return def; } }
  function log() {
    if (!CFG.debug || !w.console || !console.log) return;
    var a = ['[bz-tracker]'];
    for (var i = 0; i < arguments.length; i++) a.push(arguments[i]);
    console.log.apply(console, a);
  }

  /* ---------------------------------------------------------------- id-шники */
  function rnd(n) {
    var s = '', c = '0123456789abcdefghijklmnopqrstuvwxyz';
    for (var i = 0; i < n; i++) s += c.charAt(Math.floor(Math.random() * c.length));
    return s;
  }
  function uuid() {
    if (w.crypto && crypto.randomUUID) { try { return crypto.randomUUID(); } catch (e) {} }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 3 | 8)).toString(16);
    });
  }

  var UID = ld(L, 'bz_uid');
  if (!UID) { UID = uuid(); st_(L, 'bz_uid', UID); }
  var FIRST_SEEN = ld(L, 'bz_first_seen') || new Date().toISOString();
  st_(L, 'bz_first_seen', FIRST_SEEN);

  var now = Date.now();
  var SID = ld(SS, 'bz_sid'), SIDTS = num(ld(SS, 'bz_act'), 0);
  if (!SID || !SIDTS || now - SIDTS > CFG.sessionIdle) { SID = rnd(10); st_(SS, 'bz_seen_pages', ''); }
  st_(SS, 'bz_sid', SID); st_(SS, 'bz_act', String(now));
  var CID = rnd(8);                                    // id этого показа страницы (склейка событий)

  /* ---------------------------------------------------------------- utm и click id */
  function qs(search) {
    var o = {}, parts = String(search || '').replace(/^[?#&]/, '').split('&'), i, kv;
    for (i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      kv = parts[i].split('=');
      try { o[decodeURIComponent(kv[0])] = decodeURIComponent((kv[1] || '').replace(/\+/g, ' ')); } catch (e) {}
    }
    return o;
  }

  var P = qs(d.location.search);
  var UTM = json(ld(L, 'bz_utm'), {}) || {};
  var utmHit = false, i, p;
  for (i = 0; i < CFG.utmParams.length; i++) {
    p = CFG.utmParams[i];
    if (P[p]) { UTM[p] = P[p]; utmHit = true; }
  }
  if (utmHit) st_(L, 'bz_utm', JSON.stringify(UTM));

  var CLICK = json(ld(L, 'bz_click'), null);
  if (CLICK && now - num(CLICK.ts, 0) > CFG.clickTtl) CLICK = null;
  for (i = 0; i < CFG.clickParams.length; i++) {
    p = CFG.clickParams[i];
    if (P[p]) { CLICK = { p: p, v: String(P[p]).slice(0, 300), ts: now }; st_(L, 'bz_click', JSON.stringify(CLICK)); break; }
  }

  function touch() { st_(SS, 'bz_act', String(Date.now())); }

  /* ---------------------------------------------------------------- окружение */
  function uaInfo() {
    var ua = (nav.userAgent || '').slice(0, 400);
    var dev = 'desktop', br = '?', os = '?', m;
    if (/iPad|Tablet|PlayBook|Silk/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) dev = 'tablet';
    else if (/Mobi|Android|iPhone|iPod|Windows Phone|IEMobile|BlackBerry/i.test(ua)) dev = 'mobile';
    if (/OPR\/|Opera/i.test(ua)) br = 'Opera';
    else if (/Edg\//i.test(ua)) br = 'Edge';
    else if (/Firefox\//i.test(ua)) br = 'Firefox';
    else if (/CriOS/i.test(ua)) br = 'Chrome iOS';
    else if (/Chrome|Chromium/i.test(ua)) br = 'Chrome';
    else if (/Safari\//i.test(ua)) br = 'Safari';
    else if (/MSIE|Trident/i.test(ua)) br = 'IE';
    if ((m = ua.match(/Windows NT ([\d.]+)/))) os = 'Windows ' + m[1];
    else if ((m = ua.match(/Android ([\d.]+)/))) os = 'Android ' + m[1];
    else if ((m = ua.match(/(?:iPhone|iPad|iPod).*?OS ([\d_]+)/))) os = 'iOS ' + m[1].replace(/_/g, '.');
    else if (/Mac OS X/i.test(ua)) os = 'macOS';
    else if (/CrOS/i.test(ua)) os = 'ChromeOS';
    else if (/Linux/i.test(ua)) os = 'Linux';
    return { device: dev, browser: br, os: os, ua: ua };
  }
  var nav = w.navigator || {};
  var ENV = uaInfo();

  function tz() {
    try {
      if (Intl && Intl.DateTimeFormat) {
        var z = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (z) return z;
      }
    } catch (e) {}
    var o = -(new Date().getTimezoneOffset() / 60);
    return 'UTC' + (o >= 0 ? '+' : '') + o;
  }

  var GEO = json(ld(SS, 'bz_geo'), null) || {};

  /* Гео берём с клиента: Apps Script не видит IP посетителя (запрос приходит с серверов Google).
     Источник перебираются по очереди, первый успешный кэшируется на визит. */
  var GEO_SRC = CFG.geoApi ? [CFG.geoApi] : [
    'https://ipwho.is/',
    'https://ipapi.co/json/',
    'https://get.geojs.io/v1/ip/geo.json'
  ];

  function geoMap(src, o) {
    if (!o) return null;
    var g = {
      ip: o.ip || o.query || '',
      country: o.country_name || o.country || '',
      cc: o.country_code || (typeof o.country === 'string' && o.country.length === 2 ? o.country : ''),
      region: o.region || o.region_name || '',
      city: o.city || '',
      lat: o.latitude !== undefined ? o.latitude : o.lat,
      lon: o.longitude !== undefined ? o.longitude : o.lon,
      isp: o.connection && o.connection.isp ? o.connection.isp : (o.org || o.organization || ''),
      src: src
    };
    return g.ip ? g : null;
  }

  function geoNext(k, done) {
    if (k >= GEO_SRC.length) { log('гео не получено'); return done(); }
    var url = GEO_SRC[k], x, settled = false;
    function settle(g) {
      if (settled) return;
      settled = true;
      if (g && g.ip) {
        var fresh = !GEO.ip;
        GEO = g; st_(SS, 'bz_geo', JSON.stringify(g)); log('гео:', g);
        if (fresh && fired) push({ t: new Date().toISOString(), type: 'geo', page: PAGE.path, label: g.country + '/' + g.city });
        done();
      } else {
        geoNext(k + 1, done);                  // источник не ответил — пробуем следующий
      }
    }
    try { x = new w.XMLHttpRequest(); } catch (e) { return done(); }
    x.open('GET', url, true);
    if ('timeout' in x) x.timeout = 1200;
    x.onload = function () {
      var g = null;
      try { g = geoMap(url, JSON.parse(x.responseText)); } catch (e) {}
      settle(g);
    };
    x.onerror = x.ontimeout = function () { settle(null); };
    try { x.send(); } catch (e) { settle(null); }
    setTimeout(function () { settle(null); }, 1600);
  }

  /* ---------------------------------------------------------------- транспорт */
  function endpoint() { return CFG.endpoint; }

  function post(body, sync) {
    if (!endpoint()) return;
    if (sync && w.navigator && navigator.sendBeacon) {
      try {
        var b = new Blob([body], { type: 'text/plain;charset=utf-8' });
        if (navigator.sendBeacon(endpoint(), b)) { log('beacon →', body.slice(0, 120)); return; }
      } catch (e) {}
    }
    if (w.fetch) {
      try {
        fetch(endpoint(), {
          method: 'POST', body: body, mode: 'no-cors', cache: 'no-store',
          keepalive: !!sync, headers: { 'Content-Type': 'text/plain;charset=utf-8' }
        })['catch'](function () { pixel(body); });
        log('fetch →', body.slice(0, 120));
        return;
      } catch (e) {}
    }
    pixel(body);
  }

  function pixel(body) {
    try {
      var im = new Image(1, 1);
      im.src = endpoint() + (endpoint().indexOf('?') < 0 ? '?' : '&') +
               'payload=' + encodeURIComponent(body).slice(0, 1800);
      log('pixel →', body.slice(0, 120));
    } catch (e) {}
  }

  /* ---------------------------------------------------------------- сборка пакета */
  var PAGE = {
    path: d.location.pathname || '/',
    title: (d.title || '').slice(0, 200),
    url: (d.location.href || '').slice(0, 800),
    search: (d.location.search || '').slice(0, 400),
    hash: (d.location.hash || '').slice(0, 120)
  };
  var T0 = Date.now(), visibleMs = 0, visStart = Date.now(), sent = 0, q = [], qTimer = 0;
  /* Состояние видимости держим своё: к моменту события visibilitychange браузер уже успевает
     выставить document.hidden = true, и проверка «не скрыта ли страница» внутри tick()
     отбрасывала последние секунды перед уходом — dwell_ms оставался 0 на мобильных. */
  var visible = !(d && d.hidden === true);

  function base() {
    touch(); tick();                                 // dwell актуальный на момент отправки
    return {
      k: CFG.secret, site: CFG.site, v: '1.1',
      uid: UID, sid: SID, cid: CID, first_seen: FIRST_SEEN,
      click_id: CLICK ? CLICK.v : '', click_param: CLICK ? CLICK.p : '',
      utm: UTM,
      page: PAGE.path, page_title: PAGE.title, url: PAGE.url, ref: (d.referrer || '').slice(0, 500),
      ip: GEO.ip || '', country: GEO.country || '', cc: GEO.cc || '', region: GEO.region || '',
      city: GEO.city || '', lat: GEO.lat === undefined ? '' : GEO.lat, lon: GEO.lon === undefined ? '' : GEO.lon,
      isp: GEO.isp || '', geo_src: GEO.src || '',
      device: ENV.device, browser: ENV.browser, os: ENV.os, ua: ENV.ua,
      lang: nav.language || (nav.languages && nav.languages[0]) || '',
      tz: tz(), screen: (w.screen ? w.screen.width + 'x' + w.screen.height : ''),
      vp: w.innerWidth + 'x' + w.innerHeight, touch: (navigator.maxTouchPoints || 0) > 0 ? 1 : 0,
      dwell_ms: visibleMs
    };
  }

  function push(ev) {
    tick();                                          // время события — точное, а не «на момент последнего heartbeat»
    ev.ms = visibleMs;
    if (ev.dwell_ms === undefined) ev.dwell_ms = visibleMs;
    q.push(ev);
    if (q.length > 250) q = q.slice(-120);                  // защита от раздувания, если сервер молчит
    if (q.length >= CFG.batch) flush(false);
    else if (!qTimer) qTimer = setTimeout(function () { flush(false); }, CFG.flushMs);
  }

  function flush(sync) {
    if (qTimer) { clearTimeout(qTimer); qTimer = 0; }
    if (!q.length && !sync) return;
    var body;
    try {
      var p = base();
      p.ts = new Date().toISOString();
      p.dwell_ms = visibleMs;
      p.events = q;
      body = JSON.stringify(p);
    } catch (e) { q = []; return; }
    sent += q.length; q = [];
    post(body, !!sync);
  }

  /* ---------------------------------------------------------------- время на странице
     Копим только время при видимой вкладке. tick() вызывается перед каждым событием и перед
     каждой отправкой, поэтому dwell_ms всегда свежий, а не «как на последнем heartbeat». */
  function tick() {
    var t = Date.now();
    if (visible) visibleMs += Math.max(0, t - visStart);
    visStart = t;
    return visibleMs;
  }
  /** вкладка ушла в фон: сначала дописываем последние секунды (пока visible ещё true), потом замораживаем */
  function onHide() { tick(); visible = false; }
  function onShow() { visible = true; visStart = Date.now(); }

  var leaveSent = false;

  function onLeave(ev) {
    if (leaveSent) return;
    leaveSent = true;
    tick();
    push({ t: new Date().toISOString(), type: ev, page: PAGE.path, dwell_ms: visibleMs });
    flush(true);
  }

  /* ---------------------------------------------------------------- события страницы */
  function txt(el, n) {
    var s = (el.getAttribute && (el.getAttribute('data-track') || el.getAttribute('aria-label'))) ||
            (el.textContent || '').replace(/\s+/g, ' ').trim();
    return String(s || '').slice(0, n || 90);
  }

  function closest(el, sel) {
    while (el && el !== d) {
      if (el.matches ? el.matches(sel) : (el.msMatchesSelector && el.msMatchesSelector(sel))) return el;
      el = el.parentNode;
    }
    return null;
  }

  var depthDone = {};

  function scrollDepth() {
    var h = d.documentElement, max = Math.max(h.scrollHeight - w.innerHeight, 1);
    var pct = Math.min(100, Math.round(Math.max(w.pageYOffset, h.scrollTop) / max * 100));
    var steps = [25, 50, 75, 100], i;
    for (i = 0; i < steps.length; i++) {
      if (pct >= steps[i] && !depthDone[steps[i]]) {
        depthDone[steps[i]] = 1;
        push({ t: new Date().toISOString(), type: 'scroll', page: PAGE.path, label: steps[i] + '%', value: pct });
      }
    }
  }

  function wire() {
    if (!CFG.events) return;
    d.addEventListener('click', function (e) {
      var el = e.target, a = closest(el, 'a[href],button,[data-track]');
      if (!a) return;
      touch();
      var href = a.getAttribute ? (a.getAttribute('href') || '') : '';
      var type = a.tagName === 'A' ? (href && href.charAt(0) !== '#' && !/^(mailto:|tel:|javascript:)/i.test(href)
        ? 'link' : 'link_inpage') : (a.tagName === 'BUTTON' ? 'button' : 'click');
      push({
        t: new Date().toISOString(), type: type, page: PAGE.path,
        label: txt(a, 90), value: href.slice(0, 300),
        out: /^https?:/i.test(href) && href.indexOf(d.location.host) < 0 ? 1 : 0
      });
    }, true);

    d.addEventListener('submit', function (e) {
      var f = e.target;
      push({
        t: new Date().toISOString(), type: 'form', page: PAGE.path,
        label: (f.id || f.name || txt(f, 40) || 'form').slice(0, 90),
        value: (f.getAttribute && f.getAttribute('action') || '').slice(0, 200)
      });
      flush(true);
    }, true);

    var st = 0;
    w.addEventListener('scroll', function () {
      if (st) return;
      st = setTimeout(function () { st = 0; scrollDepth(); }, 400);
    }, { passive: true, capture: true });
  }

  /* ---------------------------------------------------------------- запуск */
  if (w.bzTracker && w.bzTracker.version) { log('уже подключен, пропускаю'); return; }

  var PROTO = (d.location.protocol || '');
  if (!CFG.endpoint) { log('нет data-endpoint — счётчик выключен'); }
  else if (!CFG.debug && !/^https?:$/.test(PROTO)) { log('протокол', PROTO, '— счётчик выключен (нужен http/https)'); }
  else {
    wire();

    d.addEventListener('visibilitychange', function () {
      /* hidden = возможен уход со страницы: мобильный браузер сворачивается и может не вернуть
         управление — считаем последние секунды и отправляем beacon-ом, он доживает до сервера */
      if (d.hidden) { onHide(); flush(true); } else { onShow(); leaveSent = false; }
    });
    w.addEventListener('pagehide', function () { onLeave('leave'); });
    w.addEventListener('pageshow', function () { leaveSent = false; onShow(); });
    w.addEventListener('beforeunload', function () { onLeave('leave'); });

    // гео → первая отправка (не ждём дольше data-geo-wait)
    var fired = false;
    function firstHit() {
      if (fired) return;
      fired = true;
      push({ t: new Date().toISOString(), type: 'pageview', page: PAGE.path, label: PAGE.title, value: PAGE.ref });
      flush(false);
      setInterval(function () {
        tick();
        if (!visible) return;                       // фоновые вкладки время не капают
        push({ t: new Date().toISOString(), type: 'heartbeat', page: PAGE.path, dwell_ms: visibleMs });
        flush(false);
      }, CFG.heartbeat * 1000);
    }
    geoNext(0, firstHit);
    setTimeout(firstHit, Math.max(200, CFG.geoWait));

    log('стартовал', { site: CFG.site, sid: SID, uid: UID.slice(0, 8), click: CLICK, hb: CFG.heartbeat });
  }

  /* ---------------------------------------------------------------- публичный API */
  w.bzTracker = {
    version: '1.1',
    config: CFG,
    info: base,
    /** ручное событие: bzTracker.event('goal', 'quiz_done', 1) */
    event: function (type, label, value) {
      push({ t: new Date().toISOString(), type: type || 'event', page: PAGE.path,
             label: String(label || '').slice(0, 120), value: String(value === undefined ? '' : value).slice(0, 300) });
      return true;
    },
    /** сменить «страницу» без перезагрузки (SPA) */
    page: function (path, title) {
      tick(); flush(true);
      PAGE.path = path || PAGE.path; PAGE.title = title || PAGE.title;
      PAGE.url = d.location.href; T0 = Date.now(); visibleMs = 0; visStart = Date.now(); depthDone = {};
      visible = !(d.hidden === true);
      leaveSent = false;
      push({ t: new Date().toISOString(), type: 'pageview', page: PAGE.path, label: PAGE.title });
      flush(false);
    },
    flush: function () { flush(true); },
    /** пересчитать гео (например, после согласия пользователя) */
    geo: function (cb) { geoNext(0, function () { if (cb) cb(GEO); }); }
  };
})(window, document);
