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
