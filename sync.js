/* =====================================================================
   מצפן למדריכים קליניים · sync.js · גרסה 1.4
   סנכרון אופציונלי ל-Google Drive של המדריכה (appDataFolder בלבד).
   - כל עוד CLIENT_ID ריק, הקובץ לא עושה כלום והכלי עובד כמו היום.
   - לא נוגע במבנה הנתונים: קורא וכותב את אותם מפתחות pb.* בדיוק.
   - הקובץ ב-Drive נשמר באותו פורמט של קובץ הגיבוי של הכלי.
   - שום נתון לא נשלח לשום מקום חוץ מה-Drive של המדריכה עצמה.
   ===================================================================== */
(function () {
  'use strict';

  /* ← כאן מדביקים את ה-Client ID מ-Google Cloud (ראו הוראות). ריק = כבוי. */
  var CLIENT_ID = '';

  if (!CLIENT_ID) return;                       // כבוי: אין כפתור, אין טעינה, אין רשת
  if (window.claude && window.claude.use) return; // בתוך Claude יש סנכרון משלו

  var SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  var FILE_NAME = 'matzpen-data.json';
  var APP_ID = 'meir-playbook-stageA';          // זהה לפורמט הגיבוי של הכלי
  var EXCLUDE = { 'pb.lastBackup': 1 };          // ספציפי למכשיר, לא מסונכרן
  /* מפתחות פנימיים של sync.js. מחוץ ל-pb.* ולכן לא נכללים בגיבוי ולא בסנכרון */
  var META_KEY = 'matzpenSyncMeta';              // {connected, hint, localUpdated, remoteUpdated, fileId}
  var SAFE_KEY = 'matzpenSyncSafety';            // גיבוי מקומי אחרון לפני דריסה מה-Drive

  var token = null, tokenExp = 0, tokenClient = null, gisLoading = null;
  var applying = false, pushTimer = null, busy = false, pending = null;

  /* ---------- meta ---------- */
  function meta() { try { return JSON.parse(localStorage.getItem(META_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function setMeta(m) { try { _set.call(localStorage, META_KEY, JSON.stringify(m)); } catch (e) {} }

  /* ---------- watch local changes to pb.* (without touching existing code) ---------- */
  var _set = Storage.prototype.setItem, _rem = Storage.prototype.removeItem;
  function touched(k) {
    if (applying || this !== localStorage || typeof k !== 'string' || k.indexOf('pb.') !== 0 || EXCLUDE[k]) return;
    var m = meta(); m.localUpdated = Date.now(); setMeta(m);
    if (m.connected) schedulePush();
  }
  Storage.prototype.setItem = function (k, v) { _set.call(this, k, v); touched.call(this, k); };
  Storage.prototype.removeItem = function (k) { _rem.call(this, k); touched.call(this, k); };

  /* ---------- snapshot in the backup format ---------- */
  function snapshot() {
    var data = {};
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.indexOf('pb.') === 0 && !EXCLUDE[k]) {
        try { data[k] = JSON.parse(localStorage.getItem(k)); } catch (e) {}
      }
    }
    return { app: APP_ID, date: Date.now(), updated: meta().localUpdated || Date.now(), data: data };
  }
  function hasLocalData() { var d = snapshot().data; return Object.keys(d).length > 0; }

  function applyRemote(obj) {
    // safety copy of what is on this device before it is replaced
    try { _set.call(localStorage, SAFE_KEY, JSON.stringify({ savedAt: Date.now(), backup: snapshot() })); } catch (e) {}
    applying = true;
    try {
      var keys = [];
      for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf('pb.') === 0 && !EXCLUDE[k]) keys.push(k); }
      keys.forEach(function (k) { _rem.call(localStorage, k); });
      Object.keys(obj.data || {}).forEach(function (k) {
        if (k.indexOf('pb.') === 0 && !EXCLUDE[k]) _set.call(localStorage, k, JSON.stringify(obj.data[k]));
      });
    } finally { applying = false; }
    var m = meta(); m.localUpdated = obj.updated || obj.date; m.remoteUpdated = obj.updated || obj.date; setMeta(m);
  }

  /* ---------- Google Identity Services ---------- */
  function loadGIS() {
    if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    if (gisLoading) return gisLoading;
    gisLoading = new Promise(function (res, rej) {
      var s = document.createElement('script'); s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
      s.onload = res; s.onerror = function () { gisLoading = null; rej(new Error('gis')); }; document.head.appendChild(s);
    });
    return gisLoading;
  }
  function getToken(interactive) {
    if (token && Date.now() < tokenExp - 60000) return Promise.resolve(token);
    return loadGIS().then(function () {
      return new Promise(function (res, rej) {
        if (!tokenClient) tokenClient = google.accounts.oauth2.initTokenClient({ client_id: CLIENT_ID, scope: SCOPE, callback: function () {} });
        tokenClient.callback = function (r) {
          if (r && r.access_token) { token = r.access_token; tokenExp = Date.now() + (r.expires_in || 3600) * 1000; res(token); }
          else rej(new Error((r && r.error) || 'auth'));
        };
        tokenClient.error_callback = function (e) { rej(new Error((e && e.type) || 'auth')); };
        var m = meta();
        tokenClient.requestAccessToken({ prompt: interactive ? (m.connected ? '' : 'consent') : 'none', login_hint: m.hint || undefined });
      });
    });
  }

  /* ---------- Drive (appDataFolder) ---------- */
  function api(url, opt) {
    opt = opt || {}; opt.headers = opt.headers || {}; opt.headers.Authorization = 'Bearer ' + token;
    return fetch(url, opt).then(function (r) { if (!r.ok) { var e = new Error('drive ' + r.status); e.status = r.status; throw e; } return r; });
  }
  function findFile() {
    var m = meta();
    var q = encodeURIComponent("name='" + FILE_NAME + "' and trashed=false");
    return api('https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&fields=files(id,modifiedTime)&q=' + q)
      .then(function (r) { return r.json(); })
      .then(function (j) { var f = (j.files || [])[0] || null; m.fileId = f ? f.id : null; setMeta(m); return f; });
  }
  function download(id) { return api('https://www.googleapis.com/drive/v3/files/' + id + '?alt=media').then(function (r) { return r.json(); }); }
  function upload(obj) {
    var m = meta(), body = JSON.stringify(obj);
    if (m.fileId) {
      return api('https://www.googleapis.com/upload/drive/v3/files/' + m.fileId + '?uploadType=media',
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: body })
        .catch(function (e) { if (e.status === 404) { m.fileId = null; setMeta(m); return upload(obj); } throw e; });
    }
    var b = 'mtz' + Date.now();
    var multi = '--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify({ name: FILE_NAME, parents: ['appDataFolder'] }) + '\r\n--' + b +
      '\r\nContent-Type: application/json\r\n\r\n' + body + '\r\n--' + b + '--';
    return api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body: multi })
      .then(function (r) { return r.json(); }).then(function (j) { m.fileId = j.id; setMeta(m); });
  }

  /* ---------- sync logic: newest timestamp wins ---------- */
  function syncNow(interactive) {
    if (busy) return Promise.resolve(); busy = true; status('busy');
    return getToken(interactive).then(findFile).then(function (f) {
      var m = meta();
      if (!f) return upload(snapshot()).then(function () { m = meta(); m.remoteUpdated = m.localUpdated; setMeta(m); return 'pushed'; });
      return download(f.id).then(function (remote) {
        if (!remote || remote.app !== APP_ID || !remote.data) return upload(snapshot()).then(function () { return 'pushed'; });
        if (!meta().everSynced && hasLocalData() && Object.keys(remote.data).length) { pending = remote; return 'choose'; }
        var ru = remote.updated || remote.date || 0, lu = meta().localUpdated || 0;
        if (ru > lu) { applyRemote(remote); return 'pulled'; }
        if (lu > ru) return upload(snapshot()).then(function () { var mm = meta(); mm.remoteUpdated = mm.localUpdated; setMeta(mm); return 'pushed'; });
        return 'same';
      });
    }).then(function (res) {
      busy = false; if (res === 'choose') { status('choose'); return; }
      var m = meta(); m.lastSync = Date.now(); m.everSynced = true; setMeta(m); status('ok');
      if (res === 'pulled') setTimeout(function () { location.reload(); }, 150);   // להציג את הנתונים שהגיעו
    }).catch(function (e) {
      busy = false;
      if (/interaction|consent|login|auth|popup/i.test(String(e && e.message))) status('login'); else status('err');
    });
  }
  function schedulePush() { clearTimeout(pushTimer); pushTimer = setTimeout(function () { if (token) syncNow(false); }, 2500); }

  /* ---------- UI: button + small status ---------- */
  var box, btn, lab, choose, safe;
  function fmtTime(t) { try { return new Date(t).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } }
  function status(s) {
    if (!box) return; var m = meta();
    var txt = { busy: 'מסנכרן…', ok: '✓ מסונכרן עם Google Drive' + (m.lastSync ? ' · ' + fmtTime(m.lastSync) : ''),
      login: 'צריך להתחבר שוב ל-Google', err: 'הסנכרון נכשל זמנית. ננסה שוב', off: 'לא מסונכרן',
      choose: 'נמצאו נתונים גם ב-Drive וגם במכשיר הזה. מה לשמור?' }[s] || '';
    lab.textContent = txt;
    choose.hidden = s !== 'choose';
    var hasSafe = false; try { hasSafe = !!localStorage.getItem(SAFE_KEY); } catch (e) {}
    safe.hidden = !hasSafe || s === 'choose';
    btn.hidden = !(s === 'off' || s === 'login' || s === 'err');
    btn.textContent = s === 'off' ? 'חיבור ל-Google לסנכרון בין מכשירים' : (s === 'err' ? 'ניסיון חוזר' : 'התחברות מחדש');
    var pill = document.getElementById('syncpill');
    if (pill && m.connected && s === 'ok') { pill.textContent = '✓ מסונכרן בין הטלפון למחשב'; pill.className = 'syncpill cloud'; }
  }
  function buildUI() {
    var host = document.querySelector('.titles'); if (!host) return;
    box = document.createElement('div'); box.id = 'gsync';
    box.style.cssText = 'margin-top:6px;display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:.8rem;color:var(--muted,#655F7A)';
    btn = document.createElement('button'); btn.type = 'button';
    btn.style.cssText = 'border:1px solid var(--line,#E1DBEB);background:#fff;border-radius:999px;padding:3px 10px;font:inherit;font-weight:700;color:var(--purple,#6B4BA1);cursor:pointer';
    lab = document.createElement('span');
    choose = document.createElement('span'); choose.hidden = true;
    var bs = btn.style.cssText;
    var useDrive = document.createElement('button'); useDrive.type = 'button'; useDrive.style.cssText = bs; useDrive.textContent = 'להשתמש בנתונים מה-Drive';
    var useHere = document.createElement('button'); useHere.type = 'button'; useHere.style.cssText = bs + ';margin-inline-start:6px'; useHere.textContent = 'להעלות את הנתונים מהמכשיר הזה';
    useDrive.onclick = function () { if (!pending) return; applyRemote(pending); pending = null; var m = meta(); m.everSynced = true; m.lastSync = Date.now(); setMeta(m); location.reload(); };
    useHere.onclick = function () { pending = null; var m = meta(); m.localUpdated = Date.now(); m.everSynced = true; setMeta(m); syncNow(false); };
    choose.appendChild(useDrive); choose.appendChild(useHere);
    safe = document.createElement('a'); safe.href = '#'; safe.hidden = true; safe.textContent = 'הורדת הגיבוי שנשמר לפני הסנכרון';
    safe.style.cssText = 'color:var(--muted,#655F7A);text-decoration:underline';
    safe.onclick = function (e) { e.preventDefault(); try { var o = JSON.parse(localStorage.getItem(SAFE_KEY)); var blob = new Blob([JSON.stringify(o.backup)], { type: 'application/json' });
      var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'matzpen-before-sync-' + new Date(o.savedAt).toISOString().slice(0, 10) + '.json'; a.click(); } catch (err) {} };
    box.appendChild(btn); box.appendChild(lab); box.appendChild(choose); box.appendChild(safe); host.appendChild(box);
    btn.onclick = function () {
      var m = meta();
      m.connected = true; setMeta(m);
      syncNow(true);
    };
    status(meta().connected ? 'login' : 'off');
  }

  function start() {
    buildUI();
    if (meta().connected) syncNow(false);       // ניסיון שקט; אם צריך, יופיע "התחברות מחדש"
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && meta().connected && token) syncNow(false); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
