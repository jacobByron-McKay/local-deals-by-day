// Adds or removes one anonymous "I'm going" mark on an event date.
// Browser -> this function -> Supabase going_set() (secret key, server-side only).
// Nothing personal is stored. The browser sends a random id it keeps for itself; this function
// hashes it, and only the hash reaches the database. So the id is never stored, and a mark can
// only be taken off again by the browser that made it.
// Guards: honeypot, a per-IP burst limit held in memory (the IP is never written anywhere), and
// the database function's own limits (one mark per device per event date, a cap per device, and
// a cap on new marks for one event date in any 10 minutes).

const crypto = require('crypto');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://mnzyobedleurvsixnfzr.supabase.co';
const SECRET = process.env.SUPABASE_SECRET_KEY;
const SITES = new Set(['wlg', 'chc', 'tga', 'akl', 'nsh']);

const hits = new Map();
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 30;
function rateLimited(ip) {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const rec = hits.get(ip) || { n: 0, t: now };
  if (now - rec.t > WINDOW_MS) { rec.n = 0; rec.t = now; }
  rec.n++; hits.set(ip, rec);
  return rec.n > MAX_PER_WINDOW;
}

exports.handler = async (event) => {
  const JSON_H = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: JSON_H, body: '{"error":"POST only"}' };
  if (!SECRET) return { statusCode: 500, headers: JSON_H, body: '{"error":"server not configured"}' };

  let data;
  try { data = JSON.parse(event.body || '{}'); } catch { return { statusCode: 400, headers: JSON_H, body: '{"error":"bad json"}' }; }
  if (!data || typeof data !== 'object') return { statusCode: 400, headers: JSON_H, body: '{"error":"bad json"}' };

  // Honeypot: bots fill hidden fields. Pretend success, store nothing.
  if (data.hp) return { statusCode: 200, headers: JSON_H, body: '{"ok":true}' };

  const site = String(data.site || '');
  const key = String(data.event || '');
  const date = String(data.date || '');
  const device = String(data.device || '');
  const on = data.on === true ? true : data.on === false ? false : null;
  if (!SITES.has(site) || !/^[a-z0-9][a-z0-9-]{0,159}$/.test(key) || !/^\d{4}-\d{2}-\d{2}$/.test(date)
      || !/^[A-Za-z0-9-]{16,64}$/.test(device) || on === null) {
    return { statusCode: 400, headers: JSON_H, body: '{"error":"invalid request"}' };
  }

  const ip = event.headers['x-nf-client-connection-ip'] || (event.headers['x-forwarded-for'] || '').split(',')[0] || 'unknown';
  if (rateLimited(ip)) return { statusCode: 429, headers: JSON_H, body: '{"error":"slow down"}' };

  const deviceHash = crypto.createHash('sha256').update('going|' + site + '|' + device).digest('hex');
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/going_set`, {
      method: 'POST',
      headers: { apikey: SECRET, Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_site: site, p_event: key, p_date: date, p_device: deviceHash, p_on: on }),
    });
    const out = await res.json().catch(() => null);
    if (!res.ok) {
      if (out && out.code === 'P0001') return { statusCode: 429, headers: JSON_H, body: '{"error":"slow down"}' };
      if (out && out.code === '22023') return { statusCode: 400, headers: JSON_H, body: '{"error":"invalid request"}' };
      return { statusCode: 502, headers: JSON_H, body: '{"error":"store failed"}' };
    }
    const n = Number(out);
    return { statusCode: 200, headers: JSON_H, body: JSON.stringify({ ok: true, n: Number.isFinite(n) && n >= 0 ? n : 0 }) };
  } catch (e) {
    return { statusCode: 502, headers: JSON_H, body: '{"error":"store failed"}' };
  }
};
