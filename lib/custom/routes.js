// Custom Growth Blueprint portal: client link, intake API, generation, admin tab, Whop hooks.
const express = require('express');
const fs = require('fs');
const path = require('path');
const sgMail = require('@sendgrid/mail');
const config = require('../config');
const logger = require('../logger');
const { makeCompressor } = require('./compress');
const { withRetry } = require('../retry');
const store = require('./store');
const { generate, transcript } = require('./generate');

const VIEWS = path.join(__dirname, '..', '..', 'views', 'custom');
const INTAKE = fs.readFileSync(path.join(VIEWS, 'intake.html'), 'utf8');
const BLUEPRINT = fs.readFileSync(path.join(VIEWS, 'blueprint.html'), 'utf8');
const PORTAL_UI = fs.readFileSync(path.join(VIEWS, 'portal-ui.html'), 'utf8');
const ADMIN_CSS = fs.readFileSync(path.join(VIEWS, 'admin.css'), 'utf8');

const BASE_URL = (process.env.BASE_URL || 'https://whop-webhook-production.up.railway.app').replace(/\/$/, '');
const RELEASE_CHECKOUT_URL = process.env.RELEASE_CHECKOUT_URL || '';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'contact@vibralstudio.com';
const MAX_UPLOAD = 100 * 1024 * 1024; // one-shot uploads (images, small audio)
const MAX_BIG = 400 * 1024 * 1024;    // WAV masters, uploaded in parts
const PART = 8 * 1024 * 1024;         // every part is exactly PART bytes except the last
const AUDIO_EXT = { '.wav': 'audio/wav', '.wave': 'audio/wav', '.aif': 'audio/aiff', '.aiff': 'audio/aiff', '.flac': 'audio/flac', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4' };
function fileMime(type, name) {
  let mime = String(type || '').split(';')[0].trim().toLowerCase();
  const byExt = AUDIO_EXT[path.extname(String(name || '')).toLowerCase()];
  if (byExt && (!/^(image|audio)\//.test(mime) || mime === 'audio/vnd.wave' || mime === 'audio/wave' || mime === 'audio/x-wav')) mime = byExt;
  return /^(image|audio)\//.test(mime) ? mime : null;
}
// V4 (Edit my look + track vault) rollout: V4_BETA=token1,token2 turns it on for those links only. Remove the variable to turn it on for everyone.
const V4_BETA = (process.env.V4_BETA || '').split(',').map((t) => t.trim()).filter(Boolean);
const v4On = (token) => !V4_BETA.length || V4_BETA.includes(token);
// BETA=token1,token2 shows the next design tweaks on those links only, to test before rolling out.
const BETA = (process.env.BETA || '').split(',').map((t) => t.trim()).filter(Boolean);

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeJSON = (o) => JSON.stringify(o).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16));
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—');
const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/heic': '.heic', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac', 'audio/flac': '.flac' };

// ---------- pages ----------
function page(title, body, { tabs = false } = {}) {
  const nav = tabs ? `<header class="bar"><div class="mark">VIBRAL<span>.</span></div><nav class="tabs"><a href="/admin">VGB</a><a href="/admin/custom" class="on">Custom</a></nav><span></span></header>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${ADMIN_CSS}
.tabs{display:flex;gap:6px}.tabs a{color:var(--muted);padding:8px 14px;border-radius:999px;font-weight:600;font-size:13.5px;border:1px solid transparent}.tabs a.on{color:var(--ink);border-color:var(--line);background:var(--surface)}.tabs a:hover{text-decoration:none;color:var(--ink)}</style></head><body>${nav}${body}</body></html>`;
}
function notFound(res) {
  res.status(404).send(page('Not found', `<main class="center"><div class="mark">VIBRAL<span>.</span></div><h1>This link doesn't exist.</h1><p class="muted">Check the link in your email, or write to contact@vibralstudio.com.</p></main>`));
}
async function renderBlueprint(client, n) {
  const v = n ? await store.version(client.id, n) : await store.latest(client.id);
  if (!v) return null;
  const versions = await store.versions(client.id);
  const vb = { token: client.token, n: v.n, versions: versions.map((x) => ({ n: x.n, label: x.label, kind: x.kind })), credits: client.credits, checkout: RELEASE_CHECKOUT_URL, latest: versions[versions.length - 1].n };
  const v4 = v4On(client.token);
  const profile = v4 ? cleanProfile(client.profile || {}, client.token) : {};
  // Function replacers so a '$' in the content is never read as a replace pattern.
  const portal = PORTAL_UI.replace('__VB__', () => safeJSON({ ...vb, profile, v4 }));
  return BLUEPRINT.replace('__BP_DATA__', () => safeJSON(v.content)).replace('__PROFILE__', () => safeJSON(profile)).replace('__V4__', () => (v4 ? 'true' : 'false')).replace('__VN__', () => String(v.n || 1)).replace('__VLATEST__', () => String(v.n === vb.latest)).replace('__BETA__', () => (BETA.includes(client.token) ? 'true' : 'false')).replace('<!--VB-PORTAL-->', () => portal);
}


// ---------- artist profile (editable by the artist, shared by every version) ----------
const HEX = /^#[0-9a-f]{6}$/i;
const TRACK_STATUS = ['Idea', 'In progress', 'Finished', 'Released'];
function cleanProfile(p, token) {
  const own = (u) => typeof u === 'string' && u.startsWith(`/u/${token}/`) && u.length < 200 ? u : null;
  const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const out = {};
  if (own(p.pressPic)) out.pressPic = p.pressPic;
  if (own(p.logo)) out.logo = p.logo;
  if (Array.isArray(p.palette) && p.palette.length === 3 && p.palette.every((c) => HEX.test(c))) out.palette = p.palette.map((c) => c.toLowerCase());
  if (Array.isArray(p.world)) { const w = p.world.slice(0, 3).map((u) => own(u)); if (w.some(Boolean)) out.world = w; }
  if (Array.isArray(p.tracks)) {
    out.tracks = p.tracks.slice(0, 60).map((t) => {
      const link = str(t && t.link, 400);
      return {
        id: str(t && t.id, 24) || Math.random().toString(36).slice(2, 10),
        title: str(t && t.title, 120),
        status: TRACK_STATUS.includes(t && t.status) ? t.status : 'Idea',
        date: /^\d{4}-\d{2}-\d{2}$/.test(t && t.date) ? t.date : '',
        link: /^https?:\/\//i.test(link) ? link : '',
        file: own(t && t.file) || '',
        note: str(t && t.note, 300),
      };
    }).filter((t) => t.title);
  }
  return out;
}


// First build: carry what they gave in the intake into the editable layer, so the Blueprint opens already theirs.
async function seedProfile(client) {
  const cur = client.profile || {};
  if (cur.pressPic || cur.logo || (cur.tracks && cur.tracks.length)) return; // artist already edited: never overwrite
  const a = client.answers || {};
  const up = a._up || {};
  const first = (k) => (up[k] && up[k][0] && up[k][0].url) || null;
  const nameOf = (f) => String((f && f.name) || '').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_]+/g, ' ').trim().slice(0, 120);
  const p = {};
  const press = first('pressPic') || first('photos');
  if (press) p.pressPic = press;
  if (first('logo')) p.logo = first('logo');
  const tracks = [];
  if (a.relTitle) tracks.push({ title: String(a.relTitle), status: 'In progress', date: a.relDate || '', file: first('relFile') || '' });
  (up.vault || []).forEach((f) => { const t = nameOf(f); if (t && f.url) tracks.push({ title: t, status: 'Finished', date: '', file: f.url }); });
  if (tracks.length) p.tracks = tracks;
  if (!Object.keys(p).length) return;
  await store.setProfile(client.id, cleanProfile(p, client.token));
}

// ---------- generation ----------
const running = new Set();
async function runGeneration(clientId, { release = null } = {}) {
  if (running.has(clientId)) return;
  running.add(clientId);
  const t0 = Date.now();
  const client = await store.byId(clientId);
  const prev = await store.latest(clientId);
  try {
    await store.setStatus(clientId, 'generating', { stage: 'read', done: [] });
    const content = await generate(client.answers || {}, {
      getFile: async (url) => { const id = path.basename(String(url)).replace(/\..*$/, ''); const f = await store.file(clientId, id); return f && { data: f.data, mime: f.mime }; },
      onProgress: (p) => store.setProgress(clientId, p).catch(() => {}),
      release,
      previous: release && prev ? prev.content : null,
    });
    const n = prev ? prev.n + 1 : 1;
    // Every plan is named after its track, so the artist's menu reads like a discography.
    const label = (release && release.title) || (content.release && content.release.title) || 'Blueprint';
    await store.addVersion(clientId, n, label, release ? 'release' : 'initial', release, content);
    if (!release && n === 1) await seedProfile(client).catch((e) => logger.warn('Profile seed skipped', { clientId, error: e.message }));
    await store.setStatus(clientId, 'ready', { done: ['read', 'core', 'world', 'concepts', 'plan', 'captions'] });
    logger.info('Custom blueprint ready', { clientId, version: n, ms: Date.now() - t0 });
    notifyAdmin(client, n, release).catch((e) => logger.warn('Custom admin notify failed', { error: e.message }));
  } catch (err) {
    logger.error('Custom generation failed', { clientId, error: err.message });
    if (release && prev) { await store.addCredits(clientId, 1); await store.setStatus(clientId, 'ready', {}, 'Release update failed: ' + err.message); }
    else await store.setStatus(clientId, 'error', {}, err.message);
  } finally {
    running.delete(clientId);
  }
}
async function resumeInterrupted() {
  try {
    for (const c of await store.generating()) {
      if (await store.latest(c.id)) await store.setStatus(c.id, 'ready', {}, 'Interrupted by a restart');
      else runGeneration(c.id);
    }
  } catch (e) { logger.warn('Custom resume skipped', { error: e.message }); }
}

// ---------- email ----------
async function sendMail(msg, label) {
  if (!config.sendgridApiKey) return logger.warn('SendGrid not configured', { label });
  sgMail.setApiKey(config.sendgridApiKey);
  await withRetry(() => sgMail.send({ from: config.fromEmail, ...msg }), { attempts: 3, delayMs: 1000, label });
}
function mailHtml(title, lines, cta, url) {
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;background:#0A0A08;color:#F0EDE6;padding:40px 32px;">
    <p style="font-size:11px;letter-spacing:0.2em;color:#C8A96E;text-transform:uppercase;margin-bottom:32px;">VIBRAL STUDIO</p>
    <h1 style="font-size:28px;font-weight:800;color:#F0EDE6;margin-bottom:12px;line-height:1.1;">${title}</h1>
    ${lines.map((l) => `<p style="color:#A8A49B;font-size:14px;line-height:1.7;margin:0 0 14px;">${l}</p>`).join('')}
    <a href="${url}" style="display:inline-block;margin-top:14px;padding:16px 32px;background:#C8A96E;color:#0A0A08;text-decoration:none;font-weight:700;font-size:13px;letter-spacing:0.1em;text-transform:uppercase;">${cta}</a>
    <p style="color:#888880;font-size:12px;margin-top:24px;">Or copy this link: ${url}</p>
    <p style="color:#555;font-size:11px;margin-top:32px;border-top:1px solid #2A2A28;padding-top:20px;">Questions? Reply to this email · contact@vibralstudio.com</p></div>`;
}
async function sendIntakeEmail(email, token) {
  const url = `${BASE_URL}/c/${token}`;
  await sendMail({
    to: email,
    subject: "Let's build your Custom Growth Blueprint",
    text: `Thanks for getting your Custom Growth Blueprint.\n\nStart here (about 9 minutes, it saves as you go):\n${url}\n\nThe moment you finish, your Blueprint opens on the same link. Bookmark it, it's yours to keep.\n\nVibral Studio`,
    html: mailHtml("Let's build<br>your world.", ['About 9 minutes. It saves as you go, so you can stop and come back.', 'The moment you finish, your Blueprint opens on this same link. Bookmark it, it\'s yours to keep.'], 'Start my Blueprint →', url),
  }, 'Custom intake email');
}
async function sendReleaseEmail(email, token) {
  const url = `${BASE_URL}/c/${token}`;
  await sendMail({
    to: email,
    subject: 'Your next release plan is unlocked',
    text: `Your next release plan is unlocked.\n\nOpen your Blueprint, tap "Next release" and tell us about the new track:\n${url}\n\nVibral Studio`,
    html: mailHtml('Your next release<br>is unlocked.', ['Open your Blueprint, tap <b style="color:#F0EDE6">Next release</b> and tell us about the new track. Your plan rebuilds around it in a few minutes.'], 'Open my Blueprint →', url),
  }, 'Custom release email');
}
async function notifyAdmin(client, n, release) {
  await sendMail({
    to: ADMIN_EMAIL,
    subject: `${release ? 'New release plan' : 'New Custom Blueprint'} · ${(client.answers && client.answers.name) || client.name || client.email}`,
    text: `v${n} is live: ${BASE_URL}/c/${client.token}\nAdmin: ${BASE_URL}/admin/custom/${client.id}`,
  }, 'Custom admin notify');
}

// ---------- Whop hooks (called from server.js /webhook) ----------
async function handleCustomPurchase(email, name) {
  if (await store.recentWhop(email)) return null; // duplicate event for the same purchase
  const existing = await store.byEmail(email);
  if (existing && !(await store.latest(existing.id))) {
    await sendIntakeEmail(email, existing.token); // bought again before finishing: resend the same link
    return existing;
  }
  const c = await store.createClient({ email, name: name || '', source: 'whop' });
  await sendIntakeEmail(email, c.token);
  logger.info('Custom client created from Whop', { email, id: c.id });
  return c;
}
async function handleReleasePurchase(email) {
  const c = await store.byEmail(email);
  if (!c) { logger.warn('Release credit: no Custom client for email', { email }); return null; }
  if (!(await store.creditOnce(c.id))) return c; // duplicate event for the same purchase
  await sendReleaseEmail(email, c.token);
  logger.info('Release credit added', { email, id: c.id });
  return c;
}

// ---------- router ----------
// ---------- Storage guard: never let a full disk take the site down ----------
// Checks every 30 min. At 80% it emails a warning, at 90% an urgent one (once a day per level).
// Uploads are refused before they could fill a disk, so the database and the Blueprints keep working.
const STORAGE = { last: null, sent: {} };
function pct(used, total) { return total ? Math.round((used / total) * 100) : 0; }
async function checkStorage() {
  try {
    const s = await store.storage();
    s.dbPct = pct(s.dbBytes, s.dbLimit);
    s.volPct = s.volTotal ? pct(s.volTotal - s.volFree, s.volTotal) : null;
    STORAGE.last = { ...s, at: new Date().toISOString() };
    const worst = Math.max(s.dbPct, s.volPct || 0);
    const level = worst >= 90 ? 90 : worst >= 80 ? 80 : 0;
    if (level && (!STORAGE.sent[level] || Date.now() - STORAGE.sent[level] > 24 * 3600e3)) {
      STORAGE.sent[level] = Date.now();
      const gb = (b) => (b / 1e9).toFixed(2) + ' GB';
      const lines = [`Database: ${s.dbPct}% (${gb(s.dbBytes)} of ${gb(s.dbLimit)})`];
      if (s.volTotal) lines.push(`Files volume: ${s.volPct}% (${gb(s.volTotal - s.volFree)} of ${gb(s.volTotal)})`);
      logger.warn('Storage high', { dbPct: s.dbPct, volPct: s.volPct });
      await sendMail({ to: ADMIN_EMAIL, subject: `${level >= 90 ? 'URGENT: ' : ''}Vibral storage at ${worst}%`,
        text: `${lines.join('\n')}\n\nGrow the volume on Railway before it fills up (Railway > project > click the volume > Settings > size).\nUploads stop on their own when a disk is almost full, so the Blueprints stay online.` }, 'Storage alert');
    }
    return STORAGE.last;
  } catch (e) { logger.warn('Storage check failed', { error: e.message }); return STORAGE.last; }
}
// Room for an upload of `size` bytes? Keeps 300 MB free on the volume and 10% free in the database.
async function roomFor(size) {
  const s = (STORAGE.last && Date.now() - new Date(STORAGE.last.at) < 60e3) ? STORAGE.last : await checkStorage();
  if (!s) return true;
  if (s.volTotal) return s.volFree - size > 300e6;
  return s.dbBytes + size < s.dbLimit * 0.9;
}

function customRouter({ adminAuth }) {
  const r = express.Router();
  const shrink = makeCompressor(store);
  // Housekeeping for uploads: drop unfinished ones, move big files onto the volume if one is attached.
  const tidy = async () => {
    try { const n = await store.cleanupUploads(); if (n) logger.info('Removed unfinished uploads', { n }); } catch (e) { logger.warn('Upload cleanup failed', { error: e.message }); }
    try { const n = await store.moveFilesToDisk(); if (n) logger.info('Moved files to volume', { n }); } catch (e) { logger.warn('Move to volume failed', { error: e.message }); }
    try { const n = await shrink.backlog(); if (n) logger.info('Compressing saved tracks', { n }); } catch (e) { logger.warn('Compression backlog failed', { error: e.message }); }
  };
  setTimeout(() => tidy().then(checkStorage), 15000).unref();
  setInterval(checkStorage, 30 * 60 * 1000).unref();
  setInterval(tidy, 60 * 60 * 1000).unref();

  // Client link: intake until built, then the Blueprint.
  r.get('/c/:token', async (req, res, next) => {
    try {
      const c = await store.byToken(req.params.token);
      if (!c) return notFound(res);
      res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
      if (c.status !== 'generating' && (await store.latest(c.id))) {
        const html = await renderBlueprint(c, parseInt(req.query.v, 10) || 0);
        if (html) return res.send(html);
      }
      res.send(INTAKE.replace('__VB__', safeJSON({ token: c.token, status: c.status, answers: c.answers || {}, cur: c.cur })));
    } catch (e) { next(e); }
  });

  const client = async (req, res, next) => {
    try { req.client = await store.byToken(req.params.token); } catch (e) { return next(e); }
    if (!req.client) return res.status(404).json({ error: 'not_found' });
    next();
  };
  r.put('/api/c/:token/state', express.json({ limit: '2mb' }), client, async (req, res) => {
    const c = req.client;
    if (c.status === 'generating' || c.status === 'ready') return res.json({ ok: true, locked: true });
    await store.saveState(c.id, req.body.answers, req.body.cur);
    res.json({ ok: true });
  });
  r.post('/api/c/:token/upload', express.raw({ type: () => true, limit: MAX_UPLOAD }), client, async (req, res) => {
    // Some browsers send WAV/AIFF/FLAC with no type or a non-standard one: go by the file name.
    const mime = fileMime(req.headers['content-type'], req.query.name);
    if (!mime || !Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'bad_file' });
    if (!(await roomFor(req.body.length))) { checkStorage(); return res.status(507).json({ error: 'storage_full' }); }
    const name = String(req.query.name || 'file').slice(0, 200);
    const id = await store.addFile(req.client.id, String(req.query.field || '').slice(0, 40), name, mime, req.body);
    if (process.env.FILES_DIR) shrink.add(id, mime);
    const ext = EXT[mime] || path.extname(name).toLowerCase().replace(/[^.\w]/g, '');
    res.json({ url: `/u/${req.client.token}/${id}${ext}`, name });
  });
  // Chunked upload for big audio files: start → parts → done.
  r.post('/api/c/:token/upload/start', express.json(), client, async (req, res) => {
    const b = req.body || {};
    const mime = fileMime(b.type, b.name), size = Number(b.size) || 0;
    if (!mime || size <= 0) return res.status(400).json({ error: 'bad_file' });
    if (size > MAX_BIG) return res.status(413).json({ error: 'too_big' });
    if (!(await roomFor(size))) { checkStorage(); return res.status(507).json({ error: 'storage_full' }); }
    let id;
    try { id = await store.startFile(req.client.id, String(b.field || '').slice(0, 40), String(b.name || 'file').slice(0, 200), mime, size); } catch (e) { logger.error('Upload start failed', { error: e.message }); return res.status(500).json({ error: 'store_failed' }); }
    res.json({ id, part: PART });
  });
  r.put('/api/c/:token/upload/:id/:i', express.raw({ type: () => true, limit: PART + 1024 }), client, async (req, res) => {
    const f = await store.fileMeta(req.client.id, req.params.id);
    const i = parseInt(req.params.i, 10);
    if (!f || f.parts !== -1 || !(i >= 0) || i * PART >= f.size || !Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'bad_part' });
    try { await store.addPart(f, i, i * PART, req.body); } catch (e) { logger.error('Upload part failed', { file: f.id, i, error: e.message }); return res.status(500).json({ error: 'store_failed' }); }
    res.json({ ok: true });
  });
  r.post('/api/c/:token/upload/:id/done', client, async (req, res) => {
    const f = await store.fileMeta(req.client.id, req.params.id);
    if (!f) return res.status(404).json({ error: 'not_found' });
    const st = await store.finishFile(f);
    const want = Math.ceil(f.size / PART);
    if ((!f.on_disk && st.n !== want) || Number(st.bytes) !== f.size) return res.status(400).json({ error: 'incomplete', got: Number(st.bytes), want: f.size });
    await store.setParts(f.id, want);
    if (f.on_disk) shrink.add(f.id, f.mime);
    const ext = EXT[f.mime] || path.extname(f.name).toLowerCase().replace(/[^.\w]/g, '');
    res.json({ url: `/u/${req.client.token}/${f.id}${ext}`, name: f.name });
  });
  // Files are served with Range support so audio plays and seeks on iPhone without downloading the whole WAV.
  r.get('/u/:token/:file', async (req, res) => {
    const c = await store.byToken(req.params.token);
    const id = req.params.file.replace(/\..*$/, '');
    const m = c && (await store.fileMeta(c.id, id));
    if (!m || m.parts < 0) return res.sendStatus(404);
    res.set('Content-Type', m.mime).set('Cache-Control', 'private, max-age=86400').set('Accept-Ranges', 'bytes');
    const size = m.size;
    let start = 0, end = size - 1, partial = false;
    const rg = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (rg && (rg[1] || rg[2])) {
      if (rg[1]) { start = +rg[1]; end = rg[2] ? Math.min(+rg[2], size - 1) : size - 1; }
      else { start = Math.max(0, size - +rg[2]); }
      if (start > end || start >= size) return res.status(416).set('Content-Range', `bytes */${size}`).end();
      partial = true;
    }
    if (partial) res.status(206).set('Content-Range', `bytes ${start}-${end}/${size}`);
    res.set('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') return res.end();
    if (m.on_disk) {
      const st = fs.createReadStream(store.diskPath(m.id), { start, end });
      st.on('error', () => res.destroy());
      return st.pipe(res);
    }
    if (m.parts === 0) {
      const f = await store.file(c.id, id);
      return res.end(f.data.subarray(start, end + 1));
    }
    for (let i = Math.floor(start / PART); i <= Math.floor(end / PART); i++) {
      const p = await store.part(id, i);
      if (!p) return res.destroy();
      const off = i * PART;
      const chunk = p.data.subarray(Math.max(0, start - off), Math.min(p.data.length, end - off + 1));
      if (!res.write(chunk)) await new Promise(r2 => res.once('drain', r2));
      if (res.destroyed) return;
    }
    res.end();
  });
  r.post('/api/c/:token/submit', express.json({ limit: '2mb' }), client, async (req, res) => {
    const c = req.client;
    if (c.status === 'generating') return res.json({ ok: true });
    if (await store.latest(c.id)) return res.status(409).json({ error: 'already_built' });
    if (req.body && req.body.answers) await store.saveState(c.id, req.body.answers, req.body.cur);
    await store.submitted(c.id);
    await store.setStatus(c.id, 'generating', { stage: 'read', done: [] });
    runGeneration(c.id);
    res.json({ ok: true });
  });
  r.put('/api/c/:token/profile', express.json({ limit: '200kb' }), client, async (req, res) => {
    const c = req.client;
    if (!v4On(c.token)) return res.status(404).json({ error: 'not_found' });
    if (!(await store.latest(c.id))) return res.status(409).json({ error: 'no_blueprint' });
    const profile = cleanProfile(req.body || {}, c.token);
    await store.setProfile(c.id, profile);
    res.json({ ok: true, profile });
  });
  r.post('/api/c/:token/reset', express.json(), client, async (req, res) => {
    const c = req.client;
    if (!v4On(c.token)) return res.status(404).json({ error: 'not_found' });
    if (c.status === 'generating') return res.status(409).json({ error: 'busy' });
    if (!req.body || req.body.confirm !== 'RESET') return res.status(400).json({ error: 'confirm' });
    await store.reset(c.id);
    logger.info('Custom Blueprint reset by artist', { id: c.id });
    res.json({ ok: true });
  });
  r.get('/api/c/:token/status', client, (req, res) => res.json({ status: req.client.status, ...(req.client.progress || {}) }));
  r.post('/api/c/:token/release', express.json(), client, async (req, res) => {
    const c = req.client;
    const { title, date, notes, track } = req.body || {};
    if (!title || !date) return res.status(400).json({ error: 'missing' });
    if (c.status === 'generating') return res.status(409).json({ error: 'busy' });
    if (!(await store.latest(c.id))) return res.status(409).json({ error: 'no_blueprint' });
    if (c.credits < 1) return res.status(402).json({ error: 'no_credit', checkout: RELEASE_CHECKOUT_URL });
    await store.addCredits(c.id, -1);
    await store.setStatus(c.id, 'generating', { stage: 'read', done: [] });
    runGeneration(c.id, { release: { title: String(title).slice(0, 120), date: String(date).slice(0, 10), notes: String(notes || '').slice(0, 3000), track: track || null } });
    res.json({ ok: true });
  });

  // Whop "Redirect after checkout" → /start (buyer confirms checkout email, lands on intake).
  r.get('/start', (req, res) => {
    res.send(page('Start · Vibral', `<main class="center"><div class="mark">VIBRAL<span>.</span></div><h1>Welcome in.</h1><p class="muted">Enter the email you used at checkout to open your Blueprint. We also sent the link to your inbox.</p>
    <form id="f" class="row"><input type="email" name="email" required placeholder="you@email.com"><button>Open →</button></form><p id="m" class="muted"></p>
    <script>var f=document.getElementById("f"),m=document.getElementById("m"),tries=0;function go(){fetch("/api/start",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:f.email.value})}).then(function(r){return r.json()}).then(function(d){if(d.url){location.href=d.url;return}if(++tries<12){m.textContent="Confirming your payment…";setTimeout(go,2500)}else{m.textContent="We couldn't find that checkout yet. Check your inbox for your link, or write to contact@vibralstudio.com."}})}f.onsubmit=function(e){e.preventDefault();tries=0;go()}</script></main>`));
  });
  r.post('/api/start', express.json(), async (req, res) => {
    const email = String((req.body && req.body.email) || '').trim();
    const c = email && (await store.byEmail(email));
    res.json(c && c.source === 'whop' ? { url: '/c/' + c.token } : {});
  });

  // ---------- admin ----------
  const STATUS = { new: ['Link sent', 'dim'], intake: ['Filling intake', 'blue'], generating: ['Building…', 'gold'], ready: ['Ready', 'green'], error: ['Failed', 'red'] };
  const badge = (s) => `<span class="badge ${STATUS[s] ? STATUS[s][1] : ''}">${STATUS[s] ? STATUS[s][0] : esc(s)}</span>`;
  const copyJs = `<script>document.addEventListener("click",function(e){var b=e.target.closest("[data-copy]");if(!b)return;var t=b.textContent;function ok(){b.textContent="Copied ✓";setTimeout(function(){b.textContent=t},1200)}try{navigator.clipboard.writeText(b.dataset.copy).then(ok,function(){prompt("Copy:",b.dataset.copy)})}catch(_){prompt("Copy:",b.dataset.copy)}})</script>`;

  r.get('/admin/custom', adminAuth, async (req, res) => {
    const rows = await store.all();
    const st = STORAGE.last || await checkStorage();
    const bar = (label, p, used, total) => `<div style="flex:1;min-width:220px"><div class="small muted" style="margin-bottom:6px">${label} · <b style="color:${p >= 90 ? 'var(--red)' : p >= 80 ? 'var(--gold)' : 'var(--ink)'}">${p}%</b> <span class="muted">(${(used / 1e9).toFixed(2)} of ${(total / 1e9).toFixed(1)} GB)</span></div><div style="height:6px;border-radius:9px;background:var(--line)"><div style="height:6px;border-radius:9px;width:${Math.min(100, p)}%;background:${p >= 90 ? 'var(--red)' : 'var(--gold)'}"></div></div></div>`;
    const storageCard = st ? `<section class="card"><h2>Storage</h2><div class="row" style="gap:28px">${bar('Database', st.dbPct, st.dbBytes, st.dbLimit)}${st.volTotal ? bar('Files volume', st.volPct, st.volTotal - st.volFree, st.volTotal) : '<div class="small muted">No files volume attached: uploads go to the database.</div>'}</div><p class="small muted" style="margin-top:12px">You get an email at 80% and 90%. Uploads pause on their own before a disk is full, so Blueprints stay online.</p></section>` : '';
    res.send(page('Custom · Admin', `<main>
    ${storageCard}
    <section class="card"><h2>New client</h2><form method="post" action="/admin/custom/new" class="row"><input name="name" placeholder="Artist name" required><input name="email" type="email" placeholder="Email (optional)"><label class="small muted" style="display:flex;gap:6px;align-items:center;white-space:nowrap"><input type="checkbox" name="send" value="1" style="flex:none"> Email them the link</label><button>Create link →</button></form><p class="muted small">Whop purchases create clients automatically. Use this for deals you close by hand.</p></section>
    <section class="card"><h2>Custom Blueprints <span class="muted">${rows.length}</span></h2>${rows.length ? `<table><thead><tr><th>Artist</th><th>Status</th><th>Versions</th><th>Release credits</th><th>Created</th><th></th></tr></thead><tbody>${rows.map((c) => `<tr><td><a href="/admin/custom/${c.id}"><b>${esc(c.artist || c.name || '—')}</b></a><div class="muted small">${esc(c.email || '')}${c.source === 'whop' ? ' · Whop' : ''}</div></td><td>${badge(c.status)}</td><td>${c.nv}</td><td>${c.credits}</td><td class="small muted">${fmtDate(c.created_at)}</td><td class="actions"><button class="ghost sm" data-copy="${BASE_URL}/c/${c.token}">Copy link</button>${c.nv ? `<a class="ghost sm" href="/c/${c.token}" target="_blank">Open</a>` : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No Custom clients yet.</p>'}</section></main>${copyJs}`, { tabs: true }));
  });
  r.post('/admin/custom/new', adminAuth, express.urlencoded({ extended: false }), async (req, res) => {
    const email = String(req.body.email || '').trim().slice(0, 200);
    const c = await store.createClient({ name: String(req.body.name || '').slice(0, 120), email, source: 'admin' });
    if (req.body.send && email) await sendIntakeEmail(email, c.token).catch((e) => logger.error('Intake email failed', { error: e.message }));
    res.redirect('/admin/custom/' + c.id);
  });
  r.get('/admin/custom/:id', adminAuth, async (req, res) => {
    const c = await store.byId(parseInt(req.params.id, 10) || 0);
    if (!c) return res.redirect('/admin/custom');
    const a = c.answers || {};
    const vs = await store.versions(c.id);
    const latest = vs.length ? await store.latest(c.id) : null;
    const link = `${BASE_URL}/c/${c.token}`;
    const up = a._up || {};
    const files = Object.keys(up).flatMap((k) => (up[k] || []).map((u) => `<a href="${esc(u.url)}" target="_blank" class="file">${/\.(jpe?g|png|webp|gif)$/i.test(u.url) ? `<img src="${esc(u.url)}" alt="">` : '<span style="font-size:28px">♪</span>'}<span>${esc(k)} · ${esc(u.name)}</span></a>`)).join('');
    res.send(page(`${a.name || c.name || 'Client'} · Admin`, `<main>
    <p><a href="/admin/custom">← All Custom Blueprints</a></p>
    <section class="card"><div class="head"><div><h1>${esc(a.name || c.name || 'Client')}</h1><div class="muted">${esc(c.email || '')} ${badge(c.status)}</div></div><div class="actions"><button class="primary" data-copy="${link}">Copy client link</button>${vs.length ? `<a class="ghost" href="/c/${c.token}" target="_blank">Open Blueprint ↗</a>` : ''}</div></div>
    <a class="link" href="${esc(link)}" target="_blank" rel="noopener">${esc(link)} ↗</a>
    ${c.error ? `<p class="err">Last error: ${esc(c.error)}</p>` : ''}
    ${c.reset_backup && c.reset_backup.at ? `<p class="muted small">The artist reset their Blueprint on ${fmtDate(c.reset_backup.at)}. A backup of the old one (answers, look, ${(c.reset_backup.versions || []).length} version${(c.reset_backup.versions || []).length === 1 ? '' : 's'}) is kept in the database.</p>` : ''}
    <div class="row wrap">
      <form method="post" action="/admin/custom/${c.id}/credit"><input type="hidden" name="d" value="1"><button class="ghost">+1 release credit</button></form>
      <form method="post" action="/admin/custom/${c.id}/credit"><input type="hidden" name="d" value="-1"><button class="ghost">−1</button></form>
      <span class="muted">Credits: <b>${c.credits}</b></span>
      ${c.email ? `<form method="post" action="/admin/custom/${c.id}/resend"><button class="ghost">Resend link by email</button></form>` : ''}
      ${a.name && c.status !== 'generating' ? `<form method="post" action="/admin/custom/${c.id}/rebuild" class="row wrap">
        <select name="planLen" title="Plan length">${['30 days', '45 days', '60 days', '90 days'].map((o) => `<option${(a.planLen || '90 days') === o ? ' selected' : ''}>${o}</option>`).join('')}</select>
        <select name="hookSource" title="Hooks come from"><option value="">Hooks: not set</option>${['My life — the songs are personal', 'The feeling — the track speaks for itself', 'Both'].map((o) => `<option${a.hookSource === o ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>
        <input name="trackFeel" placeholder="Feeling in the first 10 seconds (optional)" value="${esc(a.trackFeel || '')}" style="min-width:260px">
        <button class="ghost">↻ Rebuild from answers</button></form>` : ''}
    </div>
    <details class="danger-zone"><summary class="muted small">Delete this client</summary><form method="post" action="/admin/custom/${c.id}/delete" class="row"><input name="confirm" placeholder="Type DELETE to confirm"><button class="ghost danger">Delete for good</button></form></details>
    </section>
    ${vs.length ? `<section class="card"><h2>Versions</h2><ul class="versions">${vs.map((v) => `<li><a href="/c/${c.token}?v=${v.n}" target="_blank">v${v.n} · ${esc(v.label || '')}</a> <span class="muted small">${esc(v.kind)} · ${fmtDate(v.created_at)}</span></li>`).join('')}</ul></section>` : ''}
    ${latest ? `<section class="card"><h2>Edit the latest version (v${latest.n})</h2><p class="muted small">Change any text, then save. The artist sees it on refresh. Wrap a word in *asterisks* to make it a gold keyword.</p><form method="post" action="/admin/custom/${c.id}/edit"><textarea name="content" spellcheck="false">${esc(JSON.stringify(latest.content, null, 2))}</textarea><button class="primary">Save changes</button></form></section>` : ''}
    ${(() => { const pf = cleanProfile(c.profile || {}, c.token); const tr = pf.tracks || []; if (!pf.pressPic && !pf.logo && !pf.palette && !pf.world && !tr.length) return ''; return `<section class="card"><h2>Artist's edits</h2><div class="files">${pf.pressPic ? `<a href="${esc(pf.pressPic)}" target="_blank" class="file"><img src="${esc(pf.pressPic)}" alt=""><span>press pic</span></a>` : ''}${pf.logo ? `<a href="${esc(pf.logo)}" target="_blank" class="file"><img src="${esc(pf.logo)}" alt=""><span>logo</span></a>` : ''}${(pf.world || []).map((u, i) => u ? `<a href="${esc(u)}" target="_blank" class="file"><img src="${esc(u)}" alt=""><span>world ${i + 1}</span></a>` : '').join('')}</div>${pf.palette ? `<p class="small">Colors: ${pf.palette.map((h) => `<span style="display:inline-block;width:14px;height:14px;border-radius:4px;background:${h};vertical-align:middle;margin:0 4px 0 8px"></span>${h}`).join('')}</p>` : ''}${tr.length ? `<table><thead><tr><th>Track</th><th>Status</th><th>Date</th><th></th></tr></thead><tbody>${tr.map((t) => `<tr><td><b>${esc(t.title)}</b>${t.note ? `<div class="muted small">${esc(t.note)}</div>` : ''}</td><td>${esc(t.status)}</td><td class="small muted">${esc(t.date || '—')}</td><td class="actions">${t.link ? `<a class="ghost sm" href="${esc(t.link)}" target="_blank" rel="noopener">Link ↗</a>` : ''}${t.file ? `<a class="ghost sm" href="${esc(t.file)}" target="_blank">File ↗</a>` : ''}</td></tr>`).join('')}</tbody></table>` : ''}</section>`; })()}
    ${files ? `<section class="card"><h2>Uploads</h2><div class="files">${files}</div></section>` : ''}
    <section class="card"><h2>Intake answers</h2>${Object.keys(a).length ? `<pre class="answers">${esc(transcript(a))}</pre>` : '<p class="muted">Nothing yet.</p>'}</section>
    </main>${copyJs}`, { tabs: true }));
  });
  const form = express.urlencoded({ extended: false, limit: '4mb' });
  r.post('/admin/custom/:id/credit', adminAuth, form, async (req, res) => { await store.addCredits(parseInt(req.params.id, 10), req.body.d === '-1' ? -1 : 1); res.redirect('/admin/custom/' + req.params.id); });
  r.post('/admin/custom/:id/rebuild', adminAuth, form, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    // Plan length / hook source can be set here for clients who filled the intake before these questions existed.
    const c = await store.byId(id);
    if (c && req.body && (req.body.planLen || req.body.hookSource !== undefined)) {
      const a = { ...(c.answers || {}) };
      if (['30 days', '45 days', '60 days', '90 days'].includes(req.body.planLen)) a.planLen = req.body.planLen;
      if (req.body.hookSource !== undefined) { if (req.body.hookSource) a.hookSource = String(req.body.hookSource).slice(0, 80); else delete a.hookSource; }
      if (req.body.trackFeel !== undefined) { const f = String(req.body.trackFeel).trim().slice(0, 500); if (f) a.trackFeel = f; else delete a.trackFeel; }
      await store.saveState(id, a, c.cur);
    }
    await store.setStatus(id, 'generating', { stage: 'read', done: [] }); runGeneration(id); res.redirect('/admin/custom/' + id); });
  r.post('/admin/custom/:id/resend', adminAuth, async (req, res) => {
    const c = await store.byId(parseInt(req.params.id, 10));
    if (c && c.email) await sendIntakeEmail(c.email, c.token).catch((e) => logger.error('Resend failed', { error: e.message }));
    res.redirect('/admin/custom/' + req.params.id);
  });
  r.post('/admin/custom/:id/delete', adminAuth, form, async (req, res) => {
    if (req.body.confirm === 'DELETE') await store.remove(parseInt(req.params.id, 10));
    res.redirect(req.body.confirm === 'DELETE' ? '/admin/custom' : '/admin/custom/' + req.params.id);
  });
  r.post('/admin/custom/:id/edit', adminAuth, form, async (req, res) => {
    const c = await store.byId(parseInt(req.params.id, 10));
    const v = c && (await store.latest(c.id));
    let parsed = null;
    try { parsed = JSON.parse(req.body.content); } catch {}
    if (!v || !parsed || typeof parsed !== 'object') return res.status(400).send(page('Error', `<main class="center"><h1>That JSON has an error.</h1><p class="muted">Nothing was saved. Go back and check commas and quotes.</p><a class="ghost" href="/admin/custom/${esc(req.params.id)}">← Back</a></main>`));
    await store.editVersion(v.id, parsed);
    res.redirect('/admin/custom/' + c.id);
  });

  r.use('/img', express.static(path.join(__dirname, '..', '..', 'public', 'img'), { maxAge: '7d' }));
  return r;
}

module.exports = { customRouter, handleCustomPurchase, handleReleasePurchase, resumeInterrupted };
