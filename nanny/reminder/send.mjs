// Nanny Ledger: Saturday reminder sender.
// Runs from GitHub Actions (see .github/workflows/nanny-reminder.yml). No dependencies.
//
// What it does: on Saturday morning (New York time) it looks at the household's
// "reminder mailbox" in the database. If the work week that just ended is not marked
// paid, it sends a notification to every phone that turned reminders on.
//
// What it can see: only the mailbox (paid yes/no per week, and the phones' notification
// addresses). It cannot see hours, pay, notes, or the PIN. The mailbox id comes from the
// repository secret NANNY_REMINDER_CODE and is never printed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SITE = 'https://mike2002w.github.io/Pelobrossss/nanny/';
const TZ = process.env.REMINDER_TZ || 'America/New_York';
const HOUR = Number(process.env.REMINDER_HOUR || 9);       // local hour to send at
const WEEKDAY = Number(process.env.REMINDER_WEEKDAY || 6); // 6 = Saturday

const b64u = buf => Buffer.from(buf).toString('base64url');
const unb64u = s => Buffer.from(String(s), 'base64url');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

// ---------- Web Push message encryption (RFC 8291, aes128gcm) ----------
// `test` lets the self-check supply the fixed key and salt from the RFC's worked example.
export function encryptPush(sub, plaintext, test) {
  const uaPublic = unb64u(sub.keys.p256dh), authSecret = unb64u(sub.keys.auth);
  const ecdh = crypto.createECDH('prime256v1');
  if (test) ecdh.setPrivateKey(test.asPrivate); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const salt = test ? test.salt : crypto.randomBytes(16);
  const shared = ecdh.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([1])])).subarray(0, 12);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head, 0); head.writeUInt32BE(4096, 16); head[20] = asPublic.length;
  return Buffer.concat([head, asPublic, body]);
}

// ---------- VAPID (RFC 8292): proves to the push service who is sending ----------
export function vapidAuth(endpoint, vapid) {
  const key = crypto.createPrivateKey({ key: vapid.privateJwk, format: 'jwk' });
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + claims), { key, dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + head + '.' + claims + '.' + b64u(sig) + ', k=' + vapid.publicKey;
}

export async function sendPush(sub, vapid, message) {
  if (!/^https:\/\//.test(sub.endpoint || '')) return 0;
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '43200', Urgency: 'normal', Authorization: vapidAuth(sub.endpoint, vapid) },
    body: encryptPush(sub, JSON.stringify(message)),
  });
  return r.status;
}

// ---------- which week, and is it time ----------
export function localNow(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(date).map(x => [x.type, x.value]));
  return { date: p.year + '-' + p.month + '-' + p.day, hour: Number(p.hour), weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dow = iso => new Date(iso + 'T12:00:00Z').getUTCDay();
// The week to check is the pay week that contains "yesterday" (the Friday before a Saturday run).
export function weekToCheck(todayIso, status) {
  const y = addDays(todayIso, -1);
  const ws = Number.isInteger(status && status.weekStart) ? status.weekStart : 1;
  const start = addDays(y, -((dow(y) - ws + 7) % 7));
  const weeks = (status && status.weeks) || {};
  return { start, paid: weeks[start] === true };
}
export function weekLabel(startIso) {
  return new Date(startIso + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// ---------- the database (Firestore REST) ----------
function fromValue(v) {
  if (v == null) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('mapValue' in v) return fromFields(v.mapValue.fields);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromValue);
  if ('timestampValue' in v) return v.timestampValue;
  return null;
}
function fromFields(f) { const o = {}; for (const k of Object.keys(f || {})) o[k] = fromValue(f[k]); return o; }
function makeDb(code) {
  const cfg = fs.readFileSync(fileURLToPath(new URL('../firebase-config.js', import.meta.url)), 'utf8');
  const project = (cfg.match(/projectId:\s*"([^"]+)"/) || [])[1], key = (cfg.match(/apiKey:\s*"([^"]+)"/) || [])[1];
  if (!project || !key) throw new Error('could not read the database settings');
  const base = 'https://firestore.googleapis.com/v1/projects/' + project + '/databases/(default)/documents/ledgers/' + code + '/';
  const call = async (method, path, body) => {
    const r = await fetch(base + path + (path.includes('?') ? '&' : '?') + 'key=' + key, { method, headers: { Referer: SITE, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('database request failed: HTTP ' + r.status);
    return r.json();
  };
  return {
    get: async path => { const d = await call('GET', path); return d ? fromFields(d.fields) : null; },
    list: async path => { const d = await call('GET', path + '?pageSize=100'); return ((d && d.documents) || []).map(x => ({ id: x.name.split('/').pop(), data: fromFields(x.fields) })); },
    setString: (path, field, value) => call('PATCH', path, { fields: { [field]: { stringValue: value } } }),
    remove: path => call('DELETE', path),
  };
}

async function main() {
  const code = (process.env.NANNY_REMINDER_CODE || '').trim();
  if (!/^[0-9a-f]{64}$/.test(code)) { console.log('Reminder code is not set up yet. Nothing to do.'); return; }
  const test = /^(true|1|test)$/i.test(process.env.REMINDER_TEST || '');
  const db = makeDb(code);
  const now = localNow(new Date(), TZ);
  let message;
  if (test) {
    message = { title: 'Nanny Ledger', body: 'Test: Saturday reminders are set up.', url: SITE };
  } else {
    if (now.weekday !== WEEKDAY || now.hour < HOUR) { console.log('Not time yet.'); return; }
    const sent = await db.get('status/sent');
    if (sent && sent.date === now.date) { console.log('Already handled today.'); return; }
    const week = weekToCheck(now.date, await db.get('status/main'));
    if (week.paid) { console.log('Check complete.'); return; }
    message = { title: 'Nanny Ledger', body: 'The week of ' + weekLabel(week.start) + ' is not marked as paid yet.', url: SITE };
  }
  const vapid = await db.get('config/vapid');
  const phones = await db.list('push');
  if (!vapid || !vapid.privateJwk || !phones.length) { console.log(test ? 'No phone has turned reminders on yet.' : 'Check complete.'); return; }
  let ok = 0, failed = 0;
  for (const p of phones) {
    let status = 0;
    try { status = await sendPush(JSON.parse(p.data.sub), vapid, message); } catch (e) { status = -1; }
    if (status >= 200 && status < 300) ok++;
    else if (status === 404 || status === 410) await db.remove('push/' + p.id);   // that phone turned notifications off or reinstalled
    else { failed++; console.log('A notification was not accepted (HTTP ' + status + ').'); }
  }
  if (!test) await db.setString('status/sent', 'date', now.date);
  if (test) console.log('Test finished: ' + ok + ' delivered to the notification service, ' + failed + ' failed.');
  else console.log('Check complete.');
  if (failed && !ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.log('Reminder run failed: ' + e.message); process.exitCode = 1; });
}
