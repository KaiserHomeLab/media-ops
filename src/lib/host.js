// SPDX-License-Identifier: MIT
// Copyright (c) 2026 KaiserHomeLab
//
// The machine Media Ops runs on: CPU, memory, load and uptime for the Host panel, local disk
// space, the Docker container list, and which platform it is (lib/platform.js).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const { join, req: httpReq, unixGet } = require('./http');
const { platform } = require('./platform');

let lastCpu = os.cpus();
// CPU % since the previous call. os.cpus() only gives cumulative tick counters, so
// we diff against the last sample.
function cpuPercent() {
  const now = os.cpus();
  let idle = 0,
    total = 0;
  now.forEach((c, i) => {
    const prev = lastCpu[i]?.times || c.times;
    for (const k of /** @type {(keyof typeof c.times)[]} */ (Object.keys(c.times))) total += c.times[k] - prev[k];
    idle += c.times.idle - prev.idle;
  });
  lastCpu = now;
  return total ? Math.round((1 - idle / total) * 100) : null;
}

// Which NAS the container is running on, so Settings can suggest adding it (lib/platform.js).
function hostOs() {
  const { id } = platform();
  return id === 'unraid' || id === 'truenas' ? id : null;
}

// The most common setup mistake: inside a container, localhost is the container itself.
/** @param {string} url */
function loopbackNote(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return '';
  }
  if (!/^(localhost|127(\.\d+){3}|\[::1\])$/i.test(host)) return '';
  return ` Note: inside the Media Ops container, ${host} means the container itself, not your server. Use the server's network IP${platform().vm ? ', or host.docker.internal for an app installed on this computer' : ''}.`;
}

// Stats for the machine this runs on. Inside a container, CPU, RAM, load and uptime are the
// host's (Linux doesn't virtualise them), but the hostname isn't, hence HOST_NAME.
function hostStats() {
  return {
    hostname: process.env.HOST_NAME || os.hostname(),
    platform: `${os.type()} ${os.release()}`,
    system: platform().label,
    vm: platform().vm, // Docker Desktop: CPU, memory and uptime are its VM's, not the computer's
    os: hostOs(),
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model?.trim(),
    cpu: cpuPercent(),
    load: os.loadavg(),
    memTotal: os.totalmem(),
    memUsed: os.totalmem() - os.freemem(),
    uptime: os.uptime(),
    node: process.version,
  };
}

// Free/total space for the paths listed under Settings → Disks (as seen inside the container).
// A dead NFS or SMB mount can leave statfs waiting for good, and each waiting call holds one of
// Node's 4 pool threads (shared with password checks, DNS and file access). So:
// - each path gets `limitMs`; one that hasn't answered by then is "stuck" and is skipped at once
//   (no new call, no new wait) until its one call returns;
// - at most MAX_STUCK calls may be stuck: while that many are, no new statfs is started for any
//   path, and the others show their last reading, so dead mounts never hold more than 2 threads.
const MAX_STUCK = 2;
/** @type {Map<string, { call: Promise<import('node:fs').StatsFs>, stuck: boolean }>} */
const statfsPending = new Map();
/** @type {Map<string, { path: string, total: number, free: number }>} */
const lastGood = new Map();
const warnedFull = new Set(); // paths already logged as not checked, until a stuck call returns
const stuckCount = () => [...statfsPending.values()].filter(x => x.stuck).length;
/** @param {string} p */
function startStatfs(p) {
  const call = fs.promises.statfs(p);
  const pending = { call, stuck: false };
  statfsPending.set(p, pending);
  const done = () => {
    statfsPending.delete(p);
    if (pending.stuck) warnedFull.clear();
  };
  call.then(done, done);
  return pending;
}
/** @param {string[]} [paths] @param {number} [limitMs] */
async function localDisks(paths = [], limitMs = 5000) {
  const one = async (/** @type {string} */ p) => {
    let pending = statfsPending.get(p);
    if (pending?.stuck) return null; // still waiting on its one call: skipped at once
    if (!pending) {
      if (stuckCount() >= MAX_STUCK) {
        if (!warnedFull.has(p)) {
          warnedFull.add(p);
          console.error(`Disk ${p} not checked: ${MAX_STUCK} disks aren't answering; showing its last reading.`);
        }
        return lastGood.get(p) ?? null;
      }
      pending = startStatfs(p);
    }
    let timer;
    try {
      const timeout = new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error('timeout')), limitMs).unref();
      });
      const s = await Promise.race([pending.call, timeout]);
      const disk = { path: p, total: s.blocks * s.bsize, free: s.bavail * s.bsize };
      lastGood.set(p, disk);
      return disk;
    } catch (e) {
      if (/** @type {Error} */ (e).message === 'timeout' && !pending.stuck) {
        pending.stuck = true; // said once per stuck call, not at every poll
        console.error(
          `Disk ${p} didn't answer within ${limitMs / 1000} s (a dead network mount?); skipped until it does.`,
        );
      }
      return null; // path not mounted / not visible / not answering
    } finally {
      clearTimeout(timer);
    }
  };
  return (await Promise.all(paths.map(one))).filter(d => d !== null);
}

// Container list from the Docker Engine API: a mounted unix socket, or (safer) the URL of a
// read-only socket proxy such as tecnativa/docker-socket-proxy. Read-only: one GET.
// Docker's container list as it answers it, or null when Docker isn't set up (no socket
// configured, or not mounted). Throws when Docker is set up but doesn't answer.
const DEFAULT_SOCKET = '/var/run/docker.sock';
// Where Docker is: the address under Settings → General, or DOCKER_HOST (how the example compose
// file points at its read-only socket proxy: tcp://socket-proxy:2375) while that address is
// still the default. An address set in Settings, or none (Docker off), always wins.
/** @param {{ socket?: string } | undefined} cfg */
function dockerAddress(cfg) {
  const env = String(process.env.DOCKER_HOST || '').trim();
  const set = cfg?.socket;
  if (env && (set === undefined || set === DEFAULT_SOCKET)) return env.replace(/^tcp:\/\//i, 'http://');
  return set ?? DEFAULT_SOCKET;
}

/** @param {{ socket?: string } | undefined} cfg @returns {Promise<any[] | null>} */
async function listContainers(cfg) {
  const where = dockerAddress(cfg);
  if (!where) return null;
  const viaProxy = /^https?:\/\//i.test(where);
  if (!viaProxy && !fs.existsSync(where)) return null; // socket not mounted — just hide the panel
  const list = viaProxy
    ? await httpReq(join(where, '/containers/json?all=1'), { timeout: 4000 })
    : await unixGet(where, '/containers/json?all=1');
  return Array.isArray(list) ? list : [];
}

/** @param {{ socket?: string } | undefined} cfg */
async function dockerContainers(cfg) {
  try {
    const list = await listContainers(cfg);
    if (!list) return null;
    return list
      .map(c => ({
        name: (c.Names?.[0] || c.Id).replace(/^\//, ''),
        image: c.Image,
        state: c.State,
        status: c.Status,
        health: /\((healthy|unhealthy|health: starting)\)/.exec(c.Status)?.[1] || null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (e) {
    return { error: e.message };
  }
}

module.exports = { hostOs, hostStats, loopbackNote, localDisks, listContainers, dockerContainers, dockerAddress };
