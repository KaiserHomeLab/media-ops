#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 KaiserHomeLab
'use strict';
// Removes the settings password. The running dashboard notices the change within a refresh.
//   Docker/Unraid:  reset-password   (from the container console)
//   Locally:        npm run reset-password
const config = require('../lib/config');

// Read only: a broken config.json is reported and left exactly as it is.
const { cfg, error } = config.inspect();
if (!cfg) {
  console.error(`Could not read ${config.FILE}: ${error}`);
  console.error('Nothing was changed. Fix the file (or restore a good copy) and run reset-password again.');
  process.exit(1);
}
if (!cfg.auth) {
  console.log('No settings password is set, so there is nothing to reset.');
  process.exit(0);
}
// Not "removed on purpose": Settings asks for a new one, with a setup code, next time it's opened.
config.update(c => ({ ...c, auth: null, openByChoice: false, dashboardAuth: false }));
console.log(`Settings password removed (${config.FILE}).`);
console.log('Open Settings in the dashboard to set a new one: press "Get a setup code" and read it');
console.log('from the container log (docker logs media-ops), or restart the container to print one.');
