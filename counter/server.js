// Bramble counter: anonymous daily tallies for the Bramble page, plus a private dashboard.
// It stores only (day, event, source, count). No cookies, no IP addresses, no user agents, no visitor IDs.
// Env (set in Render, never in this repo): DATABASE_URL, DASH_PASSWORD. Optional: SITE_ORIGIN.
const http = require('http');
const crypto = require('crypto');
const { Pool } = require('pg');

const PORT = process.env.PORT || 10000;
const PASSWORD = process.env.DASH_PASSWORD || '';
const DB = process.env.DATABASE_URL || '';
const ORIGIN = process.env.SITE_ORIGIN || 'https://bramble-q2yw.onrender.com';
const TZ = 'America/Denver';

// Only these fixed words are ever stored, so nothing a browser sends can end up in the table as free text.
const EVENTS = { visit: 'Page opened', visitor: 'Devices (first open that day)', play: 'Pulled his face', math: 'Opened Math mode',
  round: 'Math rounds finished', clay: 'Used Clay-Face', voice: 'Turned on voice', command: 'Typed or spoken commands', look: 'Changed his look' };
const SOURCES = ['youtube', 'instagram', 'tiktok', 'facebook', 'google', 'direct', 'other'];
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|lighthouse|pingdom|uptime|curl|wget|python|axios|node-fetch|go-http|headless/i;

let pool = null, ready = false, dbError = '';
async function init() {
  if (!DB) { dbError = 'DATABASE_URL is not set'; return; }
  try {
    pool = new Pool({ connectionString: DB, ssl: /localhost|127\.0\.0\.1|\/tmp/.test(DB) ? false : { rejectUnauthorized: false }, max: 3 });
    await pool.query(`CREATE TABLE IF NOT EXISTS bramble_daily (
      day date NOT NULL, event text NOT NULL, source text NOT NULL, n integer NOT NULL DEFAULT 0,
      PRIMARY KEY (day, event, source))`);
    ready = true; dbError = '';
  } catch (e) { dbError = e.message; console.error('db init failed:', e.message); }
}

// A light per-address rate limit, held in memory for one minute and never written anywhere.
const recent = new Map();
setInterval(() => recent.clear(), 60000).unref();
function tooMany(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const k = crypto.createHash('sha1').update(ip).digest('base64').slice(0, 12), n = (recent.get(k) || 0) + 1;
  recent.set(k, n); return n > 40;
}
function readBody(req, max = 512) {
  return new Promise((resolve, reject) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > max) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => resolve(d)); req.on('error', reject);
  });
}
function authed(req) {
  if (!PASSWORD) return false;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const pw = Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':');
  const a = Buffer.from(pw), b = Buffer.from(PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function hit(req, res) {
  res.setHeader('Access-Control-Allow-Origin', ORIGIN); res.setHeader('Vary', 'Origin');
  const done = () => { res.writeHead(204); res.end(); };
  try {
    if (!ready || req.headers.origin !== ORIGIN || BOT.test(req.headers['user-agent'] || '') || tooMany(req)) return done();
    const j = JSON.parse(await readBody(req));
    const event = String(j.e || ''), source = SOURCES.includes(j.s) ? j.s : 'other';
    if (!Object.prototype.hasOwnProperty.call(EVENTS, event)) return done();
    await pool.query(`INSERT INTO bramble_daily (day, event, source, n) VALUES ((now() AT TIME ZONE $3)::date, $1, $2, 1)
      ON CONFLICT (day, event, source) DO UPDATE SET n = bramble_daily.n + 1`, [event, source, TZ]);
  } catch (e) { /* counting must never break the page */ }
  done();
}

async function dashboard(res) {
  const q = async (sql, p) => (await pool.query(sql, p)).rows;
  const days = await q(`SELECT to_char(d, 'Dy Mon DD') AS label,
      coalesce((SELECT sum(n) FROM bramble_daily WHERE day = d AND event = 'visit'), 0)::int AS visits,
      coalesce((SELECT sum(n) FROM bramble_daily WHERE day = d AND event = 'visitor'), 0)::int AS devices,
      coalesce((SELECT sum(n) FROM bramble_daily WHERE day = d AND event = 'play'), 0)::int AS plays
    FROM generate_series((now() AT TIME ZONE $1)::date - 29, (now() AT TIME ZONE $1)::date, interval '1 day') AS g(d) ORDER BY d DESC`, [TZ]);
  const bySource = await q(`SELECT source, sum(n)::int AS n FROM bramble_daily WHERE event = 'visit' GROUP BY source ORDER BY n DESC`);
  const byEvent = await q(`SELECT event, sum(n)::int AS n FROM bramble_daily GROUP BY event`);
  const ev = Object.fromEntries(byEvent.map(r => [r.event, r.n])), total = ev.visit || 0;
  const max = Math.max(1, ...days.map(d => d.visits));
  const bar = (n, m) => `<span class="bar" style="width:${Math.round(100 * n / Math.max(1, m))}%"></span>`;
  const tile = (label, n, sub) => `<div class="tile"><b>${n}</b><span>${esc(label)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}</div>`;
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Bramble: visits</title><style>
body{margin:0;background:#f3ead8;color:#2a2418;font:16px/1.45 system-ui,-apple-system,sans-serif}
main{max-width:720px;margin:0 auto;padding:20px 16px 40px}h1{font:600 28px/1.1 Georgia,serif;margin:0 0 4px}h2{font-size:17px;margin:26px 0 8px}
p{margin:0 0 6px;color:#6b5f48}.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-top:14px}
.tile{background:#fffaf0;border:1.5px solid #d3c3a0;border-radius:14px;padding:12px}.tile b{display:block;font:600 30px/1 Georgia,serif;color:#b5541f}
.tile span{display:block;margin-top:4px;font-size:14px}.tile small{color:#6b5f48}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}td,th{text-align:left;padding:6px 8px;border-bottom:1px solid #e2d5b8;font-size:14px}
th{color:#6b5f48;font-weight:600}td.n{text-align:right;width:56px}td.b{width:45%}.bar{display:block;height:12px;border-radius:6px;background:#b5541f;min-width:2px}
</style></head><body><main>
<h1>Bramble: visits</h1>
<p>Anonymous counts for ${esc(ORIGIN.replace('https://', ''))}. Nothing here identifies a person: no cookies, addresses or visitor IDs are kept. Days are Denver time.</p>
<div class="tiles">
${tile('Page opens, all time', total)}
${tile('Devices, all time', ev.visitor || 0, 'first open each day per device')}
${tile('Pulled his face', ev.play || 0, total ? Math.round(100 * (ev.play || 0) / total) + '% of opens' : '')}
${tile('Opened Math mode', ev.math || 0, (ev.round || 0) + ' rounds finished')}
</div>
<h2>Where visits came from</h2>
<table><tr><th>Source</th><th></th><th class="n">Opens</th></tr>
${bySource.length ? bySource.map(r => `<tr><td>${esc(r.source)}</td><td class="b">${bar(r.n, total)}</td><td class="n">${r.n}</td></tr>`).join('') : '<tr><td colspan="3">No visits yet.</td></tr>'}
</table>
<h2>What people did</h2>
<table><tr><th>Action</th><th class="n">Times</th></tr>
${Object.keys(EVENTS).filter(k => k !== 'visit' && k !== 'visitor').map(k => `<tr><td>${esc(EVENTS[k])}</td><td class="n">${ev[k] || 0}</td></tr>`).join('')}
</table>
<h2>Last 30 days</h2>
<table><tr><th>Day</th><th></th><th class="n">Opens</th><th class="n">Devices</th><th class="n">Played</th></tr>
${days.map(d => `<tr><td>${esc(d.label)}</td><td class="b">${d.visits ? bar(d.visits, max) : ''}</td><td class="n">${d.visits}</td><td class="n">${d.devices}</td><td class="n">${d.plays}</td></tr>`).join('')}
</table>
</main></body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(html);
}

http.createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0];
  try {
    if (path === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(ready ? 'ok' : 'ok (database not connected)'); }
    if (path === '/hit' && req.method === 'POST') return hit(req, res);
    if (path === '/hit' && req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' }); return res.end();
    }
    if (path === '/' && req.method === 'GET') {
      if (!PASSWORD) { res.writeHead(503, { 'Content-Type': 'text/plain' }); return res.end('Dashboard is locked: set DASH_PASSWORD in this service\'s Environment settings on Render.'); }
      if (!authed(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Bramble visits", charset="UTF-8"', 'Content-Type': 'text/plain' }); return res.end('Password required'); }
      if (!ready) { await init(); if (!ready) { res.writeHead(503, { 'Content-Type': 'text/plain' }); return res.end('Database not connected: ' + (DB ? 'could not connect.' : 'set DATABASE_URL in this service\'s Environment settings on Render.')); } }
      return dashboard(res);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found');
  } catch (e) { console.error(e.message); try { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Something went wrong'); } catch (_) {} }
}).listen(PORT, () => { console.log('bramble-counter listening on ' + PORT); init(); });
