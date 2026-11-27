/* =====================================================================
   מצפן למדריכים קליניים · sync.js · גרסה 2.0 (מצב "ענן בלבד")
   - כל עוד CLIENT_ID ריק, הקובץ לא עושה כלום והכלי עובד כמו היום.
   - עם CLIENT_ID: כניסה עם Google בכל פתיחה. הנתונים נשמרים ב-Google Drive
     של המדריכה עצמה (appDataFolder, scope: drive.appdata בלבד), נטענים אחרי
     הכניסה בדיוק מהנקודה שבה עצרה (כולל המסך האחרון), וכל שינוי נשמר ב-Drive.
   - ביציאה / בסגירת הדף: אחרי שהכול נשמר ב-Drive, הנתונים נמחקים מהמכשיר.
   - לא נוגע בקוד הכלי ולא במבנה הנתונים: אותם מפתחות pb.* ואותו פורמט גיבוי.
   ===================================================================== */
(function () {
  'use strict';

  /* ← כאן מדביקים את ה-Client ID מ-Google Cloud. ריק = כבוי. */
  var CLIENT_ID = '767866030660-jompglm87gjita2rbhs079hok1imih89.apps.googleusercontent.com';

  if (!CLIENT_ID) return;
  if (window.claude && window.claude.use) return;           // בתוך Claude יש סנכרון משלו

  var SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  var FILE_NAME = 'matzpen-data.json';
  var APP_ID = 'meir-playbook-stageA';                      // זהה לפורמט הגיבוי של הכלי
  var EXCLUDE = { 'pb.lastBackup': 1 };                     // ספציפי למכשיר
  var META_KEY = 'matzpenSyncMeta';                         // localStorage: owner, base, dirty, view
  var SESS_KEY = 'matzpenSyncSession';                      // sessionStorage: token לחלון הזה בלבד
  var OTHER_KEYS = ['pb__ts', 'pb.lastBackup', 'matzpenSyncSafety']; // נמחקים גם הם ביציאה
  var DRIVE = 'https://www.googleapis.com/drive/v3';
  var UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
  var PUSH_DELAY = 1200;

  var LS = window.localStorage, SS = window.sessionStorage;
  var _get = Storage.prototype.getItem, _set = Storage.prototype.setItem, _rem = Storage.prototype.removeItem;
  function rd(s, k) { try { return _get.call(s, k); } catch (e) { return null; } }
  function wr(s, k, v) { try { _set.call(s, k, v); } catch (e) {} }
  function rm(s, k) { try { _rem.call(s, k); } catch (e) {} }
  function jrd(s, k, d) { try { var v = rd(s, k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }

  function meta() { return jrd(LS, META_KEY, {}) || {}; }
  function setMeta(m) { wr(LS, META_KEY, JSON.stringify(m)); }
  function sess() { var s = jrd(SS, SESS_KEY, null); return s && s.token && s.exp > Date.now() + 30000 ? s : null; }
  function setSess(s) { if (s) wr(SS, SESS_KEY, JSON.stringify(s)); else rm(SS, SESS_KEY); }

  function pbKeys() {
    var a = [];
    for (var i = 0; i < LS.length; i++) { var k = LS.key(i); if (k && k.indexOf('pb.') === 0 && !EXCLUDE[k]) a.push(k); }
    return a;
  }
  function isDirty(m) { m = m || meta(); return !!(m.viewDirty || (m.dirty && Object.keys(m.dirty).length)); }
  function wipe() { pbKeys().forEach(function (k) { rm(LS, k); }); OTHER_KEYS.forEach(function (k) { rm(LS, k); }); rm(LS, META_KEY); }

  var token = null, reloading = false, pushTimer = null, pushing = null, again = false;
  function reload(hash) {
    reloading = true;
    if (hash != null) { try { history.replaceState(null, '', location.pathname + location.search + (hash ? '#' + hash : '')); } catch (e) {} }
    location.reload();
  }

  /* ---------- כל שינוי ב-pb.* מסומן ונשמר ל-Drive (בלי לגעת בקוד הקיים) ---------- */
  var applying = false;
  function touched(store, k) {
    if (applying || store !== LS || typeof k !== 'string' || k.indexOf('pb.') !== 0 || EXCLUDE[k]) return;
    var m = meta(); if (!m.owner) return;
    m.seq = (m.seq || 0) + 1; m.dirty = m.dirty || {}; m.dirty[k] = m.seq; setMeta(m);
    schedulePush();
  }
  Storage.prototype.setItem = function (k, v) { _set.call(this, k, v); touched(this, k); };
  Storage.prototype.removeItem = function (k) { _rem.call(this, k); touched(this, k); };

  function snapshot() {
    var d = {};
    pbKeys().forEach(function (k) { try { d[k] = JSON.parse(rd(LS, k)); } catch (e) {} });
    return d;
  }
  function applyData(data, keepDirty) {
    var dirty = (keepDirty && meta().dirty) || {};
    applying = true;
    try {
      pbKeys().forEach(function (k) { if (!dirty[k] && !(data && k in data)) rm(LS, k); });
      Object.keys(data || {}).forEach(function (k) {
        if (k.indexOf('pb.') === 0 && !EXCLUDE[k] && !dirty[k]) wr(LS, k, JSON.stringify(data[k]));
      });
    } finally { applying = false; }
  }

  /* ---------- המסך האחרון (המיקום שבו עצרה) ---------- */
  /* מיקום מדויק לכל דף (הסבה / אקדמי): המסך הפתוח, הגלילה בתוכו ובדף, והקטעים הפתוחים */
  var PAGE = (location.pathname.split('/').pop() || 'index.html').toLowerCase();
  var RESTORE_KEY = 'matzpenRestore';
  function curView() { return (location.hash || '').replace(/^#/, ''); }
  function shBody() { return document.getElementById('sh-body'); }
  function curPos() {
    var v = curView(), b = shBody(), p = { v: v, sy: Math.round(window.scrollY || 0) };
    if (v && b) {
      p.st = Math.round(b.scrollTop || 0);
      var d = []; [].forEach.call(b.querySelectorAll('details'), function (el, i) { if (el.open) d.push(i); }); p.d = d;
    }
    return p;
  }
  function posOf(obj, page) {                     // תאימות לאחור: גרסה קודמת שמרה רק view
    if (!obj) return null;
    if (obj.pos && obj.pos[page]) return obj.pos[page];
    return obj.view ? { v: obj.view } : null;
  }
  var lastPosJson = '';
  function watchView() {
    var m = meta(); if (!m.owner || !token) return;
    var p = curPos(), j = JSON.stringify(p);
    if (j === lastPosJson) return;
    lastPosJson = j;
    m.pos = m.pos || {};
    if (JSON.stringify(m.pos[PAGE] || {}) === j) return;
    m.pos[PAGE] = p; m.view = p.v; m.viewDirty = true; setMeta(m);
    clearTimeout(pushTimer); pushTimer = setTimeout(function () { push().catch(function () {}); }, 1500);
  }
  function applyRestore() {                       // אחרי טעינה: קטעים פתוחים + גלילה
    var p = jrd(SS, RESTORE_KEY, null); if (!p) return;
    rm(SS, RESTORE_KEY);
    var tries = 0;
    (function go() {
      var b = shBody();
      if (p.v && (!b || (location.hash || '') !== '#' + p.v || !b.children.length) && tries++ < 20) return setTimeout(go, 150);
      if (p.v && b) {
        var ds = b.querySelectorAll('details');
        if (p.d) [].forEach.call(ds, function (el, i) { el.open = p.d.indexOf(i) >= 0; });
        if (p.st) b.scrollTop = p.st;
      }
      if (p.sy) window.scrollTo(0, p.sy);
      lastPosJson = JSON.stringify(curPos());
    })();
  }

  /* ---------- Google Identity Services ---------- */
  var gisLoading = null, tokenClient = null;
  function loadGIS() {
    if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    if (gisLoading) return gisLoading;
    gisLoading = new Promise(function (res, rej) {
      var s = document.createElement('script'); s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
      s.onload = res; s.onerror = function () { gisLoading = null; rej(new Error('network')); };
      document.head.appendChild(s);
    });
    return gisLoading;
  }
  function askToken() {   // חייב לרוץ מלחיצה של המשתמשת (חלון Google)
    return loadGIS().then(function () {
      return new Promise(function (res, rej) {
        if (!tokenClient) tokenClient = google.accounts.oauth2.initTokenClient({ client_id: CLIENT_ID, scope: SCOPE, callback: function () {} });
        tokenClient.callback = function (r) {
          if (r && r.access_token) res({ token: r.access_token, exp: Date.now() + (r.expires_in || 3600) * 1000 });
          else rej(new Error((r && r.error) || 'auth'));
        };
        tokenClient.error_callback = function (e) { rej(new Error((e && e.type) || 'auth')); };
        tokenClient.requestAccessToken({ prompt: 'select_account' });
      });
    });
  }

  /* ---------- Drive (appDataFolder) ---------- */
  function api(url, opt) {
    opt = opt || {}; opt.headers = opt.headers || {}; opt.headers.Authorization = 'Bearer ' + token;
    return fetch(url, opt).then(function (r) {
      if (!r.ok) { var e = new Error('drive ' + r.status); e.status = r.status; throw e; }
      return r;
    });
  }
  function whoAmI() {
    return api(DRIVE + '/about?fields=user(permissionId,emailAddress)').then(function (r) { return r.json(); })
      .then(function (j) { var u = j.user || {}; if (!u.permissionId) throw new Error('auth'); return { id: u.permissionId, email: u.emailAddress || '' }; });
  }
  /* מחזיר {id, updated, obj?}. מוריד את התוכן רק כשהוא חדש יותר מ-base (או כשמבקשים) */
  function remote(force) {
    var q = encodeURIComponent("name='" + FILE_NAME + "' and trashed=false");
    return api(DRIVE + '/files?spaces=appDataFolder&fields=files(id,appProperties)&q=' + q)
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var f = (j.files || [])[0]; if (!f) return null;
        var info = { id: f.id, updated: +((f.appProperties || {}).updated || 0) };
        if (!force && info.updated <= (meta().base || 0)) return info;
        return api(DRIVE + '/files/' + f.id + '?alt=media').then(function (r) { return r.json(); })
          .then(function (obj) { info.obj = (obj && obj.app === APP_ID && obj.data) ? obj : null; if (info.obj) info.updated = +(obj.updated || info.updated); return info; });
      });
  }
  function upload(id, obj) {
    var b = 'mtz' + Date.now() + Math.random().toString(36).slice(2);
    var md = { appProperties: { updated: String(obj.updated) } };
    if (!id) { md.name = FILE_NAME; md.parents = ['appDataFolder']; }
    var body = '--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(md) +
      '\r\n--' + b + '\r\nContent-Type: application/json\r\n\r\n' + JSON.stringify(obj) + '\r\n--' + b + '--';
    var url = id ? UPLOAD + '/files/' + id + '?uploadType=multipart&fields=id' : UPLOAD + '/files?uploadType=multipart&fields=id';
    return api(url, { method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body: body })
      .then(function (r) { return r.json(); }).then(function (j) { return j.id; });
  }

  /* ---------- שמירה ל-Drive: מיזוג לפי מפתח אם מכשיר אחר שמר בינתיים ---------- */
  function push() {
    if (pushing) { again = true; return pushing; }
    var m = meta();
    if (!token || !m.owner || !isDirty(m)) return Promise.resolve('same');
    var sent = {}; Object.keys(m.dirty || {}).forEach(function (k) { sent[k] = m.dirty[k]; });
    var local = snapshot(), view = m.view || '', posJson = JSON.stringify(m.pos || {});
    status('busy');
    pushing = remote(false).then(function (f) {
      var out = local, merged = false, pos = {};
      if (f && f.obj && f.updated > (meta().base || 0)) {          // מכשיר אחר שמר מאז הסנכרון האחרון
        out = {}; Object.keys(f.obj.data).forEach(function (k) { out[k] = f.obj.data[k]; });
        Object.keys(sent).forEach(function (k) { if (k in local) out[k] = local[k]; else delete out[k]; });
        Object.keys(f.obj.pos || {}).forEach(function (pg) { pos[pg] = f.obj.pos[pg]; });
        merged = true;
      }
      var mine = JSON.parse(posJson); Object.keys(mine).forEach(function (pg) { pos[pg] = mine[pg]; });
      var obj = { app: APP_ID, date: Date.now(), updated: Math.max(Date.now(), (f && f.updated || 0) + 1), view: view, pos: pos, data: out };
      return upload(f && f.id, obj).then(function (id) {
        var mm = meta();
        mm.fileId = id; mm.base = obj.updated;
        Object.keys(sent).forEach(function (k) { if (mm.dirty && mm.dirty[k] === sent[k]) delete mm.dirty[k]; });
        if (JSON.stringify(mm.pos || {}) === posJson) { mm.viewDirty = false; mm.pos = pos; }
        setMeta(mm);
        if (merged) { applyData(out, true); status('newer'); } else status('ok');
      });
    }).then(function () { pushing = null; if (again) { again = false; return push(); } return 'pushed'; },
      function (e) { pushing = null; again = false; status(e && (e.status === 401 || e.status === 403) ? 'relogin' : 'err'); throw e; });
    return pushing;
  }
  function schedulePush() { clearTimeout(pushTimer); pushTimer = setTimeout(function () { push().catch(function () {}); }, PUSH_DELAY); }

  /* בדיקה אם מכשיר אחר שמר (חזרה לחלון) */
  function checkRemote() {
    if (!token || pushing) return;
    if (isDirty()) { push().catch(function () {}); return; }
    remote(false).then(function (f) {
      if (f && f.obj && f.updated > (meta().base || 0)) {
        applyData(f.obj.data, true); var m = meta(); m.base = f.updated; setMeta(m); status('newer');
      }
    }).catch(function () {});
  }

  /* ---------- כניסה ---------- */
  function login() {
    ui.err('');
    ui.busy(true);
    askToken().then(function (t) {
      token = t.token;
      return whoAmI().then(function (u) {
        setSess({ token: t.token, exp: t.exp, owner: u.id, email: u.email });
        return afterLogin(u);
      });
    }).catch(function (e) {
      ui.busy(false);
      var msg = String(e && e.message);
      if (/popup_closed|access_denied|auth/.test(msg)) ui.err('הכניסה בוטלה. אפשר לנסות שוב.');
      else ui.err('אין חיבור לאינטרנט או ל-Google כרגע. בדקי חיבור ונסי שוב.');
    });
  }

  function afterLogin(u) {
    var m = meta(), hasLocal = pbKeys().length > 0;
    if (m.owner && m.owner !== u.id) { wipe(); m = {}; hasLocal = false; }   // נתונים של חשבון אחר: לא עולים לחשבון הזה
    return remote(true).then(function (f) {
      var remoteHas = !!(f && f.obj && Object.keys(f.obj.data).length);
      if (m.owner === u.id) {                                                // אותה מדריכה, אולי שינויים שלא נשמרו
        m.email = u.email; setMeta(m);
        if (isDirty(m)) return push().then(function () { return remote(true); }).then(function (f2) { finish(u, f2); });
        return finish(u, f);
      }
      if (hasLocal) {                                                        // נתונים מלפני הסנכרון במכשיר הזה
        ui.busy(false);
        ui.choose(remoteHas, function (choice) {
          ui.busy(true);
          if (choice === 'drive') return finish(u, f);
          if (choice === 'wipe') { wipe(); return finish(u, f); }
          var all = {}; pbKeys().forEach(function (k) { all[k] = 1; });     // 'device': להעלות את מה שבמכשיר
          setMeta({ owner: u.id, email: u.email, base: f ? f.updated : 0, dirty: all, seq: 1, view: curView(), pos: (function () { var o = (f && f.obj && f.obj.pos) || {}; o[PAGE] = curPos(); return o; })(), viewDirty: true });
          push().then(function () { reload(curView()); }, function () { ui.busy(false); ui.err('השמירה ל-Drive נכשלה. נסי שוב.'); });
        });
        return;
      }
      return finish(u, f);
    });
  }
  function finish(u, f) {
    var p = (f && f.obj && posOf(f.obj, PAGE)) || curPos();                  // המיקום האחרון שנשמר לדף הזה
    if (f && f.obj) applyData(f.obj.data, false);
    var all = (f && f.obj && f.obj.pos) || {}; all[PAGE] = p;
    setMeta({ owner: u.id, email: u.email, base: f ? f.updated : 0, view: p.v || '', pos: all });
    wr(SS, RESTORE_KEY, JSON.stringify(p));
    reload(p.v || '');
  }

  /* ---------- יציאה ---------- */
  function logout() {
    watchView();                                             // המיקום ברגע היציאה (גם מתוך טופס פתוח)
    bar.btn.disabled = true; if (bar.fab) bar.fab.disabled = true; status('busy');
    clearTimeout(pushTimer);
    var done = function () {
      var t = token; token = null;
      wipe(); setSess(null);
      try { if (t && window.google && google.accounts && google.accounts.oauth2) google.accounts.oauth2.revoke(t, function () {}); } catch (e) {}
      wr(SS, 'matzpenSyncBye', '1');
      reload('');
    };
    push().then(function () { if (isDirty()) return push(); }).then(done, function () {
      bar.btn.disabled = false; if (bar.fab) bar.fab.disabled = false;
      status(isDirty() ? 'err' : 'ok');
      bar.lab.textContent = 'לא ניתן לשמור ב-Drive כרגע, ולכן לא יצאנו (כדי לא לאבד נתונים). בדקי חיבור ונסי שוב.';
    });
  }

  /* ---------- סגירת הדף: אם הכול נשמר, מנקים את המכשיר ---------- */
  function onHide() {
    if (reloading || !meta().owner) return;
    watchView();
    if (isDirty()) push().catch(function () {});             // ניסיון אחרון (המיקום נשמר בדרך כלל כבר קודם)
    var m = meta();
    if (!(m.dirty && Object.keys(m.dirty).length)) wipe();   // נתונים שלא נשמרו נשארים; מיקום בלבד לא מעכב ניקוי
  }

  /* ---------- UI ---------- */
  var CSS =
    '#mz-gate{position:fixed;inset:0;z-index:2147483000;background:var(--bg,#F7F5FB);display:flex;align-items:center;justify-content:center;padding:20px;font-family:inherit;direction:rtl}' +
    '#mz-gate .card{max-width:420px;width:100%;background:#fff;border:1px solid var(--line,#E1DBEB);border-radius:18px;padding:26px 22px;text-align:center;box-shadow:0 10px 30px rgba(60,40,100,.08)}' +
    '#mz-gate h2{margin:0 0 6px;font-size:1.35rem;color:var(--purple,#6B4BA1)}#mz-gate p{margin:8px 0;line-height:1.6;color:var(--ink,#2B2540);font-size:.95rem}' +
    '#mz-gate .muted{color:var(--muted,#655F7A);font-size:.84rem}#mz-gate .err{color:#B3261E;font-weight:700;min-height:1.2em}' +
    '#mz-gate button{display:block;width:100%;margin-top:10px;border:0;border-radius:999px;padding:11px 16px;font:inherit;font-weight:800;font-size:1rem;cursor:pointer;background:var(--purple,#6B4BA1);color:#fff}' +
    '#mz-gate button.sec{background:#fff;color:var(--purple,#6B4BA1);border:1px solid var(--line,#E1DBEB)}#mz-gate button[disabled]{opacity:.6;cursor:wait}' +
    '#mz-gate a{color:var(--muted,#655F7A)}' +
    '#mz-bar{grid-column:1/-1;margin-top:6px;display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:.8rem;color:var(--muted,#655F7A)}' +
    '#mz-bar button{border:1px solid var(--line,#E1DBEB);background:#fff;border-radius:999px;padding:3px 10px;font:inherit;font-weight:700;color:var(--purple,#6B4BA1);cursor:pointer}' +
    '#mz-fab{display:none;position:fixed;left:max(12px,env(safe-area-inset-left,0px));bottom:max(12px,env(safe-area-inset-bottom,0px));z-index:55;border:1px solid var(--line,#E1DBEB);background:#fff;color:var(--purple,#6B4BA1);border-radius:999px;padding:7px 14px;font:inherit;font-weight:800;font-size:.85rem;box-shadow:0 4px 14px rgba(40,25,80,.18);cursor:pointer}' +
    'body:has(#sheet.on) #mz-fab{display:block}' +
    'html.mz-locked body{overflow:hidden}';
  function el(tag, attrs, text) { var e = document.createElement(tag); for (var a in attrs || {}) e.setAttribute(a, attrs[a]); if (text) e.textContent = text; return e; }

  var ui = {}, bar = {};
  function buildGate(note) {
    document.documentElement.classList.add('mz-locked');
    var g = el('div', { id: 'mz-gate', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'mz-h' });
    var c = el('div', { 'class': 'card' });
    c.appendChild(el('h2', { id: 'mz-h' }, 'מצפן למדריכים קליניים'));
    c.appendChild(el('p', null, 'כניסה עם חשבון Google שלך. הנתונים נשמרים ב-Google Drive שלך בלבד, ונפתחים בדיוק מהמקום שבו עצרת.'));
    if (note) c.appendChild(el('p', { 'class': 'muted' }, note));
    var go = el('button', { type: 'button' }, 'כניסה עם Google');
    var err = el('p', { 'class': 'err', 'aria-live': 'polite' });
    var area = el('div');
    c.appendChild(go); c.appendChild(err); c.appendChild(area);
    c.appendChild(el('p', { 'class': 'muted' }, 'במחשב משותף: אחרי "יציאה" בכלי, צאי גם מחשבון Google בדפדפן.'));
    g.appendChild(c); document.body.appendChild(g);
    go.onclick = login;
    ui.err = function (t) { err.textContent = t || ''; };
    ui.busy = function (b) { go.disabled = !!b; go.textContent = b ? 'טוען…' : 'כניסה עם Google'; };
    ui.choose = function (remoteHas, cb) {
      go.hidden = true; area.innerHTML = '';
      area.appendChild(el('p', null, remoteHas
        ? 'במכשיר הזה יש נתונים שנשמרו לפני הכניסה, וגם ב-Drive שלך יש נתונים. מה לשמור?'
        : 'במכשיר הזה יש נתונים שנשמרו לפני הכניסה. האם הם שלך?'));
      var b1 = el('button', { type: 'button' }, remoteHas ? 'להשתמש בנתונים מה-Drive' : 'כן, להעלות אותם ל-Drive שלי');
      var b2 = el('button', { type: 'button', 'class': 'sec' }, remoteHas ? 'להעלות את הנתונים מהמכשיר הזה במקום' : 'לא, למחוק אותם מהמכשיר');
      b1.onclick = function () { cb(remoteHas ? 'drive' : 'device'); };
      b2.onclick = function () { cb(remoteHas ? 'device' : 'wipe'); };
      var dl = el('a', { href: '#' }, 'להוריד קודם גיבוי של הנתונים שבמכשיר');
      dl.onclick = function (e) {
        e.preventDefault();
        var blob = new Blob([JSON.stringify({ app: APP_ID, date: Date.now(), data: snapshot() })], { type: 'application/json' });
        var a = document.createElement('a'); a.href = URL.createObjectURL(blob);
        a.download = 'matzpen-backup-' + new Date().toISOString().slice(0, 10) + '.json'; a.click();
      };
      area.appendChild(b1); area.appendChild(b2); area.appendChild(el('p', { 'class': 'muted' })).appendChild(dl);
      ui.busy = function (b) { b1.disabled = b2.disabled = !!b; };
    };
    setTimeout(function () { go.focus(); }, 50);
  }

  function buildBar(m) {
    var host = document.querySelector('.titles') || document.body;
    var box = el('div', { id: 'mz-bar' });
    bar.lab = el('span', { 'aria-live': 'polite' });
    bar.btn = el('button', { type: 'button' }, 'יציאה');
    bar.re = el('button', { type: 'button', hidden: '' }, 'התחברות מחדש');
    bar.btn.onclick = logout;
    bar.re.onclick = function () {
      askToken().then(function (t) {
        token = t.token;
        return whoAmI().then(function (u) {
          if (u.id !== meta().owner) { token = null; bar.lab.textContent = 'זה חשבון אחר. התחברי עם החשבון שאיתו נכנסת.'; return; }
          setSess({ token: t.token, exp: t.exp, owner: u.id, email: u.email }); bar.re.hidden = true; return push();
        });
      }).catch(function () { status('relogin'); });
    };
    box.appendChild(bar.lab); box.appendChild(bar.re); box.appendChild(bar.btn); host.appendChild(box);
    bar.fab = el('button', { type: 'button', id: 'mz-fab', title: 'שמירה ב-Drive ויציאה' }, 'יציאה');   // נראה גם כשטופס פתוח
    bar.fab.onclick = logout; document.body.appendChild(bar.fab);
    var pill = document.getElementById('syncpill');
    if (pill) { pill.className = 'syncpill cloud'; pill.textContent = '✓ נשמר ב-Google Drive שלך'; pill.title = 'מחוברת כ-' + (m.email || '') + '. הנתונים נמחקים מהמכשיר ביציאה.'; }
    try { var b = document.getElementById('bkbanner'); if (b) b.hidden = true; } catch (e) {}
    if (typeof window.updBanner === 'function') {
      var u0 = window.updBanner;
      window.updBanner = function () { u0.apply(this, arguments); var b = document.getElementById('bkbanner'); if (b) b.hidden = true; };
    }
  }
  function status(s) {
    if (!bar.lab) return;
    var m = meta(), who = m.email ? ' · ' + m.email : '';
    bar.re.hidden = s !== 'relogin';
    bar.lab.textContent = {
      busy: 'שומר ב-Drive…',
      ok: '✓ נשמר ב-Drive' + who,
      newer: '✓ עודכן ממכשיר אחר' + who,
      err: 'אין חיבור ל-Drive כרגע. השינויים יישמרו כשהחיבור יחזור.',
      relogin: 'צריך להתחבר שוב כדי לשמור ב-Drive.'
    }[s] || '';
    if (s === 'newer') {
      var r = el('button', { type: 'button' }, 'רענון התצוגה');
      r.onclick = function () { wr(SS, RESTORE_KEY, JSON.stringify(curPos())); reload(curView()); };
      bar.lab.appendChild(document.createTextNode(' ')); bar.lab.appendChild(r);
    }
  }

  /* ---------- הפעלה ---------- */
  function start() {
    var st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    var s = sess(), m = meta();

    if (s && m.owner && s.owner === m.owner) {                    // חלון מחובר: ממשיכים לעבוד
      token = s.token;
      buildBar(m); status(isDirty(m) ? 'busy' : 'ok');
      if (isDirty(m)) schedulePush(); else checkRemote();
      applyRestore();
      setTimeout(function () { setInterval(watchView, 1500); }, 3500);   // לא לדרוס את המיקום לפני שהשחזור הסתיים
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden') { watchView(); if (isDirty()) push().catch(function () {}); }
        else if (sess()) checkRemote();
      });
      addEventListener('pagehide', onHide);
      addEventListener('pageshow', function (e) { if (e.persisted && !meta().owner) reload(curView()); });
      setTimeout(function () { if (!sess() && token) status('relogin'); }, Math.max(0, s.exp - Date.now()));
      return;
    }

    if (s && !m.owner && !pbKeys().length) {                       // אותו חלון אחרי ניקוי (רענון/חזרה): טוענים בשקט
      token = s.token;
      buildGate();
      ui.busy(true);
      afterLogin({ id: s.owner, email: s.email }).catch(function () { setSess(null); token = null; ui.busy(false); ui.err('הטעינה מה-Drive נכשלה. היכנסי שוב.'); });
      return;
    }

    if (m.owner && !isDirty(m)) { wipe(); reload(curView()); return; }   // נשארו נתונים במכשיר: הכול כבר ב-Drive, מנקים
    var note = '';
    if (m.owner && isDirty(m)) note = 'יש במכשיר הזה שינויים שעוד לא נשמרו ב-Drive. היכנסי עם אותו חשבון כדי לשמור אותם.';
    if (rd(SS, 'matzpenSyncBye')) { rm(SS, 'matzpenSyncBye'); note = 'יצאת, והנתונים נמחקו מהמכשיר. הם שמורים ב-Drive שלך.'; }
    buildGate(note);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
