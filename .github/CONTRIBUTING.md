# Contributing to Media Ops

Thanks for helping out! Bug reports, ideas and pull requests are all welcome. For security
problems, please use [private reporting](SECURITY.md) instead of a public issue.

## Getting started

You need Node.js 22 or newer. There's nothing to install for the app itself (it has no runtime
dependencies); `npm ci` only installs the development tools (ESLint and Prettier).

```bash
git clone https://github.com/KaiserHomeLab/media-ops.git
cd media-ops/src       # the app and its tools live in src/
npm ci
npm run demo          # http://localhost:8484 with made-up data, no apps needed
```

`npm start` runs it for real, with settings in `src/data/config.json`. To build the image, run
`docker build -f src/Dockerfile -t media-ops .` from the top of the repo.

## Before you open a pull request

```bash
npm run lint          # ESLint
npm run format        # Prettier (or format:check to only check)
npm run typecheck     # TypeScript's checker on the JavaScript
npm test              # unit and server tests
npm run test:browser  # the pages in headless Chromium (once: npx playwright install chromium)
```

Open pull requests against the `box/wip` branch, where work happens between releases; `main`
holds only released versions. CI runs the same checks on every pull request and every push to
`box/wip` or `main`, and `main` only accepts commits that pass them. Please add or update a test for any change in behaviour, and add user-visible changes to
`CHANGELOG.md` (at the top of the repo) under **Unreleased**.

Changed how a page looks? `npm run screenshots` retakes the README screenshots in
`docs/screenshots/` from demo mode.

## How the repo is laid out

The top level holds only what people installing Media Ops need (README, install guide,
compose file, Unraid template, changelog, license). Everything that builds the image is in
`src/`:

| Where (in `src/`) | What |
|---|---|
| `Dockerfile`, `root/` | The image: linuxserver.io's Alpine base plus the s6 start-up scripts |
| `server.js` | Routes requests and starts everything |
| `lib/poll.js` | Polls every app, builds the overview, runs the background monitor |
| `lib/collectors/` | One file per app (the *arr apps share `arr.js`); each returns `{ version, latency, data }` |
| `lib/kinds.js` | The Settings form for each app |
| `lib/settings-api.js`, `lib/dashboard-api.js` | The JSON API used by the two pages |
| `lib/auth.js`, `lib/web.js` | Login sessions and lockout; security headers, JSON and static files |
| `public/js/` | The dashboard, as native ES modules (no build step) |
| `public/settings.js` | The Settings page |
| `test/` | Tests (`node --test`), with fake app servers in `test/helpers.js` |

**Adding an app** touches a few places: a collector in `lib/collectors/` (exported from
`index.js`), its form in `lib/kinds.js`, a renderer in `public/js/`, demo data in
`lib/demo.js`, and a test in `test/collectors.test.js` using `fakeServer()`.

## Types

The code is plain JavaScript, checked by TypeScript (`npm run typecheck`) using JSDoc comments;
nothing is compiled. Shared shapes (a saved app, the config, request options) live in
`lib/types.d.ts`; use them like `/** @param {import('./types').Service} svc */`.

Everything is checked in strict mode, including `noImplicitAny`: every function parameter has a
JSDoc type. The server code (`server.js`, `lib/`, `bin/`) uses `tsconfig.json`; the browser
code (`public/js/`, `public/settings.js`) uses `public/tsconfig.json`, with its shared shapes
(`Overview`, `ServiceState`, `SettingsPayload`…) in `public/globals.d.ts`. Data from another
app's API is typed `any` honestly (its shape isn't ours to promise); read its lists through
`list()` (`lib/collectors/shared.js`, `public/js/util.js`), which also turns a missing list
into an empty one. In the browser, look elements up with `$()` (or `$form()`, `$input()` in
Settings): the ids are ours, so they're typed as always there.

## Rules that keep it safe

- **No runtime dependencies.** Node's standard library only; the browser loads only our own
  files.
- **Secrets never reach the browser.** Fields with `type: 'secret'` are stripped before
  anything is sent, and a saved key is only ever sent to the address it was saved for.
- **Escape everything from an app** before it goes into HTML: `esc()` for text, `n0()` or
  `num()` for numbers, `safeHref()` for links. The pages run under a strict Content Security
  Policy: no inline scripts or `on…=` handlers.
- **Validate anything from the browser** before it goes into an app's URL.
- **Don't follow redirects with a secret attached.**
- Every source file starts with the `SPDX-License-Identifier: MIT` header.

[SECURITY.md](SECURITY.md) explains these in more detail.

## Releasing

1. On `box/wip`, commit the release notes and the version bump: move the **Unreleased** notes in
   `CHANGELOG.md` under a new version heading (`## [1.16.0] - YYYY-MM-DD`, plus its link at the
   bottom) and set the same `version` in `src/package.json`. Installed copies learn about it from
   the GitHub release. New features bump the middle number, fixes the last one.
2. Push `box/wip` and wait until CI is green on that commit. Builds from `box/wip` are never
   published.
3. Fast-forward `main` to it and push; `main` accepts the push only when that exact commit has
   passed every required check, and it takes no merge commits or force-pushes:
   ```bash
   git checkout main && git pull --ff-only
   git merge --ff-only box/wip && git push origin main
   ```
4. Tag that commit (annotated) and push the tag:
   ```bash
   git tag -a v1.16.0 -m "Media Ops 1.16.0" && git push origin v1.16.0
   ```
5. CI checks the tag matches `src/package.json`, publishes `:1.16.0` and `:1.16` with a signed
   provenance attestation, and creates the GitHub release from the changelog notes.

## Commits and pull requests

- Keep each commit and each pull request to one change. Commits on `box/wip` reach `main`
  unchanged at the next release, so each one should build, pass the checks and read well on
  its own.
- Write the title as what the change does ("Show TrueNAS app updates"), and explain the why in
  the commit message or the pull request's description.
- Never put real API keys, tokens, IP addresses, server names or personal data in code, tests,
  fixtures or screenshots. Test fixtures use made-up values (`example.com`, documentation IP
  ranges like `198.51.100.x`).

By contributing, you agree that your contribution is licensed under the [MIT License](../LICENSE).
