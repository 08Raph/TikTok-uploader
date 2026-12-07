// TikTok scheduler backend: password login, TikTok OAuth, video storage (R2), per-video schedule (KV), cron poster.
const AUTH = 'https://www.tiktok.com/v2/auth/authorize/', TOKEN = 'https://open.tiktokapis.com/v2/oauth/token/';
const INIT = 'https://open.tiktokapis.com/v2/post/publish/video/init/', STAT = 'https://open.tiktokapis.com/v2/post/publish/status/fetch/';
const MB = 1048576, enc = new TextEncoder();
const J = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', ...h } });
const load = async env => (await env.DATA.get('db', 'json')) || { posts: [], settings: { tpl: 'Part {n} #series #fyp', startPart: 1, privacy: 'SELF_ONLY' } };
const save = (env, db) => env.DATA.put('db', JSON.stringify(db));
async function upd(env, id, patch) { const db = await load(env), p = db.posts.find(x => x.id === id); if (p) { Object.assign(p, patch); await save(env, db); } }
const cookie = (r, n) => ((r.headers.get('cookie') || '').split(/;\s*/).map(c => c.split('=')).find(c => c[0] === n) || [])[1];
async function sig(env) {
  const k = await crypto.subtle.importKey('raw', enc.encode(env.APP_PASSWORD), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode('session-v1')))].map(b => b.toString(16).padStart(2, '0')).join('');
}
const saveTok = (env, r, old = {}) => env.DATA.put('tok', JSON.stringify({ access: r.access_token, refresh: r.refresh_token || old.refresh, exp: Date.now() + (r.expires_in || 86400) * 1000 }));
const form = o => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o) });
async function token(env) {
  const t = await env.DATA.get('tok', 'json'); if (!t) throw new Error('TikTok not connected');
  if (t.exp - 300000 > Date.now()) return t.access;
  const r = await (await fetch(TOKEN, form({ client_key: env.TIKTOK_CLIENT_KEY, client_secret: env.TIKTOK_CLIENT_SECRET, grant_type: 'refresh_token', refresh_token: t.refresh }))).json();
  if (!r.access_token) throw new Error('Token refresh failed - reconnect TikTok');
  await saveTok(env, r, t); return r.access_token;
}
async function send(env, db, p, idx) {
  const H = { authorization: 'Bearer ' + await token(env), 'content-type': 'application/json; charset=UTF-8' };
  const o = await env.VIDEOS.head(p.id); if (!o) throw new Error('Video file missing - re-upload it');
  const size = o.size, total = Math.max(1, Math.floor(size / (10 * MB))), cs = total === 1 ? size : 10 * MB;
  const title = (p.caption || db.settings.tpl).replaceAll('{n}', Number(db.settings.startPart) + idx).replaceAll('{title}', p.name.replace(/\.[^.]+$/, '')).slice(0, 2200);
  const d = await (await fetch(INIT, { method: 'POST', headers: H, body: JSON.stringify({ post_info: { title, privacy_level: db.settings.privacy },
    source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: cs, total_chunk_count: total } }) })).json();
  if (d.error?.code !== 'ok') throw new Error('TikTok: ' + (d.error?.message || JSON.stringify(d.error)));
  for (let i = 0; i < total; i++) {
    const s = i * cs, e = i === total - 1 ? size - 1 : s + cs - 1, part = await env.VIDEOS.get(p.id, { range: { offset: s, length: e - s + 1 } });
    const r = await fetch(d.data.upload_url, { method: 'PUT', headers: { 'content-type': 'video/mp4', 'content-range': `bytes ${s}-${e}/${size}` }, body: await part.arrayBuffer() });
    if (![200, 201, 206].includes(r.status)) throw new Error('Upload chunk failed: ' + r.status);
  }
  return { status: 'processing', pid: d.data.publish_id, error: '' };
}
async function check(env, p) {
  const d = await (await fetch(STAT, { method: 'POST', headers: { authorization: 'Bearer ' + await token(env), 'content-type': 'application/json' }, body: JSON.stringify({ publish_id: p.pid }) })).json();
  const s = d.data?.status;
  if (s === 'PUBLISH_COMPLETE') { await env.VIDEOS.delete(p.id); return { status: 'posted', postedAt: new Date().toISOString() }; }
  if (s === 'FAILED') return { status: 'failed', error: d.data.fail_reason || 'TikTok rejected the video' };
  return null;
}
async function run(env) {
  const db = await load(env), now = Date.now(); let n = 0;
  for (const [i, p] of db.posts.entries()) {
    if (n >= 3) break;
    try {
      if (p.status === 'processing') { const u = await check(env, p); if (u) await upd(env, p.id, u); }
      else if (p.status === 'posting' && now - (p.startedAt || 0) > 20 * 60000) await upd(env, p.id, { status: 'scheduled' });
      else if (p.status === 'scheduled' && Date.parse(p.at) <= now && (p.retryAt || 0) <= now) {
        n++; await upd(env, p.id, { status: 'posting', startedAt: now });
        await upd(env, p.id, await send(env, db, p, i));
      }
    } catch (e) {
      const t = (p.tries || 0) + 1;
      await upd(env, p.id, { tries: t, error: String(e.message || e), status: t >= 3 ? 'failed' : 'scheduled', retryAt: now + 5 * 60000 });
    }
  }
}
export default {
  scheduled(_e, env, ctx) { ctx.waitUntil(run(env)); },
  async fetch(req, env) {
    const u = new URL(req.url), p = u.pathname, m = req.method;
    if (p === '/api/login' && m === 'POST') {
      const { password } = await req.json();
      if (password !== env.APP_PASSWORD) return J({ error: 'Wrong password' }, 401);
      return J({ ok: 1 }, 200, { 'set-cookie': `s=${await sig(env)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000` });
    }
    if (!p.startsWith('/api/')) return env.ASSETS.fetch(req);
    if (cookie(req, 's') !== await sig(env)) return J({ error: 'auth' }, 401);
    const redirect = u.origin + '/api/tiktok/callback';
    if (p === '/api/tiktok/login') {
      const st = crypto.randomUUID();
      return new Response(null, { status: 302, headers: { 'set-cookie': `st=${st}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`,
        location: AUTH + '?' + new URLSearchParams({ client_key: env.TIKTOK_CLIENT_KEY, scope: 'user.info.basic,video.publish', response_type: 'code', redirect_uri: redirect, state: st }) } });
    }
    if (p === '/api/tiktok/callback') {
      if (u.searchParams.get('state') !== cookie(req, 'st')) return new Response('Bad state', { status: 400 });
      const r = await (await fetch(TOKEN, form({ client_key: env.TIKTOK_CLIENT_KEY, client_secret: env.TIKTOK_CLIENT_SECRET, code: u.searchParams.get('code') || '', grant_type: 'authorization_code', redirect_uri: redirect }))).json();
      if (!r.access_token) return new Response('TikTok login failed: ' + JSON.stringify(r), { status: 400 });
      await saveTok(env, r); return Response.redirect(u.origin + '/', 302);
    }
    if (p === '/api/state') { const db = await load(env); return J({ connected: !!(await env.DATA.get('tok')), posts: db.posts, settings: db.settings }); }
    if (p === '/api/posts' && m === 'POST') {
      const b = await req.json(), db = await load(env), id = crypto.randomUUID();
      db.posts.push({ id, name: b.name, size: b.size, at: b.at, caption: '', status: 'uploading', tries: 0 }); await save(env, db); return J({ id });
    }
    const x = p.match(/^\/api\/posts\/([\w-]+)(\/video|\/now)?$/);
    if (x) {
      const id = x[1];
      if (x[2] === '/video' && m === 'PUT') { await env.VIDEOS.put(id, req.body); await upd(env, id, { status: 'scheduled' }); return J({ ok: 1 }); }
      if (x[2] === '/now' && m === 'POST') { await upd(env, id, { at: new Date().toISOString(), status: 'scheduled', tries: 0, error: '', retryAt: 0 }); return J({ ok: 1 }); }
      if (!x[2] && m === 'DELETE') { const db = await load(env); db.posts = db.posts.filter(q => q.id !== id); await save(env, db); await env.VIDEOS.delete(id); return J({ ok: 1 }); }
    }
    if (p === '/api/meta' && m === 'PUT') {
      const b = await req.json(), db = await load(env);
      if (b.settings) Object.assign(db.settings, b.settings);
      if (b.order) { const map = new Map(db.posts.map(q => [q.id, q])); db.posts = b.order.map(i => map.get(i)).filter(Boolean).concat(db.posts.filter(q => !b.order.includes(q.id))); }
      for (const [id, v] of Object.entries(b.items || {})) {
        const q = db.posts.find(z => z.id === id);
        if (q && !['posting', 'processing', 'posted'].includes(q.status)) { if (v.at) q.at = v.at; if (typeof v.caption === 'string') q.caption = v.caption; }
      }
      await save(env, db); return J({ ok: 1 });
    }
    return J({ error: 'not found' }, 404);
  },
};
