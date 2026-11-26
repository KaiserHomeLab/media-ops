// SPDX-License-Identifier: MIT
// Copyright (c) 2026 KaiserHomeLab
//
// A config.json that can't be used at the first start is kept, never overwritten: the real
// server in a child process, started on a broken file.
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-ops-damaged-'));
const file = path.join(dir, 'config.json');
// Cut short mid-key, as a full disk or a bad hand edit leaves it.
const BROKEN = '{"services": [{"kind": "sonarr", "apiKey": "abc123secret';
const PORT = 20000 + Math.floor(Math.random() * 20000);
const base = `http://127.0.0.1:${PORT}`;
let child;
let log = '';

before(async () => {
  fs.writeFileSync(file, BROKEN);
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), CONFIG: file, DEMO: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (/** @type {Buffer} */ d) => (log += d));
  child.stderr.on('data', (/** @type {Buffer} */ d) => (log += d));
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

/** @param {string} p @param {unknown} [body] */
const post = (p, body) =>
  fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });

test('damaged config.json: moved aside intact, Settings told, and nothing saved until the Owner confirms', async () => {
  const aside = fs.readdirSync(dir).filter(f => f.startsWith('config.json.corrupt-'));
  assert.equal(aside.length, 1, 'kept as config.json.corrupt-<time>');
  assert.equal(fs.readFileSync(path.join(dir, aside[0]), 'utf8'), BROKEN, 'byte for byte');
  assert.ok(!fs.existsSync(file));

  const info = await (await fetch(`${base}/api/settings/config-damaged`)).text();
  assert.equal(JSON.parse(info).damaged.file, aside[0]);
  assert.ok(!info.includes('abc123') && !info.includes('JSON'), 'never the parse error, which can quote the file');

  const code = [...log.matchAll(/Setup code: ([A-Z0-9]{4}-[A-Z0-9]{4})/g)].at(-1)?.[1];
  assert.ok(code, 'setup mode, as with no config');
  let r = await post('/api/settings/setup', { code, password: 'start-over-1' });
  assert.equal(r.status, 409, 'the first save is refused');
  assert.match((await r.json()).error, /Confirm the notice at the top of Settings/);
  assert.ok(!fs.existsSync(file), 'nothing written');

  assert.equal((await post('/api/settings/config-damaged/ack')).status, 200);
  assert.equal((await (await fetch(`${base}/api/settings/config-damaged`)).json()).damaged, null);
  r = await post('/api/settings/setup', { code, password: 'start-over-1' });
  assert.equal(r.status, 200, 'saving goes on once confirmed');
  assert.ok(fs.existsSync(file));
  assert.equal(fs.readFileSync(path.join(dir, aside[0]), 'utf8'), BROKEN, 'the old file is still there');
});

test('an unreadable config.json (not a parse error) is left where it is, and still not saved over', () => {
  const unreadable = fs.mkdtempSync(path.join(os.tmpdir(), 'media-ops-unreadable-'));
  const cfgPath = path.join(unreadable, 'config.json');
  fs.mkdirSync(cfgPath); // reading a folder fails like a permission problem would: an error with a code
  const script = `
    const config = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'config.js'))});
    config.load();
    let refused = false;
    try { config.update(c => c); } catch (e) { refused = e.code === 'CONFIG_DAMAGED'; }
    console.log(JSON.stringify({ refused, damaged: config.damagedInfo() }));`;
  const out = JSON.parse(
    execFileSync(process.execPath, ['-e', script], {
      env: { ...process.env, CONFIG: cfgPath },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString(),
  );
  assert.equal(out.refused, true);
  assert.equal(out.damaged.file, 'config.json', 'not moved');
  assert.ok(fs.statSync(cfgPath).isDirectory());
});

/** @param {string} script @param {string} cfgPath */
const runIn = (script, cfgPath) =>
  JSON.parse(
    execFileSync(process.execPath, ['-e', script], {
      env: { ...process.env, CONFIG: cfgPath },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim()
      .split('\n')
      .at(-1) ?? '', // the result is the last line (config.js logs too)
  );
const CONFIG_JS = JSON.stringify(path.join(__dirname, '..', 'lib', 'config.js'));

test('a good config.json put back while running ends the refusal by itself (no "Start over" needed)', () => {
  const where = fs.mkdtempSync(path.join(os.tmpdir(), 'media-ops-putback-'));
  const cfgPath = path.join(where, 'config.json');
  fs.writeFileSync(cfgPath, BROKEN);
  const script = `
    const fs = require('node:fs');
    const config = require(${CONFIG_JS});
    config.load();
    const before = !!config.damagedInfo();
    fs.writeFileSync(process.env.CONFIG, JSON.stringify({ openByChoice: true, refreshSeconds: 30 }));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100); // load() looks at the file once a second
    const cfg = config.load();
    let saved = true;
    try { config.update(c => ({ ...c, refreshSeconds: 20 })); } catch { saved = false; }
    console.log(JSON.stringify({ before, after: config.damagedInfo(), refresh: cfg.refreshSeconds, saved }));`;
  assert.deepEqual(runIn(script, cfgPath), { before: true, after: null, refresh: 30, saved: true });
});

test('reset-password on a broken config.json says so, exits 1 and leaves the file exactly as it was', () => {
  const where = fs.mkdtempSync(path.join(os.tmpdir(), 'media-ops-reset-broken-'));
  const cfgPath = path.join(where, 'config.json');
  fs.writeFileSync(cfgPath, BROKEN);
  let out = '';
  let status = 0;
  try {
    execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'reset-password.js')], {
      env: { ...process.env, CONFIG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    status = /** @type {any} */ (e).status;
    out = String(/** @type {any} */ (e).stderr);
  }
  assert.equal(status, 1);
  assert.match(out, /Could not read .*config\.json.*\n.*Nothing was changed/s);
  assert.deepEqual(fs.readdirSync(where), ['config.json'], 'not moved aside, nothing added');
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), BROKEN);
});
