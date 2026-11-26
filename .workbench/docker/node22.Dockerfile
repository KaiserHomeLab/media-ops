# SPDX-License-Identifier: MIT
# Copyright (c) 2026 KaiserHomeLab
#
# The Box's test image for Node 22 (Workbench release tests, .workbench/settings.json): the dev
# tools from src/package-lock.json in /srv/node_modules. The tests run with no network and the
# tree mounted read-only at /srv/src, so Node and npm find these by walking up from /srv/src/src.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
WORKDIR /srv
COPY src/package.json src/package-lock.json ./
RUN npm ci && npm cache clean --force
