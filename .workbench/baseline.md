# Baseline: Full Trial 2026-11-26-1817 (commit 2e72096)

## Summary
Media Ops is in good health at 2e72096. The attack surface was reviewed in depth and every documented security invariant held: the dashboard-lock allow-list, setup code, hub token checks, unsubscribe signatures, the poster proxy, origin checks and secret handling all stood up. All 6 release tests passed (139/139 on Node 22 and 24, Playwright green), and the scanners report no vulnerabilities and no real secrets. The most important real defect is a resilience gap: one unbounded `statfs` on a hung network mount freezes the shared poll promise and permanently ends `monitorTick`, while `/healthz` keeps returning 200. The second is a lockout bypass under `TRUST_PROXY=1` behind non-Cloudflare proxies, because `CF-Connecting-IP` is trusted unconditionally. The remaining confirmed items are Low hardening issues; five findings were dismissed as false, already tested, or not defects.

## Verdict
CLEAN: 0 blocking; 2 Medium (F-1, F-2) and 6 Low (F-3 to F-8) confirmed; 5 dismissed. Fit to release; fix F-1 and F-2 in the next change.

## Rulings
| ID | Findings | Ruling | Severity | Location | What | Reasoning |
|---|---|---|---|---|---|---|
| F-1 | MNT-1, OPS-1 | Confirmed | Medium | src/lib/host.js:73 | Unbounded statfs hangs `polled()`'s shared pending promise; `monitorTick` never reschedules; `/healthz` constant 200 | Verified: no timeout in `localDisks`, `Promise.all` at poll.js:79-84, `cache.pending` reused, reschedule after try/catch at poll.js:165, server.js:150 constant ok; Skeptic conceded |
| F-2 | ATK-1 | Confirmed | Medium | src/lib/auth.js:66 | With TRUST_PROXY=1, a client-forged CF-Connecting-IP is preferred, so login and hub lockouts can be dodged behind nginx, Caddy or Traefik | Docs (install.md:248-254, README:279) tell any reverse-proxy user to set TRUST_PROXY=1 without warning that non-Cloudflare proxies must strip the header, so the documented setup is exposed |
| F-3 | ATK-2 | Confirmed | Low | src/lib/settings-api.js:101-104 | Check-then-act gap: parallel logins all pass `lockedOut` before failures are recorded | Verified: failure is noted only after `await checkPassword`; burst limited by CPU and libuv pool, weak-password risk only |
| F-4 | OPS-4 | Confirmed | Low | src/lib/history.js:30-39 | history.json is written without fsync; a corrupt file is overwritten on the next save | Verified write+rename with no fsync and load() starting fresh; disposable trend data, config unaffected |
| F-5 | TST-1 | Confirmed | Low | src/lib/hub/index.js:64 | Hub 20-wrong-token lockout (429) has no test | grep finds no hub 429/MAX_WRONG assertion; only the login lockout is tested (server.test.js:821) |
| F-6 | SUP-1 | Confirmed | Low | .github/dependabot.yml:1 | No cooldown; `.workbench/docker` tool images and compose file not covered | Verified: three ecosystems, no `cooldown`, no entries for /.workbench/docker or /; hardening only since PRs land on box/wip behind full CI |
| F-7 | SUP-2 | Needs human review | Low | docker-compose.yml:11 | Compose uses `:latest` for media-ops and the Docker-socket proxy | Fact verified (lines 11 and 51); whether to depart from the linuxserver `:latest` convention is the Owner's call |
| F-8 | SUP-3 | Confirmed | Low | src/Dockerfile:30-31 | Unpinned `apk add nodejs`; smoke test checks only >=22.13 | Real reproducibility gap; Persona's claim of an accepting Dockerfile comment is false, and major-version drift is overstated (Alpine stable branches hold the major) |
| F-9 | OPS-2 | Dismissed | | src/lib/config.js:66-73 | config.load() outside try in monitorTick | load() catches read/parse/normalize errors and mtime() has its own catch; no throw path; the `finally` reschedule is covered by F-1's fix |
| F-10 | OPS-3 | Dismissed | | src/server.js:175-179 | SIGTERM exits without server.close() or closing hub.db | history/config writes are atomic, sqlite WAL recovers; a request cut at `docker stop` is normal; no demonstrated harm |
| F-11 | MNT-2 | Dismissed | | src/lib/hub/newsletter.js:16 | esc() copied in three places | Copies are byte-identical today and the split is forced (classic script, ES module, server); duplication, not a defect |
| F-12 | TST-2 | Dismissed | | src/lib/hub/schedule.js:96 | Spring-forward digest skipped "and no test pins this" | False: hub-digests.test.js:85-86 asserts exactly this skip as intended behaviour; the Tester's fall-back reading was also wrong (06:30Z is the first 01:30, CDT) |
| F-13 | TST-3 | Dismissed | | src/test/server.test.js:39 | Fixed sleeps tied to the 1 s config reload may be flaky | Sleeps match the documented 1 s reload design; 139/139 passed on both Node versions; no observed failure |

## Reasoning on contested points
- **F-2 (ATK-1), Medium over the Skeptic's Low.** The Skeptic argued that the docs define the trust boundary. The docs actually tell every reverse-proxy user, not only Cloudflare users, to turn TRUST_PROXY on, and they warn only about direct exposure. Under the documented nginx/Caddy setup, the code's first branch accepts an attacker-controlled header. The flaw is reachable in a recommended configuration, so Medium stands.
- **F-1 (MNT-1, OPS-1)** were merged. OPS-1's `/healthz` point is folded into the fix rather than ruled separately.
- **F-9 (OPS-2) dismissed.** I read config.js:34-73. `mtime()` swallows stat errors, and the read, parse and `normalize` all run inside the try (a malformed `services` value throws inside it too). The Operator admitted not checking this.
- **F-12 (TST-2) dismissed against both sides.** The Skeptic mitigated to Info, but the finding's core claim ("no test pins this") is false: the existing test asserts the skip, with a comment saying it is intended. I re-ran the probe. From 2026-11-01T05:00Z it returns 06:30Z, which is 01:30 CDT, the first occurrence. Side note, not a filed Finding and not verified against `runDue`: from 06:31Z, `next()` returns 07:30Z (the second 01:30, CST), so a 01:xx digest might run twice on the fall-back night. A later Trial could check whether `runDue`'s `lastRun` bookkeeping prevents that.
- **F-8 (SUP-3).** The Skeptic leaned on the Persona's statement that a Dockerfile comment accepts the floating version. No such comment exists (Dockerfile lines 1-35 read). The finding stays as a Low confirmed gap, not "accepted by design".
- **F-7 (SUP-2)** goes to the Owner because `:latest` is the deliberate linuxserver-style convention, and changing it is a product choice rather than a code defect.
- **Rule compliance:** the Clerk reports no departures. The Tester's `node -e` probes were pure and wrote nothing. My own probes were read-only `node -e` calls of `schedule.next()`.

## Recommended fix order
1. `src/lib/host.js` `localDisks()`: race each `statfs` against about a 5 s timeout. In `src/lib/poll.js` `monitorTick()`: move the `setTimeout` reschedule into `finally` and record the last tick time. In `src/server.js:150`: return 503 from `/healthz` when the last tick is older than about 5 × refreshSeconds (F-1).
2. `src/lib/auth.js` `clientIp()`: honour `CF-Connecting-IP` only under an explicit Cloudflare opt-in (for example `TRUST_PROXY=cloudflare`), otherwise use the last XFF hop. In `src/lib/settings-api.js`: count attempts on entry or track in-flight attempts per IP so parallel bursts are capped. Update docs/install.md, README.md and .github/SECURITY.md, and add a test for the forged header (F-2, F-3). In the same change, add the hub 429 lockout test in `src/test/server.test.js` (F-5).
3. `src/lib/history.js`: fsync before rename, and move an unparseable file aside to `.corrupt` (F-4).
4. `.github/dependabot.yml`: add `cooldown` and entries for `/.workbench/docker` and `/`. In `src/Dockerfile`: pin the nodejs range, or have the CI smoke test assert major 22 or 24. In `docker-compose.yml`: apply the Owner's choice on F-7 (F-6, F-7, F-8).

## Known issues baseline
- F-1 (MNT-1, OPS-1): unbounded `statfs` in `localDisks` can hang polling and permanently stop `monitorTick`; `/healthz` stays 200.
- F-2 (ATK-1): TRUST_PROXY=1 trusts a client-supplied CF-Connecting-IP, so the login and hub lockouts can be bypassed behind non-Cloudflare proxies.
- F-3 (ATK-2): parallel login requests all pass `lockedOut` before failures are recorded.
- F-4 (OPS-4): history.json is saved without fsync; a corrupt file is silently replaced by an empty history.
- F-5 (TST-1): no test for the hub 20-wrong-token 429 lockout.
- F-6 (SUP-1): Dependabot has no cooldown and does not cover `.workbench/docker` or the compose file.
- F-7 (SUP-2): docker-compose.yml uses `:latest` for media-ops and the socket-proxy (Owner decision pending).
- F-8 (SUP-3): unpinned `apk add nodejs`; the smoke test checks only Node >=22.13.
