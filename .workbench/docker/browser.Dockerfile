# SPDX-License-Identifier: MIT
# Copyright (c) 2026 KaiserHomeLab
#
# The Box's browser-test image (Workbench release tests, .workbench/settings.json): Microsoft's
# Playwright image at the version src/package.json pins (its Chromium matches that package), with
# the dev tools from src/package-lock.json in /srv/node_modules. Bump both together.
FROM mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
WORKDIR /srv
COPY src/package.json src/package-lock.json ./
RUN npm ci && npm cache clean --force
