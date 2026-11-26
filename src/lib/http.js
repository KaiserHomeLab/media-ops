// SPDX-License-Identifier: MIT
// Copyright (c) 2026 KaiserHomeLab
//
// Small HTTP helpers shared by the collectors: JSON fetch with a timeout, GET over the
// Docker unix socket, timing, and a TTL cache for slow-changing data.
//
// Diagnostics: code run inside trace.run(store, fn) has every req() recorded into
// store.calls (redacted: no keys, tokens, viewer IPs or usernames) and bypasses the cache,
// so Settings → Diagnostics shows exactly what each app answered, live.
'use strict';
const http = require('node:http');
const { AsyncLocalStorage } = require('node:async_hooks');

const trace = new AsyncLocalStorage();
/** @param {string} base @param {string} p */
const join = (base, p) => base.replace(/\/+$/, '') + p;
// HTTP Basic auth header, or none when there's no username.
/** @param {string} [user] @param {string} [pass] @returns {Record<string, string>} */
const basicAuth = (user, pass) => {
  /** @type {Record<string, string>} */
  const h = {};
  if (user) h.Authorization = `Basic ${Buffer.from(`${user}:${pass || ''}`).toString('base64')}`;
  return h;
};

// ------------------------------------------------------------------ redaction (for diagnostics)
// Query parameters that carry secrets, by any name with key, token, pass, auth or secret in it:
// apikey, X-Plex-Token, password, and the passkeys private trackers put in announce URLs
// (passkey, pass_key, authkey, torrent_pass). Also URL-encoded inside another URL, as in a
// magnet link's tr= tracker. The name is matched as one token (at most 64 characters) and
// tested in the callback: a pattern with the keywords inside the name backtracks over long
// runs of letters, and these run over replies from apps (seconds of blocked server at 100 KB).
// A value stops at the next ? or ; too, so a parameter inside another one's value
// (url=http://t/?passkey=…) is still looked at.
const SECRET_WORD = /key|token|pass|auth|secret/i;
const PARAM = /([?&;])([\w.-]{1,64})=([^&#\s"'<>?;]*)/g;
const PARAM_ENCODED = /(%3F|%26|%3B)([\w.-]{1,64})%3D((?:(?!%26|%23|%3F|%3B)[^&\s"'<>])*)/gi;
/** @param {string} s */
const blankParams = s =>
  s
    .replace(PARAM, (m, sep, name) => (SECRET_WORD.test(name) ? `${sep}${name}=•••` : m))
    .replace(PARAM_ENCODED, (m, sep, name) => (SECRET_WORD.test(name) ? `${sep}${name}%3D•••` : m));
// Cut to `max` characters without leaving half a token at the end (half a passkey would no
// longer look like one).
/** @param {string} s @param {number} max */
function cut(s, max) {
  if (s.length <= max) return s;
  let i = max;
  while (i > 0 && /[\w.%-]/.test(s[i - 1])) i--;
  return `${s.slice(0, i)}…`;
}
// Blanks secrets inside any text: the parameters above, and a long run of letters and digits as
// a whole path segment of a URL (trackers that put the passkey there: /<passkey>/announce).
/** @param {string} s */
const scrubText = s =>
  blankParams(s)
    .replace(/https?:\/\/[^\s"'<>]+/gi, u => {
      const path = u.indexOf('/', u.indexOf('//') + 2);
      return path < 0 ? u : u.slice(0, path) + u.slice(path).replace(/\/[\w-]{24,}(?=[/?#]|$)/g, '/•••');
    })
    .replace(/%2F[\w-]{24,}(?=%2F|%3F|%23|&|$)/gi, '%2F•••'); // the same, URL-encoded (a magnet's tr=)
/** @param {string} url */
const redactUrl = url => {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}${blankParams(u.search)}`;
  } catch {
    return blankParams(String(url));
  }
};
// Keys whose values are secrets or personal: tokens, keys, IPs, emails, people's names, and a
// torrent's tracker and magnet link (they carry the private tracker's passkey).
const SECRET_KEY =
  /(key|token|password|secret|cookie|auth|email|address|endpoint|device_?(id|name)|ip$|^ip|username|friendly_?name|^user$|displayname|plexusername|serial|voter|^note$|tracker|magnet)/i;
/** @param {unknown} v @param {number} [depth] @returns {unknown} */
function redactValue(v, depth = 0) {
  if (Array.isArray(v))
    return v
      .slice(0, 5)
      .map(x => redactValue(x, depth + 1))
      .concat(v.length > 5 ? [`… ${v.length - 5} more`] : []);
  if (v && typeof v === 'object') {
    if (depth > 6) return '…';
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      // Plex puts the viewer in a `User` object; drop it whole.
      out[k] = SECRET_KEY.test(k) || k === 'User' ? '•••' : redactValue(x, depth + 1);
    }
    return out;
  }
  // A URL under an ordinary key (a "url", a "comment"). The sample keeps 3000 characters in all.
  return typeof v === 'string' ? scrubText(cut(v, 4000)) : v;
}
const SECRET_ATTR = /token|key|address|email|username/i;
/** @param {string} text */
function sampleOf(text) {
  try {
    return JSON.stringify(redactValue(JSON.parse(text)), null, 2).slice(0, 3000);
  } catch {
    // XML (Plex, plex.tv) or plain text: blank out attribute values that look secret. Only the
    // start is scrubbed (1500 characters are kept), and the attribute name is one token too.
    return scrubText(cut(String(text), 8000))
      .replace(/\b(\w{1,64})="[^"]*"/g, (m, name) => (SECRET_ATTR.test(name) ? `${name}="•••"` : m))
      .slice(0, 1500);
  }
}

// ------------------------------------------------------------------ requests
// Biggest reply accepted from an app. A large Radarr's movie list is ~13 MB; anything past
// this is refused instead of being buffered into memory.
const MAX_REPLY = 128 * 1024 * 1024;
/** @param {Response} res */
async function readText(res) {
  if (Number(res.headers.get('content-length')) > MAX_REPLY) {
    res.body?.cancel();
    throw new Error('Reply too large');
  }
  if (!res.body) return '';
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_REPLY) throw new Error('Reply too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

// fetch with a timeout, returning parsed JSON (or text, or the raw Response).
// Redirects aren't followed: an app bouncing us to its login page means a wrong URL or
// key, and should show up as an error, not as a successful HTML response.
/**
 * @param {string} url
 * @param {import('./types').ReqOptions} [options]
 * @returns {Promise<any>}
 */
async function req(url, { headers = {}, timeout = 8000, method = 'GET', body, as = 'json' } = {}) {
  const store = trace.getStore();
  const t0 = performance.now();
  const call = store && { method, url: redactUrl(url) };
  if (call) store.calls.push(call);
  try {
    const res = await fetch(url, {
      method,
      body,
      headers: { Accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(timeout),
      redirect: 'manual',
    });
    if (call) Object.assign(call, { status: res.status, ms: Math.round(performance.now() - t0) });
    if (as === 'response') return res;
    const text = await readText(res);
    if (call) Object.assign(call, { bytes: text.length, sample: sampleOf(text) });
    // `reply` lets a caller react to a specific answer (Transmission's 409 session handshake).
    if (!res.ok)
      throw Object.assign(new Error(`HTTP ${res.status} on ${new URL(url).pathname}`), {
        reply: { status: res.status, headers: res.headers },
      });
    if (as === 'text') return text;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Non-JSON reply from ${new URL(url).pathname}`);
    }
  } catch (e) {
    if (call)
      Object.assign(call, { ms: call.ms ?? Math.round(performance.now() - t0), error: e.cause?.code || e.message });
    throw e;
  }
}

// GET over a unix socket (Docker Engine API).
/** @param {string} socketPath @param {string} path @param {number} [timeout] @returns {Promise<any>} */
function unixGet(socketPath, path, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const r = http.get({ socketPath, path, timeout }, res => {
      let data = '';
      res.on('data', c => {
        data += c;
        if (data.length > MAX_REPLY) r.destroy(new Error('Docker reply too large'));
      });
      res.on('end', () => {
        if ((res.statusCode ?? 0) >= 400) return reject(new Error(`Docker HTTP ${res.statusCode}`));
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    });
    r.on('timeout', () => r.destroy(new Error('Docker socket timeout')));
    r.on('error', reject);
  });
}

// Run fn and return [result, milliseconds]; used for the latency shown on each service.
/** @template T @param {() => Promise<T> | T} fn @returns {Promise<[T, number]>} */
async function timed(fn) {
  const t = performance.now();
  const r = await fn();
  return [r, Math.round(performance.now() - t)];
}

// Tiny TTL memo so slow, rarely-changing calls (library counts) don't run every poll.
// Skipped during a diagnostics run, which should always show live answers.
const memo = new Map();
/** @template T @param {string} key @param {number} ttlMs @param {() => Promise<T>} fn @returns {Promise<T>} */
async function cached(key, ttlMs, fn) {
  if (trace.getStore()) return fn();
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  memo.set(key, { at: Date.now(), value });
  return value;
}

// For slow extras (a month of import history, Tautulli's watch history, update checks): never
// make a poll wait. Returns the last value (null the first time) and refreshes in the
// background when it's older than ttlMs. A failed refresh keeps the old value and retries in
// 5 minutes. During a diagnostics run it waits, so the report shows the real call.
const refreshing = new Map();
/** @template T @param {string} key @param {number} ttlMs @param {() => Promise<T>} fn @returns {Promise<T | null>} */
async function background(key, ttlMs, fn) {
  if (trace.getStore()) return fn();
  const hit = memo.get(key);
  if ((!hit || Date.now() - hit.at >= ttlMs) && !refreshing.has(key)) {
    const p = fn()
      .then(value => memo.set(key, { at: Date.now(), value }))
      .catch(() => memo.set(key, { at: Date.now() - ttlMs + 5 * 60e3, value: hit?.value ?? null }))
      .finally(() => refreshing.delete(key));
    refreshing.set(key, p);
  }
  return hit ? hit.value : null;
}

// Settings changed (new URL/key): drop everything cached so the next poll is fresh.
const clearCache = () => memo.clear();

module.exports = {
  join,
  basicAuth,
  req,
  readText,
  unixGet,
  timed,
  cached,
  background,
  clearCache,
  trace,
  redactValue,
  sampleOf,
};
