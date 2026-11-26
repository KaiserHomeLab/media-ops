// SPDX-License-Identifier: MIT
// Copyright (c) 2026 KaiserHomeLab
//
// The repo's own update and pinning rules: what Dependabot watches and how long it waits.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const top = path.join(__dirname, '..', '..');
const read = (/** @type {string} */ p) => fs.readFileSync(path.join(top, p), 'utf8');

test('dependabot: every ecosystem waits 14 days; the tool images and the compose file are watched', () => {
  const yml = read('.github/dependabot.yml');
  // One block per "- package-ecosystem:" entry.
  const entries = yml.split(/\n {2}- package-ecosystem: /).slice(1);
  assert.ok(entries.length >= 5, `${entries.length} entries`);
  for (const e of entries) assert.match(e, /\n {4}cooldown:\n {6}default-days: 14\n/, e.split('\n')[0]);
  assert.ok(
    entries.some(e => /^docker\n {4}directory: \/\.workbench\/docker\n/.test(e)),
    'the release tests’ tool images',
  );
  assert.ok(
    entries.some(e => /^docker-compose\n {4}directory: \/\n/.test(e)),
    'the example compose file',
  );
  for (const e of entries) assert.match(e, /\n {4}target-branch: box\/wip\n/, 'PRs go to box/wip');
});

test('socket proxy: pinned to one version and digest everywhere it is shown; Media Ops stays on :latest', () => {
  const files = ['docker-compose.yml', 'docs/truenas-compose.yml', 'docs/install.md'];
  const pins = files.map(f => {
    const text = read(f);
    assert.doesNotMatch(text, /socket-proxy:latest/, f);
    const found = [...text.matchAll(/lscr\.io\/linuxserver\/socket-proxy(\S*)/g)].map(m => m[1]);
    assert.ok(found.length >= 1, f);
    for (const pin of found) assert.match(pin, /^:[\w.-]+@sha256:[0-9a-f]{64}$/, f);
    return found[0];
  });
  assert.equal(new Set(pins).size, 1, `one pin: ${pins.join(' / ')}`);
  for (const f of ['docker-compose.yml', 'docs/truenas-compose.yml'])
    assert.match(read(f), /image: ghcr\.io\/kaiserhomelab\/media-ops:latest\n/, f);
});

test('image: Node from Alpine is held to a major version the CI test matrix runs', () => {
  const major = /apk add[^&]*\bnodejs~(\d+)\b/.exec(read('src/Dockerfile'))?.[1];
  assert.ok(major, 'nodejs is pinned to a major version (nodejs~N)');
  const matrix = /\n\s+node: \[([^\]]+)\]/.exec(read('.github/workflows/docker.yml'))?.[1] ?? '';
  assert.ok(
    matrix
      .split(',')
      .map(s => s.trim())
      .includes(major),
    `Node ${major} is in the test matrix [${matrix}]`,
  );
});

test('socket proxy docs: never "only lists containers"; they say it also shows environment variables', () => {
  // CONTAINERS=1 allows every GET under /containers, inspect (with Env) included.
  const files = [
    'README.md',
    'docs/install.md',
    'docker-compose.yml',
    'docs/truenas-compose.yml',
    '.github/SECURITY.md',
    'unraid-template.xml',
  ];
  for (const f of files) {
    const text = read(f).replace(/\s+/g, ' ');
    assert.doesNotMatch(text, /only (list|answers?)s? "?list containers|can only list containers/i, f);
    assert.match(text, /environment variables/i, `${f} says what else the proxy shows`);
  }
});
