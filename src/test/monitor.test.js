// SPDX-License-Identifier: MIT
// Copyright (c) 2026 KaiserHomeLab
//
// The background monitor keeps going when something it waits on never answers: a disk check on
// a dead network mount, or a whole round that hangs. /healthz then says so.
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { dir } = require('./helpers');
const config = require('../lib/config');
const { localDisks } = require('../lib/host');
const poll = require('../lib/poll');

// statfs on HUNG never answers, like a dead NFS or SMB mount. A real one holds a thread-pool
// request open, which keeps Node's event loop alive; the interval stands in for that.
const HUNG = '/mnt/dead-nfs';
const realStatfs = fs.promises.statfs;
let hungCalls = 0;
/** @type {NodeJS.Timeout[]} */
const held = [];
fs.promises.statfs = /** @type {any} */ (
  (/** @type {string} */ p, /** @type {any} */ o) => {
    if (p !== HUNG) return realStatfs(p, o);
    hungCalls++;
    held.push(setInterval(() => {}, 1000));
    return new Promise(() => {});
  }
);
after(() => {
  fs.promises.statfs = realStatfs;
  poll.stopMonitor();
  for (const h of held) clearInterval(h);
});
// Nothing that reaches out: no apps, no Docker, no update check.
config.save({ openByChoice: true, services: [], docker: { socket: '' }, checkUpdates: false, paths: [HUNG] });

test(
  'disks: a path whose statfs never answers is skipped after the time limit, and not asked again meanwhile',
  {
    timeout: 3000,
  },
  async () => {
    const t0 = Date.now();
    const disks = await localDisks([HUNG, dir], 100);
    assert.ok(Date.now() - t0 < 1000, 'answers within the limit');
    assert.deepEqual(
      disks.map(d => d.path),
      [dir],
      'the answering disk is still shown',
    );
    await localDisks([HUNG], 50);
    assert.equal(hungCalls, 1, 'a dead mount holds one thread, not one per poll');
  },
);

test(
  'monitor: a round that never finishes still schedules the next one, and /healthz turns unhealthy',
  {
    timeout: 3000,
  },
  async () => {
    const before = poll.monitor.lastTickAt;
    // The poll waits on the dead disk (5 s) longer than this round may take.
    await poll.monitorTick(100);
    assert.equal(poll.monitor.lastTickAt, before, 'a capped round does not count as finished');
    assert.ok(poll.monitor.nextAt > Date.now(), 'the next round is scheduled');
    poll.stopMonitor();
    assert.equal(poll.monitorHealthy(), true, 'fine right after start');
    assert.equal(poll.monitorHealthy(before + 5 * 10e3 + 1), false, 'stalled for 5 refresh intervals');
  },
);

test('monitor: a round that finishes counts, so /healthz is ok again', { timeout: 10000 }, async () => {
  config.update(c => ({ ...c, paths: [dir] }));
  poll.invalidate(); // drop the poll still waiting on the dead disk
  const before = Date.now();
  await poll.monitorTick();
  poll.stopMonitor();
  assert.ok(poll.monitor.lastTickAt >= before);
  assert.equal(poll.monitorHealthy(before + 5 * 10e3 - 1000), true);
});
