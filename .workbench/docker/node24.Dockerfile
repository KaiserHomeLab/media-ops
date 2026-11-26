# SPDX-License-Identifier: MIT
# Copyright (c) 2026 KaiserHomeLab
#
# The Box's test image for Node 24 (Workbench release tests, .workbench/settings.json): the dev
# tools from src/package-lock.json in /srv/node_modules. The tests run with no network and the
# tree mounted read-only at /srv/src, so Node and npm find these by walking up from /srv/src/src.
FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
WORKDIR /srv
COPY src/package.json src/package-lock.json ./
RUN npm ci && npm cache clean --force
