/* =====================================================================
   Malbun Push-Versand & Backups – Cloudflare Worker
   Läuft jede Minute (Cron-Trigger "* * * * *"):
     1. sucht fällige Nachrichten in Firestore (Sammlung "messages", Feld next_at <= jetzt)
        und schickt sie über Firebase Cloud Messaging an alle Geräte (pushTokens)
     2. sichert alle 12 Stunden die komplette Datenbank in den KV-Speicher "BACKUPS"
        (in kleinen Schritten über mehrere Minuten verteilt, behält die letzten 14 Sicherungen)

   Benötigte Einstellungen im Worker (Settings → Variables and Secrets / Bindings):
     FIREBASE_SERVICE_ACCOUNT  (Secret)       = kompletter Inhalt der Dienstkonto-JSON
     SITE_URL                  (Text)         = Adresse der Website, z. B. https://malbun27.mnfr4352.workers.dev
     BACKUPS                   (KV-Namespace) = Speicher für die Sicherungen (ohne: keine Backups)

   Außerdem (nur für eingeloggte Admins, geprüft über deren Firebase-Login):
     POST /reset       – neues Passwort für „Passwort vergessen“-Tickets (Admin-Passwörter nur der King)
     POST /wipe-auth   – Logins gelöschter Konten entfernen (nur King of Admin)
     GET  /backups     – Liste der Sicherungen (nur King)
     GET  /backup?id=  – eine Sicherung herunterladen (nur King)
     POST /backup-now  – Sicherung in der nächsten Minute starten (nur King)
   ===================================================================== */
const REPEAT_MS = { none: 0, hourly: 3600e3, daily: 86400e3, weekly: 7 * 86400e3 };
const KING = 'manu';
const BACKUP_EVERY = 12 * 3600e3, BACKUP_KEEP = 14;
const BACKUP_SKIP = ['avatars'];                      // Profilbilder nicht sichern (groß, jederzeit neu hochladbar)
const HEAVY = ['receiptImages'];                      // große Dokumente: kleine Seiten, eine Seite pro Minute

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      try { await run(env); } catch (e) { console.error('Push:', e); }
      try { await backupStep(env); } catch (e) { console.error('Backup:', e); }
    })());
  },
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname;
    if (['/reset', '/wipe-auth', '/backups', '/backup', '/backup-now'].includes(p)) {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      try {
        if (p === '/reset') return await resetPassword(req, env);
        if (p === '/wipe-auth') return await wipeAuth(req, env);
        const who = await caller(req, env);
        if (who.error) return who.error;
        if (!who.isKing) return json({ fehler: 'Nur der King of Admin' }, 403);
        if (!env.BACKUPS) return json({ fehler: 'Kein Speicher „BACKUPS“ verbunden' }, 501);
        if (p === '/backups') return await listBackups(env);
        if (p === '/backup-now') { if (req.method !== 'POST') return json({ fehler: 'Nur POST' }, 405); await env.BACKUPS.put('force', '1'); return json({ ok: true }); }
        if (p === '/backup') return await downloadBackup(env, url.searchParams.get('id') || '');
      } catch (e) { return json({ fehler: String(e.message || e) }, 500); }
    }
    if (p === '/status') {
      try { const r = await run(env, true); return json(r); } catch (e) { return json({ fehler: String(e.message || e) }, 500); }
    }
    return new Response('Malbun Push-Worker läuft. Test: /status', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
};
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type', 'access-control-max-age': '86400' };
const json = (o, s = 200) => new Response(JSON.stringify(o, null, 2), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS } });
const fsBaseOf = pid => `https://firestore.googleapis.com/v1/projects/${pid}/databases/(default)/documents`;

// ---------- Wer fragt? (Firebase-Login prüfen) ----------
async function caller(req, env) {
  const idToken = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!idToken) return { error: json({ fehler: 'Nicht angemeldet' }, 401) };
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT), pid = sa.project_id;
  let claims;
  try { claims = JSON.parse(atob(idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch (e) { return { error: json({ fehler: 'Ungültiges Login' }, 401) }; }
  const uid = claims.user_id || claims.sub;
  if (claims.aud !== pid) return { error: json({ fehler: 'Falsches Projekt' }, 401) };
  // Firestore prüft das Token beim Lesen des eigenen Profils – ungültige Tokens werden abgelehnt
  const me = await fetch(`${fsBaseOf(pid)}/users/${encodeURIComponent(uid)}`, { headers: { authorization: `Bearer ${idToken}` } });
  if (!me.ok) return { error: json({ fehler: 'Login nicht gültig' }, 401) };
  const profile = fromFs((await me.json()).fields);
  const isAdmin = profile.is_admin === true;
  if (!isAdmin) return { error: json({ fehler: 'Nur für Admins' }, 403) };
  return { uid, sa, pid, isAdmin, isKing: isAdmin && String(claims.email || '').split('@')[0] === KING };
}

// ---------- App zurücksetzen: Logins gelöschter Konten entfernen (nur King of Admin) ----------
async function wipeAuth(req, env) {
  if (req.method !== 'POST') return json({ fehler: 'Nur POST' }, 405);
  const who = await caller(req, env);
  if (who.error) return who.error;
  if (!who.isKing) return json({ fehler: 'Nur der King of Admin' }, 403);
  const { uids } = await req.json();
  const list = (Array.isArray(uids) ? uids : []).filter(u => typeof u === 'string' && u && u !== who.uid);
  if (!list.length) return json({ ok: true, geloescht: 0 });
  const token = await googleToken(who.sa, 'https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform');
  let n = 0;
  for (let i = 0; i < list.length; i += 1000) {
    const part = list.slice(i, i + 1000);
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${who.pid}/accounts:batchDelete`, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ localIds: part, force: true }) });
    if (!r.ok) return json({ fehler: 'Firebase: ' + r.status + ' ' + await r.text(), geloescht: n }, 502);
    const d = await r.json().catch(() => ({})); n += part.length - (d.errors || []).length;
  }
  return json({ ok: true, geloescht: n });
}

// ---------- Passwort zurücksetzen (nur Admins) ----------
async function resetPassword(req, env) {
  if (req.method !== 'POST') return json({ fehler: 'Nur POST' }, 405);
  const who = await caller(req, env);
  if (who.error) return who.error;
  const { uid, password } = await req.json();
  if (!uid || typeof password !== 'string' || password.length < 8) return json({ fehler: 'Ungültige Anfrage' }, 400);
  const token = await googleToken(who.sa, 'https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform');
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const t = await fetch(`${fsBaseOf(who.pid)}/users/${encodeURIComponent(uid)}`, { headers: H });
  if (!t.ok) return json({ fehler: 'Nutzer nicht gefunden' }, 404);
  const target = fromFs((await t.json()).fields);
  if (target.is_admin === true && !who.isKing) return json({ fehler: 'Admin-Passwörter setzt nur der King of Admin' }, 403);
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${who.pid}/accounts:update`, { method: 'POST', headers: H, body: JSON.stringify({ localId: uid, password }) });
  if (!r.ok) return json({ fehler: 'Firebase: ' + r.status + ' ' + await r.text() }, 502);
  return json({ ok: true });
}

// ---------- Backups ----------
// Ablauf: Alle 12 h legt der Worker einen „Auftrag“ an und arbeitet ihn danach jede Minute Stück für Stück ab
// (wenige Seiten pro Minute, damit die Rechenzeit im kostenlosen Tarif reicht). Jede Seite der Firestore-Antwort
// wird unverändert als eigener Eintrag gespeichert, am Ende kommt eine Übersicht dazu.
async function backupStep(env) {
  if (!env.BACKUPS) return;
  const KV = env.BACKUPS;
  let job = await KV.get('job', 'json');
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT), pid = sa.project_id;
  if (!job) {
    const last = Number(await KV.get('last') || 0), force = await KV.get('force');
    if (!force && Date.now() - last < BACKUP_EVERY) return;
    const token = await googleToken(sa);
    const r = await fetch(`${fsBaseOf(pid)}:listCollectionIds`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ pageSize: 200 }) });
    if (!r.ok) throw new Error('Sammlungen: ' + r.status + ' ' + await r.text());
    const cols = ((await r.json()).collectionIds || []).filter(c => !BACKUP_SKIP.includes(c)).sort();
    const d = new Date(), pad = n => String(n).padStart(2, '0');
    job = { id: `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`, at: d.toISOString(), cols, ci: 0, page: '', parts: [], docs: 0, bytes: 0 };
    await KV.put('job', JSON.stringify(job));
    await KV.put('last', String(Date.now()));
    await KV.delete('force');
    return;
  }
  const token = await googleToken(sa);
  for (let n = 0; n < 4; n++) {
    if (job.ci >= job.cols.length) return finishBackup(KV, job);
    const col = job.cols[job.ci], heavy = HEAVY.includes(col);
    const r = await fetch(`${fsBaseOf(pid)}/${col}?pageSize=${heavy ? 8 : 300}${job.page ? '&pageToken=' + encodeURIComponent(job.page) : ''}`, { headers: { authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`Lesen ${col}: ${r.status}`);
    const text = await r.text();
    const key = `bk:${job.id}:${job.parts.length}`;
    await KV.put(key, text);
    let cnt = 0, i = -1; while ((i = text.indexOf('"createTime"', i + 1)) !== -1) cnt++;
    job.parts.push({ key, col }); job.bytes += text.length; job.docs += cnt;
    const m = text.slice(-400).match(/"nextPageToken"\s*:\s*"([^"]+)"/);
    if (m) job.page = m[1]; else { job.ci++; job.page = ''; }
    if (heavy) break;
  }
  if (job.ci >= job.cols.length) return finishBackup(KV, job);
  await KV.put('job', JSON.stringify(job));
}
async function finishBackup(KV, job) {
  await KV.put(`idx:${job.id}`, JSON.stringify({ id: job.id, at: job.at, parts: job.parts }));
  await KV.put(`meta:${job.id}`, '1', { metadata: { at: job.at, docs: job.docs, bytes: job.bytes } });
  await KV.delete('job');
  // Alte Sicherungen löschen
  const metas = (await KV.list({ prefix: 'meta:' })).keys.map(k => k.name.slice(5)).sort().reverse();
  for (const old of metas.slice(BACKUP_KEEP)) {
    const idx = await KV.get(`idx:${old}`, 'json');
    for (const p of (idx?.parts || [])) await KV.delete(p.key);
    await KV.delete(`idx:${old}`); await KV.delete(`meta:${old}`);
  }
}
async function listBackups(env) {
  const keys = (await env.BACKUPS.list({ prefix: 'meta:' })).keys;
  const job = await env.BACKUPS.get('job', 'json');
  const backups = keys.map(k => ({ id: k.name.slice(5), ...(k.metadata || {}) })).sort((a, b) => b.id.localeCompare(a.id));
  return json({ backups, laeuft: job ? `${job.ci} von ${job.cols.length} Sammlungen` : null });
}
async function downloadBackup(env, id) {
  const idx = await env.BACKUPS.get(`idx:${id}`, 'json');
  if (!idx) return json({ fehler: 'Sicherung nicht gefunden' }, 404);
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter(), enc = new TextEncoder();
  (async () => {
    await w.write(enc.encode(`{"app":"malbun","format":"firestore-rest-v1","id":${JSON.stringify(idx.id)},"at":${JSON.stringify(idx.at)},"parts":[`));
    for (let i = 0; i < idx.parts.length; i++) {
      const p = idx.parts[i], body = await env.BACKUPS.get(p.key);
      await w.write(enc.encode(`${i ? ',' : ''}{"collection":${JSON.stringify(p.col)},"page":${body || '{}'}}`));
    }
    await w.write(enc.encode(']}')); await w.close();
  })();
  return new Response(readable, { headers: { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="malbun-backup-${id}.json"`, ...CORS } });
}

// ---------- Push-Nachrichten ----------
export async function run(env, dryRun = false) {
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const pid = sa.project_id, now = Date.now();
  const token = await googleToken(sa);
  const fsBase = fsBaseOf(pid);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  // 1. Fällige Nachrichten
  const q = await fetch(`${fsBase}:runQuery`, { method: 'POST', headers: H, body: JSON.stringify({ structuredQuery: {
    from: [{ collectionId: 'messages' }],
    where: { fieldFilter: { field: { fieldPath: 'next_at' }, op: 'LESS_THAN_OR_EQUAL', value: { integerValue: String(now) } } } } }) });
  if (!q.ok) throw new Error('Firestore-Abfrage: ' + q.status + ' ' + await q.text());
  const due = (await q.json()).filter(r => r.document).map(r => ({ name: r.document.name, ...fromFs(r.document.fields) }))
    .filter(m => m.active !== false);
  if (dryRun) {
    const out = { jetzt: new Date(now).toISOString(), faellig: due.map(m => m.title) };
    if (env.BACKUPS) { const last = Number(await env.BACKUPS.get('last') || 0); out.letztes_backup = last ? new Date(last).toISOString() : 'noch keins'; }
    else out.backups = 'kein Speicher „BACKUPS“ verbunden';
    return out;
  }
  if (!due.length) return { gesendet: 0 };

  // 2. Alle Geräte
  const tokens = [];
  let page = '';
  do {
    const r = await fetch(`${fsBase}/pushTokens?pageSize=300${page ? '&pageToken=' + page : ''}`, { headers: H });
    const d = await r.json();
    (d.documents || []).forEach(doc => (fromFs(doc.fields).tokens || []).forEach(t => tokens.push({ t, doc: doc.name })));
    page = d.nextPageToken || '';
  } while (page);

  // 3. Senden
  const dead = new Map();
  let ok = 0;
  for (const m of due) {
    for (const { t, doc } of tokens) {
      const res = await fetch(`https://fcm.googleapis.com/v1/projects/${pid}/messages:send`, { method: 'POST', headers: H, body: JSON.stringify({ message: {
        token: t,
        notification: { title: m.title, body: m.body || '' },
        data: { tab: 'news' },
        android: { priority: 'high', notification: { sound: 'default', default_vibrate_timings: true } },
        webpush: { notification: { icon: (env.SITE_URL || '') + '/icon-192.png' }, fcm_options: env.SITE_URL ? { link: env.SITE_URL } : undefined }
      } }) });
      if (res.ok) ok++;
      else if (res.status === 404 || res.status === 400) { (dead.get(doc) || dead.set(doc, []).get(doc)).push(t); }
    }
    // 4. Nächsten Termin setzen
    const iv = REPEAT_MS[m.repeat] || 0;
    let next = null;
    if (iv) { next = m.at + (Math.floor((now - m.at) / iv) + 1) * iv; if (m.until && next > m.until) next = null; }
    await patch(m.name, { next_at: next, last_sent_at: now, sent_count: (m.sent_count || 0) + 1 }, H);
  }
  // 5. Ungültige Geräte-Kennungen entfernen
  for (const [doc, list] of dead) {
    const r = await fetch(`https://firestore.googleapis.com/v1/${doc}`, { headers: H });
    const cur = fromFs((await r.json()).fields || {}).tokens || [];
    await patch(doc, { tokens: cur.filter(x => !list.includes(x)) }, H);
  }
  return { gesendet: ok, nachrichten: due.length, geraete: tokens.length };
}

async function patch(name, obj, H) {
  const mask = Object.keys(obj).map(k => 'updateMask.fieldPaths=' + k).join('&');
  const r = await fetch(`https://firestore.googleapis.com/v1/${name}?${mask}`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields: toFs(obj) }) });
  if (!r.ok) throw new Error('Firestore-Update: ' + r.status + ' ' + await r.text());
}

// ---------- Firestore-Werte umwandeln ----------
function fromVal(v) {
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromVal);
  if ('mapValue' in v) return fromFs(v.mapValue.fields || {});
  if ('timestampValue' in v) return v.timestampValue;
  return null;
}
const fromFs = f => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, fromVal(v)]));
function toVal(x) {
  if (x === null || x === undefined) return { nullValue: null };
  if (typeof x === 'number') return Number.isInteger(x) ? { integerValue: String(x) } : { doubleValue: x };
  if (typeof x === 'boolean') return { booleanValue: x };
  if (Array.isArray(x)) return { arrayValue: { values: x.map(toVal) } };
  if (typeof x === 'object') return { mapValue: { fields: toFs(x) } };
  return { stringValue: String(x) };
}
const toFs = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, toVal(v)]));

// ---------- Google-Zugangstoken aus dem Dienstkonto (JWT, RS256) ----------
async function googleToken(sa, scope = 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging') {
  const b64 = s => btoa(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64(JSON.stringify({ iss: sa.client_email, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600, scope }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${claim}`)));
  const jwt = `${head}.${claim}.${b64(String.fromCharCode(...sig))}`;
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}` });
  const d = await r.json();
  if (!d.access_token) throw new Error('Google-Anmeldung fehlgeschlagen: ' + JSON.stringify(d));
  return d.access_token;
}
