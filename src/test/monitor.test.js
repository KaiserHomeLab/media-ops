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

// statfs on a HUNG path never answers, like a dead NFS or SMB mount; on SLOW it answers when
// the test says so. A real waiting statfs holds a thread-pool request open, which keeps Node's
// event loop alive; an interval stands in for that.
const HUNG = ['/mnt/dead-nfs', '/mnt/dead-smb', '/mnt/dead-third'];
const SLOW = '/mnt/slow-nfs';
const realStatfs = fs.promises.statfs;
/** @type {Record<string, number>} */
const calls = {};
/** @type {NodeJS.Timeout[]} */
const held = [];
let releaseSlow = () => {};
fs.promises.statfs = /** @type {any} */ (
  (/** @type {string} */ p, /** @type {any} */ o) => {
    calls[p] = (calls[p] || 0) + 1;
    if (HUNG.includes(p)) {
      held.push(setInterval(() => {}, 1000));
      return new Promise(() => {});
    }
    if (p === SLOW) {
      const hold = setInterval(() => {}, 1000);
      return new Promise(res => (releaseSlow = () => res(undefined))).then(() => {
        clearInterval(hold);
        return realStatfs(dir, o);
      });
    }
    return realStatfs(p, o);
  }
);
after(() => {
  fs.promises.statfs = realStatfs;
  poll.stopMonitor();
  releaseSlow();
  for (const h of held) clearInterval(h);
});
// Nothing that reaches out: no apps, no Docker, no update check.
config.save({ openByChoice: true, services: [], docker: { socket: '' }, checkUpdates: false, paths: [] });

test('disks: a dead mount waits out the limit once; after that it is skipped at once, with no new call', async () => {
  let t0 = Date.now();
  const disks = await localDisks([HUNG[0], dir], 300);
  assert.ok(Date.now() - t0 < 1000, 'answers within the limit');
  assert.deepEqual(
    disks.map(d => d.path),
    [dir],
    'the answering disk is still shown',
  );
  t0 = Date.now();
  await localDisks([HUNG[0]], 300);
  assert.ok(Date.now() - t0 < 100, `skipped at once the next time (${Date.now() - t0} ms)`);
  assert.equal(calls[HUNG[0]], 1, 'a dead mount holds one thread, not one per poll');
});

test('monitor: a round still running blocks the next one; when it finishes late, it counts', async () => {
  config.update(c => ({ ...c, paths: [SLOW] }));
  poll.invalidate();
  const before = poll.monitor.lastTickAt;
  // The poll waits on the slow disk (up to 5 s) longer than this round may take.
  await poll.monitorTick(100);
  assert.equal(poll.monitor.lastTickAt, before, 'a capped round does not count as finished yet');
  assert.ok(poll.monitor.nextAt > Date.now(), 'the next try is scheduled');
  const running = poll.monitor.round;
  assert.ok(running, 'the round is still running');
  poll.stopMonitor();
  assert.equal(poll.monitorHealthy(before + 5 * 10e3 + 1), false, 'stalled for 5 refresh intervals: unhealthy');

  const t0 = Date.now();
  await poll.monitorTick(100);
  poll.stopMonitor();
  assert.ok(Date.now() - t0 < 50, 'the next try returns at once');
  assert.equal(poll.monitor.round, running, 'no second round was started');
  assert.equal(calls[SLOW], 1);

  releaseSlow(); // the abandoned round finishes late
  await running;
  assert.ok(poll.monitor.lastTickAt > before, 'a round that finishes late still counts');
  assert.equal(poll.monitor.round, null);
  assert.equal(poll.monitorHealthy(), true);
});

test('monitor: a round that finishes counts, so /healthz is ok again', { timeout: 10000 }, async () => {
  config.update(c => ({ ...c, paths: [dir] }));
  poll.invalidate();
  const before = Date.now();
  await poll.monitorTick();
  poll.stopMonitor();
  assert.ok(poll.monitor.lastTickAt >= before);
  assert.equal(poll.monitorHealthy(before + 5 * 10e3 - 1000), true);
});

// Last: it leaves two calls stuck.
test('disks: at most two dead mounts are waited on; others are not asked and show their last reading', async () => {
  await localDisks([HUNG[1]], 50); // a second one gets stuck
  const t0 = Date.now();
  const disks = await localDisks([HUNG[2], dir], 300);
  assert.ok(Date.now() - t0 < 100, 'nothing new to wait on');
  assert.equal(calls[HUNG[2]] ?? 0, 0, 'no third thread is tied up');
  assert.deepEqual(
    disks.map(d => d.path),
    [dir],
    'an answering disk keeps its last reading',
  );
});
