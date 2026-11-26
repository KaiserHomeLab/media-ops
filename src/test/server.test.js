// SPDX-License-Identifier: MIT
// Copyright (c) 2026 KaiserHomeLab
//
// The real server in a child process: dashboard login, backup/restore, cross-site protection,
// diagnostics. No apps configured, so nothing reaches out to the network.
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { fakeServer } = require('./helpers');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-ops-srv-'));
const PORT = 20000 + Math.floor(Math.random() * 20000);
const base = `http://127.0.0.1:${PORT}`;
let child;
let log = ''; // the server's console output, where setup and reset codes are printed
// The newest code printed after a label ("Setup code", "Reset code"), as an owner reads it in the log.
/** @param {string} label */
const codeFromLog = label => [...log.matchAll(new RegExp(`${label}: ([A-Z0-9]{4}-[A-Z0-9]{4})`, 'g'))].at(-1)?.[1];

before(async () => {
  // Most tests exercise Media Ops without a password, which since setup became mandatory is what
  // an install looks like after the password was removed on purpose. Setup mode has its own test.
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ openByChoice: true }));
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), CONFIG: path.join(dir, 'config.json'), DEMO: '', HOST_OS: 'Unraid' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  child.stdout.on('data', (/** @type {Buffer} */ d) => (log += d));
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
after(() => child.kill('SIGTERM'));

const json = (method, p, body, headers = {}) =>
  fetch(base + p, {
    method,
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
  });

test('detects the NAS it runs on (Unraid sets HOST_OS) so Settings can offer it', async () => {
  const s = await (await fetch(`${base}/api/settings`)).json();
  assert.equal(s.hostOs, 'unraid');
  assert.ok(s.kinds.some(k => k.kind === 'truenas'));
});

test('testing an app at localhost explains that localhost is the container itself', async () => {
  const r = await (
    await json('POST', '/api/settings/test', { kind: 'sonarr', name: 'Sonarr', url: 'http://localhost:1', apiKey: 'x' })
  ).json();
  assert.equal(r.ok, false);
  assert.match(r.error, /inside the Media Ops container, localhost means the container itself/);
  const lan = await (
    await json('POST', '/api/settings/test', { kind: 'ping', name: 'Router', url: 'http://127.0.0.2:1' })
  ).json();
  assert.doesNotMatch(lan.error || '', /host\.docker\.internal/, 'that tip is only for Docker Desktop');
});

test('poster proxy never follows a redirect (the Plex token would go along)', async () => {
  const evil = await fakeServer({ '/steal': 'gotcha' });
  const plex = await fakeServer({ '/photo/:/transcode': { status: 302, headers: { Location: `${evil.url}/steal` } } });
  const svc = await (
    await json('POST', '/api/settings/services', { kind: 'plex', name: 'Plex', url: plex.url, token: 'secret-token' })
  ).json();
  try {
    const r = await fetch(`${base}/api/media/thumb?s=${svc.id}&p=/library/metadata/1/thumb/2`);
    assert.equal(r.status, 502);
    assert.equal(plex.calls.length, 1);
    assert.equal(evil.calls.length, 0);
  } finally {
    await json('DELETE', `/api/settings/services/${svc.id}`);
    plex.close();
    evil.close();
  }
});

test('jellyfin: posters through the proxy (only image paths, key in the header), and Stop shows a message first', async () => {
  const id = '0123456789abcdef0123456789abcdef';
  const jf = await fakeServer({
    [`/Items/${id}/Images/Primary`]: req =>
      req.headers.authorization === 'MediaBrowser Token="jf-key"'
        ? { status: 200, headers: { 'Content-Type': 'image/jpeg' }, body: 'JPEGDATA' }
        : { status: 401 },
    [`POST /Sessions/${id}/Message`]: { status: 204 },
    [`POST /Sessions/${id}/Playing/Stop`]: { status: 204 },
  });
  const svc = await (
    await json('POST', '/api/settings/services', { kind: 'jellyfin', name: 'Jellyfin', url: jf.url, apiKey: 'jf-key' })
  ).json();
  try {
    let r = await fetch(`${base}/api/media/thumb?s=${svc.id}&p=/Items/${id}/Images/Primary`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'JPEGDATA');
    for (const p of ['/System/Info', `/Items/${id}/Images/Primary/../../../System/Info`, '/Items/1/Images/Primary'])
      assert.equal((await fetch(`${base}/api/media/thumb?s=${svc.id}&p=${encodeURIComponent(p)}`)).status, 404, p);
    r = await json('POST', `/api/events/services/${svc.id}/stop`, { sessionId: id, reason: 'Server maintenance' });
    assert.equal(r.status, 200);
    const [msg, stop] = jf.calls.filter(c => c.method === 'POST');
    assert.equal(msg.path, `/Sessions/${id}/Message`);
    assert.equal(JSON.parse(msg.body).Text, 'Server maintenance');
    assert.equal(stop.path, `/Sessions/${id}/Playing/Stop`);
  } finally {
    await json('DELETE', `/api/settings/services/${svc.id}`);
    jf.close();
  }
});

test('re-check is open without a login, so it is throttled per app', async () => {
  const svc = await (
    await json('POST', '/api/settings/services', { kind: 'ping', name: 'Router', url: 'http://127.0.0.1:1' })
  ).json();
  try {
    assert.equal((await json('POST', `/api/events/services/${svc.id}/recheck`, {})).status, 200);
    assert.equal((await json('POST', `/api/events/services/${svc.id}/recheck`, {})).status, 429);
  } finally {
    await json('DELETE', `/api/settings/services/${svc.id}`);
  }
});

test('settings writes from another website are refused', async () => {
  const r = await json('PUT', '/api/settings/general', { refreshSeconds: 10 }, { Origin: 'http://evil.example' });
  assert.equal(r.status, 403);
});

test('every response carries the security headers; pages are cached with ETags and gzipped', async () => {
  const r = await fetch(`${base}/js/main.js`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('content-security-policy'), /style-src-elem 'self'/);
  assert.equal(r.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(r.headers.get('content-encoding'), 'gzip');
  const again = await fetch(`${base}/js/main.js`, { headers: { 'If-None-Match': r.headers.get('etag') } });
  assert.equal(again.status, 304);
  assert.equal((await fetch(`${base}/../server.js`)).status, 404);
  assert.equal((await fetch(`${base}/%2e%2e/server.js`)).status, 404);
  assert.equal((await fetch(`${base}/icons/`)).status, 404, 'a folder is a 404, not a server error');
});

test('writes flagged cross-site by the browser are refused even without an Origin header', async () => {
  const r = await json('PUT', '/api/settings/general', { refreshSeconds: 10 }, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(r.status, 403);
});

test('backups need a password (they hold every key); restore runs every app through the form checks', async () => {
  let r = await json('POST', '/api/settings/services', { kind: 'ping', name: 'Router', url: 'http://192.0.2.1' });
  assert.equal(r.status, 201);
  const hook = await (
    await json('POST', '/api/settings/notifications', { type: 'webhook', name: 'Hook', url: 'http://192.0.2.5/hook' })
  ).json();
  assert.equal((await fetch(`${base}/api/settings/backup`)).status, 403, 'no password: no backup download');
  r = await json('PUT', '/api/settings/password', { next: 'backup-pw-123' });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${base}/api/settings/backup`)).status, 401, 'password set: must be logged in');
  const backup = await (await fetch(`${base}/api/settings/backup`, { headers: { Cookie: cookie } })).json();
  assert.equal(backup.app, 'media-ops');
  assert.equal(backup.config.services[0].name, 'Router');
  const restore = body => json('POST', '/api/settings/restore', body, { Cookie: cookie });
  assert.equal(
    (await restore({ config: { services: [{ kind: 'bogus', url: 'http://x' }] }, app: 'media-ops' })).status,
    400,
  );
  assert.equal((await restore({ nope: true })).status, 400);
  r = await restore({
    app: 'media-ops',
    // eslint-disable-next-line no-script-url -- the link must be refused
    config: { services: [{ kind: 'ping', url: 'http://x', link: 'javascript:alert(1)' }] },
  });
  assert.equal(r.status, 400, 'a crafted link is refused like in the form');
  r = await restore({ ...backup, config: { ...backup.config, evil: 'x', refreshSeconds: 1 } });
  assert.deepEqual(await r.json(), { ok: true, apps: 1 });
  const restored = await (await fetch(`${base}/api/settings/backup`, { headers: { Cookie: cookie } })).json();
  assert.equal(restored.config.evil, undefined, 'unknown settings are dropped');
  assert.equal(restored.config.refreshSeconds, 3, 'values are clamped to what the form allows');
  const targets = restored.config.notifications.targets;
  assert.equal(targets.length, 1, 'notification destinations come back');
  assert.equal(targets[0].name, 'Hook');
  assert.equal(targets[0].url, 'http://192.0.2.5/hook');
  await json('DELETE', `/api/settings/notifications/${hook.id}`, undefined, { Cookie: cookie });
  await json('PUT', '/api/settings/password', { current: 'backup-pw-123', next: '' }, { Cookie: cookie });
});

test('diagnostics runs every app and reports versions; a POST, so no other site can start it', async () => {
  assert.equal((await fetch(`${base}/api/settings/diagnostics`)).status, 404, 'GET is not a route');
  assert.equal(
    (await fetch(`${base}/api/settings/diagnostics`, { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } }))
      .status,
    403,
  );
  const d = await (await json('POST', '/api/settings/diagnostics', {})).json();
  assert.ok(d.mediaOps);
  assert.equal(d.apps[0].name, 'Router');
  assert.equal(d.apps[0].calls[0].url, 'http://192.0.2.1/');
});

test('dashboard login: locked dashboard redirects and refuses data until logged in', async () => {
  let r = await json('PUT', '/api/settings/security', { dashboardAuth: true });
  assert.equal(r.status, 400, 'needs a password first');
  r = await json('PUT', '/api/settings/password', { next: 'long-enough-pw' });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  r = await json('PUT', '/api/settings/security', { dashboardAuth: true }, { Cookie: cookie });
  assert.equal(r.status, 200);

  r = await fetch(`${base}/?tv=1`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/settings?next=%2F%3Ftv%3D1');
  assert.equal((await fetch(`${base}/api/overview`)).status, 401);
  assert.equal((await fetch(`${base}/settings`)).status, 200, 'login page stays reachable');
  assert.equal((await fetch(`${base}/style.css`)).status, 200);

  assert.equal((await fetch(`${base}/api/overview`, { headers: { Cookie: cookie } })).status, 200);
  r = await json('POST', '/api/settings/login', { password: 'long-enough-pw' });
  assert.equal(r.status, 200);

  // Removing the password also unlocks the dashboard.
  await json('PUT', '/api/settings/password', { current: 'long-enough-pw', next: '' }, { Cookie: cookie });
  assert.equal((await fetch(`${base}/api/overview`)).status, 200);
});

test('status page: off by default; when on, only the chosen apps and their uptime, even with the dashboard locked', async () => {
  for (const p of ['/status', '/api/status'])
    assert.equal((await fetch(base + p)).status, 404, `${p} is off by default`);
  const settings = await (await fetch(`${base}/api/settings`)).json();
  const router = settings.services.find(x => x.name === 'Router');
  const hidden = await (
    await json('POST', '/api/settings/services', { kind: 'ping', name: 'Hidden box', url: 'http://192.0.2.7' })
  ).json();
  let r = await json('PUT', '/api/settings/status-page', { enabled: true, title: 'x'.repeat(81), services: [] });
  assert.equal(r.status, 400, 'title length is checked');
  r = await json('PUT', '/api/settings/status-page', {
    enabled: true,
    title: 'Our server',
    notice: 'Back soon',
    services: [router.id, 'not-an-app', router.id],
  });
  assert.deepEqual((await r.json()).statusPage.services, [router.id], 'unknown and repeated ids dropped');

  const st = await (await fetch(`${base}/api/status`)).json();
  assert.equal(st.title, 'Our server');
  assert.equal(st.notice, 'Back soon');
  assert.deepEqual(
    st.services.map(x => Object.keys(x).sort()),
    [['cells', 'day', 'name', 'up', 'week']],
    'only the name, up/down and uptime',
  );
  assert.equal(st.services[0].name, 'Router');
  assert.doesNotMatch(JSON.stringify(st), /192\.0\.2|Hidden box|ping/, 'no addresses, kinds or other apps');
  r = await fetch(`${base}/status`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /js\/status\.js/);

  r = await json('PUT', '/api/settings/password', { next: 'status-page-pw' });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  await json('PUT', '/api/settings/security', { dashboardAuth: true }, { Cookie: cookie });
  assert.equal((await fetch(`${base}/api/overview`)).status, 401, 'dashboard locked');
  for (const p of ['/status', '/api/status', '/js/status.js'])
    assert.equal((await fetch(base + p, { redirect: 'manual' })).status, 200, `${p} stays open`);
  assert.equal((await fetch(`${base}/js/main.js`, { redirect: 'manual' })).status, 302, 'the dashboard code does not');

  await json('PUT', '/api/settings/status-page', { enabled: false }, { Cookie: cookie });
  assert.equal((await fetch(`${base}/status`)).status, 404, 'off again');
  await json('DELETE', `/api/settings/services/${hidden.id}`, undefined, { Cookie: cookie });
  await json('PUT', '/api/settings/password', { current: 'status-page-pw', next: '' }, { Cookie: cookie });
});

test('apps found in Docker: read through the configured socket proxy; none when Docker is off', async t => {
  const g = (await (await fetch(`${base}/api/settings`)).json()).general;
  const general = dockerSocket =>
    json('PUT', '/api/settings/general', { ...g, paths: g.paths.join('\n'), dockerSocket });
  await general('');
  let r = await (await fetch(`${base}/api/settings/discover`)).json();
  assert.deepEqual(r, { docker: false, apps: [] }, 'Docker turned off');
  const docker = await fakeServer({
    '/containers/json': [
      {
        Id: 'a1',
        Names: ['/sonarr'],
        Image: 'lscr.io/linuxserver/sonarr:latest',
        State: 'running',
        Ports: [{ PrivatePort: 8989, PublicPort: 8989, Type: 'tcp' }],
        NetworkSettings: { Networks: { bridge: {} } },
      },
    ],
  });
  t.after(() => docker.close());
  await general(docker.url);
  r = await (await fetch(`${base}/api/settings/discover`)).json();
  assert.deepEqual(r, {
    docker: true,
    apps: [{ kind: 'sonarr', label: 'Sonarr', container: 'sonarr', via: 'published', host: null, port: 8989 }],
  });
  await general(g.dockerSocket);
});

test('dashboard layout: saved in Settings, sent with the overview, cleaned of unknown ids', async () => {
  let o = await (await fetch(`${base}/api/overview`)).json();
  assert.equal(o.layout.order[0], 'summary', 'default order');
  assert.deepEqual(o.layout.blocks.system, ['storage-card', 'host-card']);
  const r = await json('PUT', '/api/settings/layout', { order: ['events', 'summary'], hidden: ['map-card', '<img>'] });
  assert.deepEqual((await r.json()).layout.hidden, ['map-card']);
  o = await (await fetch(`${base}/api/overview`)).json();
  assert.deepEqual(
    o.layout.order.slice(0, 2),
    ['events', 'review'],
    'a row new since saving goes after the one before it',
  );
  assert.deepEqual(o.layout.hidden, ['map-card']);
  await json('PUT', '/api/settings/layout', {});
});

test('stuck downloads: off by default; saved with the wait clamped to what the form allows', async () => {
  let s = await (await fetch(`${base}/api/settings`)).json();
  assert.deepEqual(s.autoFix, { enabled: false, minutes: 60, recent: [] });
  const r = await json('PUT', '/api/settings/auto-fix', { enabled: true, minutes: '9999' });
  assert.deepEqual((await r.json()).autoFix, { enabled: true, minutes: 1440, recent: [] });
  s = await (await fetch(`${base}/api/settings`)).json();
  assert.equal(s.autoFix.enabled, true);
  await json('PUT', '/api/settings/auto-fix', { enabled: false });
});

test('appearance: written into every page (new ETag), logo served only as the image it is, open to the login page', async () => {
  const etag0 = (await fetch(`${base}/`)).headers.get('etag');
  let r = await json('PUT', '/api/settings/appearance', {
    theme: 'dark',
    accent: 'purple',
    title: 'Kaiser Media',
    statusTheme: 'light',
  });
  assert.equal(r.status, 200);
  r = await fetch(`${base}/`);
  const page = await r.text();
  assert.notEqual(r.headers.get('etag'), etag0, 'cached pages are re-rendered');
  assert.match(page, /<html lang="en" data-theme="dark" data-accent="purple">/);
  assert.match(page, /<title>Kaiser Media<\/title>/);
  assert.match(await (await fetch(`${base}/settings`)).text(), /<div class="sub">Kaiser Media<\/div>/);
  assert.equal((await json('PUT', '/api/settings/appearance', { title: 'a<b' })).status, 400);

  assert.equal((await fetch(`${base}/branding/logo`)).status, 404, 'no logo yet');
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>').toString('base64');
  r = await json('PUT', '/api/settings/logo', { data: svg });
  assert.equal(r.status, 400, 'SVG refused');
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64, 7)]);
  r = await json('PUT', '/api/settings/logo', { data: png.toString('base64') });
  const { appearance } = await r.json();
  assert.match(appearance.logo.hash, /^[0-9a-f]{16}$/);
  assert.equal(appearance.logo.data, undefined, 'the image itself is never sent with the settings');
  r = await fetch(`${base}/branding/logo?v=${appearance.logo.hash}`);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), png);
  assert.match(await (await fetch(`${base}/`)).text(), /<img class="logo custom" src="\/branding\/logo\?v=/);

  // A hand-edited config can't turn the logo into a page.
  const file = path.join(dir, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.appearance.logo = {
    type: 'text/html',
    data: Buffer.from('<script>alert(1)</script>').toString('base64'),
    hash: 'x',
  };
  fs.writeFileSync(file, JSON.stringify(cfg));
  await new Promise(res => setTimeout(res, 1100)); // config.json is re-read at most once a second
  assert.equal((await fetch(`${base}/branding/logo`)).status, 404);

  await json('DELETE', '/api/settings/logo');
  await json('PUT', '/api/settings/appearance', {});
  assert.doesNotMatch(await (await fetch(`${base}/`)).text(), /data-theme|data-accent/);
});

test('metrics: 404 until turned on; then only with the token, even with the dashboard locked', async () => {
  assert.equal((await fetch(`${base}/metrics`)).status, 404);
  let r = await json('PUT', '/api/settings/metrics', { enabled: true });
  const { token, metrics } = await r.json();
  assert.match(token, /^[\w-]{32}$/);
  assert.deepEqual(metrics, { enabled: true, tokenSet: true });
  assert.equal((await (await fetch(`${base}/api/settings`)).json()).metrics.token, undefined, 'never sent back');
  r = await json('PUT', '/api/settings/metrics', { enabled: true });
  assert.equal((await r.json()).token, null, 'saving again keeps the token and does not show it');

  assert.equal((await fetch(`${base}/metrics`)).status, 401);
  assert.equal((await fetch(`${base}/metrics`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  r = await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^text\/plain; version=0\.0\.4/);
  assert.match(await r.text(), /^media_ops_info\{version="[\d.]+"\} 1$/m);

  r = await json('PUT', '/api/settings/password', { next: 'metrics-pw-123' });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  await json('PUT', '/api/settings/security', { dashboardAuth: true }, { Cookie: cookie });
  assert.equal(
    (await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${token}` }, redirect: 'manual' })).status,
    200,
    'not behind the dashboard login',
  );
  const fresh = await (await json('POST', '/api/settings/metrics/token', {}, { Cookie: cookie })).json();
  assert.notEqual(fresh.token, token);
  assert.equal(
    (await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${token}` } })).status,
    401,
    'old token dead',
  );
  await json('PUT', '/api/settings/metrics', { enabled: false }, { Cookie: cookie });
  assert.equal((await fetch(`${base}/metrics`)).status, 404);
  await json('PUT', '/api/settings/password', { current: 'metrics-pw-123', next: '' }, { Cookie: cookie });
});

test('notification hub: webhooks 404 until it is on; then only with the source token, with no Origin and even with the dashboard locked', async () => {
  const radarr = require('./fixtures/hub/radarr-download.json');
  /** @param {string} p @param {Record<string, string>} [headers] */
  const hook = (p, headers = {}) =>
    fetch(base + p, {
      method: 'POST',
      // What a server sends: no Origin, and nothing a browser would add.
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(radarr),
    });
  assert.equal((await hook('/api/hub/in/radarr/radarr')).status, 404, 'off by default');

  let r = await json('POST', '/api/settings/hub/sources', { type: 'radarr' });
  assert.equal(r.status, 201);
  const { source, token } = await r.json();
  assert.equal(source.path, '/api/hub/in/radarr/radarr');
  assert.match(token, /^mohub_/);
  const listed = await (await fetch(`${base}/api/settings/hub`)).text();
  assert.ok(!listed.includes(token) && !listed.includes('tokenHash'), 'neither the token nor its hash is sent back');
  assert.ok(!fs.readFileSync(path.join(dir, 'config.json'), 'utf8').includes(token), 'only a hash is saved');
  assert.equal((await hook(source.path, { 'X-Hub-Token': token })).status, 404, 'still off');

  const on = await (await json('PUT', '/api/settings/hub', { enabled: true })).json();
  assert.ok(
    on.rules.some((/** @type {any} */ x) => x.id === 'today-down'),
    'starts from today’s choices',
  );
  assert.equal(on.rules.at(-1).id, 'everything-else');
  assert.equal((await hook(source.path)).status, 401);
  assert.equal((await hook(source.path, { 'X-Hub-Token': 'mohub_wrong' })).status, 401);
  assert.equal((await hook('/api/hub/in/sonarr/radarr', { 'X-Hub-Token': token })).status, 401, 'token is per source');
  assert.equal((await fetch(`${base}${source.path}`)).status, 405);
  r = await hook(source.path, { 'X-Hub-Token': token, 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, events: 1 });
  const hub = await (await fetch(`${base}/api/settings/hub`)).json();
  assert.equal(hub.rejected.count, 3);
  assert.equal(hub.sources[0].received, 1);
  assert.equal(hub.sources[0].lastType, 'media.added');

  r = await json('PUT', '/api/settings/password', { next: 'hub-pw-12345' });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  await json('PUT', '/api/settings/security', { dashboardAuth: true }, { Cookie: cookie });
  assert.equal((await hook(`${source.path}?token=${token}`)).status, 200, 'not behind the dashboard login');
  assert.equal((await fetch(`${base}/api/settings/hub/activity`)).status, 401, 'Activity needs the login');
  let { events } = await (await fetch(`${base}/api/settings/hub/activity`, { headers: { Cookie: cookie } })).json();
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'media.added');
  assert.equal(events[0].media.title, 'M*A*S*H');
  assert.deepEqual([events[0].rule, events[0].status], ['Everything else', 'dropped']);
  assert.ok(!('raw' in events[0]), 'raw payloads stay on the server');

  r = await json('PUT', '/api/settings/hub/rules', { rules: [{ name: 'x', action: 'shout' }] }, { Cookie: cookie });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /action must be/);
  r = await json(
    'PUT',
    '/api/settings/hub/rules',
    { rules: [{ name: 'New movies', match: { type: 'media.added' }, action: 'digest', digest: 'added_daily' }] },
    { Cookie: cookie },
  );
  assert.equal(r.status, 200);
  assert.deepEqual(
    (await r.json()).rules.map((/** @type {any} */ x) => x.name),
    ['New movies', 'Everything else'],
  );
  assert.equal((await hook(source.path, { 'X-Hub-Token': token })).status, 200);
  ({ events } = await (await fetch(`${base}/api/settings/hub/activity`, { headers: { Cookie: cookie } })).json());
  assert.deepEqual([events[0].rule, events[0].status, events[0].digestId], ['New movies', 'queued', 'added_daily']);

  // Digests: the two it starts with, a preview that changes nothing, rules and digests kept in step.
  assert.deepEqual(
    on.digests.map((/** @type {any} */ d) => [d.id, d.enabled]),
    [
      ['added_daily', false],
      ['leaving_weekly', false],
    ],
  );
  r = await json(
    'PUT',
    '/api/settings/hub/rules',
    { rules: [{ name: 'x', action: 'digest', digest: 'nope' }] },
    { Cookie: cookie },
  );
  assert.match((await r.json()).error, /no digest called "nope"/);
  const pv = await (
    await fetch(`${base}/api/settings/hub/digests/added_daily/preview`, { headers: { Cookie: cookie } })
  ).json();
  assert.match(pv.title, /^Added to Plex · /);
  assert.deepEqual([pv.sections[0].name, pv.sections[0].lines], ['Movies', ['M*A*S*H (1970)']]);
  r = await json('POST', '/api/settings/hub/digests/added_daily/send', {}, { Cookie: cookie });
  assert.equal((await r.json()).status, 'no-destination', 'no destination picked yet');
  r = await json('PUT', '/api/settings/hub/digests', { digests: [] }, { Cookie: cookie });
  assert.match((await r.json()).error, /still sends to "added_daily"/);
  r = await json(
    'PUT',
    '/api/settings/hub/digests',
    { digests: [{ id: 'added_daily', cron: 'daily' }] },
    { Cookie: cookie },
  );
  assert.equal(r.status, 400);

  // Newsletter: an address to unsubscribe at, needed before any newsletter list; the page needs no login.
  r = await json('PUT', '/api/settings/hub', { enabled: true, publicUrl: 'not a url' }, { Cookie: cookie });
  assert.match((await r.json()).error, /Public address must look like/);
  r = await json(
    'PUT',
    '/api/settings/hub/digests',
    { digests: [{ id: 'added_daily', cron: '0 8 * * *', recipients: ['a@example.com'] }] },
    { Cookie: cookie },
  );
  assert.match((await r.json()).error, /Set the public address first/);
  r = await json(
    'PUT',
    '/api/settings/hub',
    { enabled: true, publicUrl: 'https://media.example.com/' },
    { Cookie: cookie },
  );
  assert.equal((await r.json()).publicUrl, 'https://media.example.com');
  r = await json(
    'PUT',
    '/api/settings/hub/digests',
    { digests: [{ id: 'added_daily', cron: '0 8 * * *', recipients: ['a@example.com'] }] },
    { Cookie: cookie },
  );
  assert.equal(r.status, 200);
  const unsub = await fetch(`${base}/hub/unsubscribe?d=added_daily&e=x&s=${'x'.repeat(32)}`, { redirect: 'manual' });
  assert.equal(unsub.status, 400, 'reachable with the dashboard locked, and a forged link refused');
  assert.match(await unsub.text(), /This link doesn’t work/);
  const hubJson = await (await fetch(`${base}/api/settings/hub`, { headers: { Cookie: cookie } })).text();
  assert.ok(!hubJson.includes('"secret"'), 'the key that signs unsubscribe links never reaches the browser');

  const fresh = await (
    await json('POST', `/api/settings/hub/sources/${source.id}/token`, {}, { Cookie: cookie })
  ).json();
  assert.equal((await hook(source.path, { 'X-Hub-Token': token })).status, 401, 'old token dead');
  assert.equal((await hook(source.path, { Authorization: `Bearer ${fresh.token}` })).status, 200);
  await json('DELETE', `/api/settings/hub/sources/${source.id}`, undefined, { Cookie: cookie });
  assert.equal((await hook(source.path, { 'X-Hub-Token': fresh.token })).status, 401, 'deleted');
  await json('PUT', '/api/settings/hub', { enabled: false }, { Cookie: cookie });
  await json('PUT', '/api/settings/security', { dashboardAuth: false }, { Cookie: cookie });
  await json('PUT', '/api/settings/password', { current: 'hub-pw-12345', next: '' }, { Cookie: cookie });
});

test('every action that changes an app needs the settings login once a password is set (re-check stays open)', async () => {
  const actions = [
    'clear',
    'stop',
    'queue-retry',
    'queue-remove',
    'request-approve',
    'request-decline',
    'review-keep',
    'review-remove',
    'review-leaving-keep',
    'review-early-keep',
    'review-early-remove',
    'problem-resolve',
    'problem-close',
    'held-bring-back',
    'held-decline',
  ];
  let r = await json('PUT', '/api/settings/password', { next: 'actions-pw-123' });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  for (const a of actions) {
    r = await json('POST', `/api/events/services/some-app/${a}`, {});
    assert.equal(r.status, 401, a);
    assert.equal((await r.json()).needLogin, true, a);
  }
  r = await json('POST', '/api/events/services/some-app/recheck', {});
  assert.equal(r.status, 404, 're-check is open (and the app does not exist)');
  r = await json('POST', '/api/events/services/some-app/clear', {}, { Cookie: cookie });
  assert.equal(r.status, 404, 'logged in: past the check (no such app)');
  await json('PUT', '/api/settings/password', { current: 'actions-pw-123', next: '' }, { Cookie: cookie });
});

test('malformed input is a 400, never a 500: null bodies, non-lists, multi-byte tokens, huge passwords', async () => {
  /** @param {string} p @param {string} body @param {string} [method] */
  const raw = (p, body, method = 'POST') =>
    fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body });
  for (const body of ['null', '[]', '42', '"x"']) {
    const r = await raw('/api/settings/login', body);
    assert.equal(r.status, 400, body);
    assert.match((await r.json()).error, /Send a JSON object/);
  }
  assert.equal((await raw('/api/settings/order', '{"ids":"abc"}', 'PUT')).status, 400);
  assert.equal((await json('PUT', '/api/settings/password', { next: 'x'.repeat(1025) })).status, 400);
  assert.equal((await fetch(`${base}/api/settings/hub`)).status, 200, 'no password was set by that');

  let r = await json('PUT', '/api/settings/metrics', { enabled: true });
  assert.equal(r.status, 200);
  r = await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${'é'.repeat(32)}` } });
  assert.equal(r.status, 401, 'multi-byte token: refused, not a crash');
  await json('PUT', '/api/settings/metrics', { enabled: false });
  r = await fetch(
    `${base}/hub/unsubscribe?d=x&e=${Buffer.from('a@example.com').toString('base64url')}&s=${encodeURIComponent('é'.repeat(32))}`,
  );
  assert.equal(r.status, 400, 'multi-byte signature: refused, not a crash');
});

test('restore: hub rules are fitted to what was restored (no digest that is not there, no removed destination)', async () => {
  const r = await json('POST', '/api/settings/restore', {
    services: [],
    notifications: {
      targets: [{ id: 't-kept', type: 'gotify', name: 'Phone', url: 'http://127.0.0.1:9', appToken: 'tok' }],
    },
    hub: {
      enabled: false,
      sources: [],
      digests: [],
      rules: [
        { name: 'To a digest that is gone', action: 'digest', digest: 'nope', match: {} },
        { name: 'Now', action: 'now', destinations: ['t-kept', 't-gone'], match: { type: 'app.down' } },
      ],
    },
  });
  assert.equal(r.status, 200);
  const hub = await (await fetch(`${base}/api/settings/hub`)).json();
  assert.deepEqual(
    hub.rules.map((/** @type {any} */ x) => [x.name, x.destinations ?? null]),
    [
      ['Now', ['t-kept']],
      ['Everything else', null],
    ],
  );
});

test('digest Send now answers at once and sends in the background', async t => {
  /** @type {any[]} */
  const posts = [];
  const discord = await fakeServer({
    '/api/webhooks/9/tok': (/** @type {any} */ req, /** @type {any} */ url, /** @type {string} */ body) => {
      posts.push(JSON.parse(body));
      return { status: 204 };
    },
  });
  t.after(() => discord.close());
  const target = await (
    await json('POST', '/api/settings/notifications', {
      type: 'discord',
      name: 'News',
      webhookUrl: `${discord.url}/api/webhooks/9/tok`,
      events: {},
    })
  ).json();
  await json('PUT', '/api/settings/hub', { enabled: true });
  const made = await (await json('POST', '/api/settings/hub/sources', { type: 'generic', instance: 'script' })).json();
  await json('PUT', '/api/settings/hub/digests', {
    digests: [{ id: 'added_daily', title: 'Added', cron: '0 8 * * *', destinations: [target.id] }],
  });
  await json('PUT', '/api/settings/hub/rules', {
    rules: [{ name: 'All to the digest', match: {}, action: 'digest', digest: 'added_daily' }],
  });
  const ev = await fetch(`${base}${made.source.path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Token': made.token },
    body: JSON.stringify({
      type: 'media.added',
      media: { kind: 'movie', title: 'Caveat', year: 2020, library: 'Movies', ids: { tmdb: 1 } },
    }),
  });
  assert.equal(ev.status, 200);
  const r = await json('POST', '/api/settings/hub/digests/added_daily/send', {});
  assert.equal(r.status, 202);
  const started = await r.json();
  assert.equal(started.status, 'started');
  assert.ok(started.items >= 1, 'with what was queued (an earlier test left a title for this digest too)');
  for (let i = 0; i < 50 && !posts.length; i++) await new Promise(res => setTimeout(res, 50));
  assert.equal(posts.length, 1, 'it arrived');
  assert.match(posts[0].content, /^\*\*Added\*\*/);
  await json('DELETE', `/api/settings/hub/sources/${made.source.id}`);
  // Removing the channel takes it out of the summaries and rules that sent there.
  await json('PUT', '/api/settings/hub/rules', {
    rules: [{ name: 'Now', match: {}, action: 'now', destinations: [target.id] }],
  });
  await json('DELETE', `/api/settings/notifications/${target.id}`);
  const left = await (await json('GET', '/api/settings/hub')).json();
  assert.deepEqual(left.digests.find((/** @type {any} */ d) => d.id === 'added_daily').destinations, []);
  assert.deepEqual(left.rules.find((/** @type {any} */ x) => x.name === 'Now').destinations, []);
  await json('PUT', '/api/settings/hub', { enabled: false });
});

test('setup: with no password (not removed on purpose) nothing changes until the setup code and a password are given', async () => {
  const file = path.join(dir, 'config.json');
  const saved = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), auth: null, openByChoice: false }));
  await new Promise(r => setTimeout(r, 1200)); // config.json is re-read when it changes (checked once a second)
  let r = await fetch(`${base}/api/settings`);
  assert.equal(r.status, 401);
  assert.equal((await r.json()).needSetup, true);
  r = await json('POST', '/api/events/services/some-app/clear', {});
  assert.equal(r.status, 401, 'no app actions either');
  assert.equal((await r.json()).needSetup, true);
  assert.equal((await json('POST', '/api/events/dismiss', { all: true })).status, 401);
  assert.equal(
    (await json('PUT', '/api/settings/password', { next: 'sneaky-pw-123' })).status,
    401,
    'setting one needs the code',
  );
  assert.equal((await fetch(`${base}/`)).status, 200, 'the dashboard stays viewable');

  r = await json('POST', '/api/settings/setup-code', {});
  assert.equal(r.status, 200);
  await new Promise(res => setTimeout(res, 200)); // the log line arrives through a pipe
  const code = codeFromLog('Setup code');
  assert.ok(code, 'the code is in the log');
  assert.ok(fs.existsSync(path.join(dir, 'setup-code.txt')), 'and in the config folder');
  r = await json('POST', '/api/settings/setup', { code: 'AAAA-BBBB', password: 'my-first-pw-1' });
  assert.match((await r.json()).error, /Wrong code/);
  r = await json('POST', '/api/settings/setup', { code, password: 'short' });
  assert.match((await r.json()).error, /at least 8/);
  r = await json('POST', '/api/settings/setup', { code, password: 'my-first-pw-1' });
  assert.equal(r.status, 200);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  assert.ok(!fs.existsSync(path.join(dir, 'setup-code.txt')), 'used up');
  assert.equal((await fetch(`${base}/api/settings`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(`${base}/api/settings`)).status, 401, 'now behind the login');
  assert.equal(
    (await json('POST', '/api/settings/setup', { code, password: 'again-pw-123' })).status,
    400,
    'only once',
  );

  // Removing it on purpose leaves Settings open (no setup asked for), as the tests below expect.
  r = await json('PUT', '/api/settings/password', { current: 'my-first-pw-1', next: '' }, { Cookie: cookie });
  assert.equal(r.status, 200);
  assert.equal((await fetch(`${base}/api/settings`)).status, 200);
  assert.equal((await (await fetch(`${base}/api/settings`)).json()).openByChoice, true);
});

test('forgot password: asking again shows the same code (nobody can void yours), and counts toward the lockout', async () => {
  let r = await json('PUT', '/api/settings/password', { next: 'forgot-pw-123' });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const file = path.join(dir, 'password-reset.txt');
  assert.equal((await json('POST', '/api/settings/forgot', {})).status, 200);
  const written = fs.statSync(file).mtimeMs;
  assert.equal((await json('POST', '/api/settings/forgot', {})).status, 200);
  assert.equal(fs.statSync(file).mtimeMs, written, 'not replaced: still the same code');
  await new Promise(res => setTimeout(res, 200));
  const code = codeFromLog('Reset code');
  r = await json('POST', '/api/settings/reset', { code, next: '' });
  assert.equal(r.status, 200, 'the code still works');
  assert.equal((await fetch(`${base}/api/settings`)).status, 200, 'removed by reset on purpose: open');
  void cookie;
});

test('connect an app: how it reaches Media Ops, and "Set it up for me" only with this source\'s own token and a bare address', async t => {
  /** @type {any[]} */
  const saved = [];
  const radarr = await fakeServer({
    'GET /api/v3/notification': [],
    'POST /api/v3/notification/test': { status: 200, body: '' },
    'POST /api/v3/notification': (/** @type {any} */ req, /** @type {any} */ url, /** @type {string} */ body) => {
      saved.push(JSON.parse(body));
      return { id: 1 };
    },
  });
  t.after(() => radarr.close());
  const svc = await (
    await json('POST', '/api/settings/services', { kind: 'radarr', name: 'Radarr', url: radarr.url, apiKey: 'rk' })
  ).json();
  await json('PUT', '/api/settings/hub', { enabled: true });
  const made = await (
    await json('POST', '/api/settings/hub/sources', { type: 'radarr', instance: 'radarr-connect' })
  ).json();

  const reach = await (await fetch(`${base}/api/settings/hub/reach/${svc.id}`)).json();
  assert.equal(reach.app.name, 'Radarr');
  assert.equal(reach.recommend, 'host', 'saved at an IP address: not a Docker name');
  assert.match(reach.dockerBase, new RegExp(`:${PORT}$`), 'the port Media Ops listens on inside its container');

  const setupPath = `/api/settings/hub/sources/${made.source.id}/setup`;
  let r = await json('POST', setupPath, { serviceId: svc.id, base: 'http://media-ops:8484', token: 'mohub_wrong' });
  assert.match((await r.json()).error, /expired/, 'only with the token just shown');
  r = await json('POST', setupPath, { serviceId: svc.id, base: 'http://evil.example/path', token: made.token });
  assert.match((await r.json()).error, /no path/);
  r = await json('POST', setupPath, { serviceId: 'nope', base: 'http://media-ops:8484', token: made.token });
  assert.equal(r.status, 400);
  assert.equal(saved.length, 0);

  r = await json('POST', setupPath, { serviceId: svc.id, base: 'http://media-ops:8484/', token: made.token });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, app: 'Radarr', updated: false });
  const url = saved[0].fields.find((/** @type {any} */ f) => f.name === 'url').value;
  assert.equal(url, `http://media-ops:8484/api/hub/in/radarr/radarr-connect?token=${made.token}`);

  await json('DELETE', `/api/settings/hub/sources/${made.source.id}`);
  await json('DELETE', `/api/settings/services/${svc.id}`);
  await json('PUT', '/api/settings/hub', { enabled: false });
});

// Second to last: it locks this test client's address out of the hub's webhooks.
test('notification hub: 20 wrong tokens from one address and even the right one waits (429); the login is not locked', async () => {
  let r = await json('POST', '/api/settings/hub/sources', { type: 'generic' });
  assert.equal(r.status, 201);
  const { source, token } = await r.json();
  await json('PUT', '/api/settings/hub', { enabled: true });
  /** @param {string} t */
  const hook = t =>
    fetch(base + source.path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Token': t },
      body: JSON.stringify({ title: 'x' }),
    });
  // The earlier hub test already sent 3 wrong tokens from this address.
  const earlier = (await (await fetch(`${base}/api/settings/hub`)).json()).rejected.count;
  for (let i = earlier; i < 20; i++) assert.equal((await hook('mohub_wrong')).status, 401);
  r = await hook(token);
  assert.equal(r.status, 429, 'locked out, even with the right token');
  assert.match((await r.json()).error, /Too many wrong tokens/);
  r = await json('POST', '/api/settings/login', { password: 'anything' });
  assert.notEqual(r.status, 429, 'the hub lockout is kept apart from the login lockout');
  await json('PUT', '/api/settings/hub', { enabled: false });
});

// Last: it locks this test client's address out of logging in.
test('password guessing: a burst sent at once gets at most 10 tries between them, then even the right password waits', async () => {
  let r = await json('PUT', '/api/settings/password', { next: 'guess-me-not-1' });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const tries = await Promise.all(
    Array.from({ length: 30 }, () => json('POST', '/api/settings/login', { password: 'wrong' })),
  );
  const answered = tries.filter(t => t.status === 401).length;
  assert.ok(answered >= 1 && answered <= 10, `${answered} of 30 parallel guesses were checked`);
  assert.equal(tries.filter(t => t.status === 429).length, 30 - answered, 'the rest are refused unchecked');
  r = await json('POST', '/api/settings/login', { password: 'guess-me-not-1' });
  assert.equal(r.status, 429, 'even the right password waits out the lockout');
  await json('PUT', '/api/settings/password', { current: 'guess-me-not-1', next: '' }, { Cookie: cookie });
});
