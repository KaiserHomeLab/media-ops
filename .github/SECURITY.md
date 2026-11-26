# Security

## Reporting a vulnerability

Please **don't open a public issue** for security problems. Use GitHub's private
reporting instead: **Security → Report a vulnerability** on this repository. I'll reply
there as soon as I can.

## How Media Ops handles your secrets

- API keys and tokens are stored in `/config/config.json` (permissions `0600`) on your
  server, and are never sent back to the browser. The Settings form only shows that one is saved.
- The Settings password is stored as a salted scrypt hash. Sessions live in memory only. Ten
  wrong passwords (or reset or setup codes, or reset-code requests) from one address lock it out
  for 15 minutes; this also covers the "current password" on the change-password form. Guesses
  still being checked count toward the ten, so many sent at once get no more tries. Behind a
  reverse proxy, set `TRUST_PROXY=1` so the address is the visitor's (the last `X-Forwarded-For`
  hop, the one the proxy adds) rather than the proxy's; behind Cloudflare, `TRUST_PROXY=cloudflare`
  uses `CF-Connecting-IP` instead. `CF-Connecting-IP` is never used with `TRUST_PROXY=1`, because
  other proxies pass on whatever a client puts there. It's off by default because without a proxy
  anyone could send those headers.
- Until a password is set, Settings and every action on an app are refused, except setting the
  first password, which needs a one-time setup code from the container log or the config
  folder, so nobody else on the network can claim it first. Running without a password is
  still possible, but only by removing it on purpose.
- A saved API key or token is only ever sent to the address it was saved for. Changing an app's
  address (or a notification server) requires entering the key again, so nobody who can edit
  settings can redirect a stored key to their own server.
- Password reset needs a one-time code written to the container log and the config folder,
  so only someone with access to the server can reset it.
- Requests that change anything are rejected if they come from another website (Origin and
  Sec-Fetch-Site checks; the session cookie is also SameSite=Strict, and Secure behind https).
- Every page is sent with a strict Content Security Policy (no inline or third-party scripts, no
  injected `<style>` elements), `frame-ancestors 'none'` against clickjacking, `nosniff`,
  `no-referrer`, and `Cross-Origin-Resource-Policy: same-origin` so other sites can't embed
  its responses. Values coming from
  your apps (titles, versions, log lines) are escaped before they're shown, and only http(s)
  links are ever made clickable.
- Actions that change something inside an app (clear its log, stop a stream, retry or replace
  a download) need the settings login when a password is set. Re-check only reads, so it's open,
  but limited to once per 15 seconds per app. IDs sent from the browser must be whole numbers
  before they go into an app's address.
- The public status page (`/status`) is off until you turn it on. It's reachable without a
  login, even when the dashboard needs one, so it only ever shows the apps you pick, by the
  name you gave them, whether each is up, and its uptime: no addresses, versions, errors or
  other data from the apps. It reads the last background check instead of starting one, so
  opening it a lot can't make Media Ops poll your apps more often.
- Fixing stuck downloads automatically is the only thing Media Ops changes in your apps on its
  own, and it's off until you turn it on. It uses the same two actions as the dashboard buttons
  (re-check downloads; remove, blocklist and search again), at most 3 removals per app per hour.
- A logo uploaded under Settings → Appearance must be a PNG, JPEG or WebP (checked by its
  bytes, not its name; SVG is refused because it can carry script), at most 256 KB. It's
  served with the type its bytes prove, never one read from `config.json`.
- Prometheus metrics (`/metrics`) are off until you turn them on, then need the token Settings
  creates (`Authorization: Bearer …`, compared in constant time). The token is shown once, when
  it's made; a new one replaces it. The metrics are counts and timings only: app names you gave,
  no addresses, keys, viewer names or log text. Like the status page, they read the last
  background check and never start one.
- Notification Hub webhooks (`/api/hub/in/…`) answer 404 until the hub is turned on. Each
  source has its own token, shown once when it's made; only a SHA-256 hash of it is stored, and
  it's compared in constant time. The path needs no session and has no same-origin check (the
  callers are apps, not browsers), so the token is what protects it, including when Media Ops is
  published through a tunnel or reverse proxy. 20 wrong tokens from one address in 15 minutes
  and that address waits out the window, apart from the Settings login lockout. Payloads are kept
  in `/config/hub.db` (permissions `0600`); the raw payload, which can name a requester, is
  deleted after 7 days and events after 90. Raw payloads are never sent to the browser.
- **Set it up for me** (Notification Hub → Connect apps) is the one time the hub changes another
  app: only when you press it, it uses that app's saved API key (sent only to the app's own saved
  address, as always) to add or update a "Media Ops" webhook, after the app's own test message
  succeeds. The request must carry the source's token just shown to you, checked against its
  stored hash, and the address must be a bare `http(s)://host:port`, so it can only ever point an
  app at that source. Seerr's single webhook is never replaced without confirmation. Detecting a
  shared Docker network reads the container list Media Ops already uses; nothing is changed.
- Newsletter unsubscribe links (`/hub/unsubscribe`) are signed per digest and address with an
  HMAC key that's made on the server, kept in `config.json` and never sent to a browser, so a
  link can't be changed to unsubscribe someone else. Opening a link only asks; the address is
  removed by the page's button (or a mail app's one-click unsubscribe, a POST). Like webhooks,
  the path needs no login: the signature is the permission. Each newsletter address gets its
  own message, so no recipient sees another's address.
- Plex posters are fetched by the server (so the Plex token never reaches the browser), with
  redirects refused so the token can't be bounced to another host.
- Notification secrets (webhook URLs, bot tokens, keys, email passwords) are stored like API
  keys: in `config.json`, never sent back to the browser. Messages go only to the destinations
  you add. When a send fails, every saved secret is blanked out of the error before it's shown
  in Settings or written to the log (a Telegram bot token or a Discord webhook's token is part
  of the address the error names).
- Email: the password is only sent over an encrypted connection (port 465, or STARTTLS), and
  the mail server's certificate is always checked. A server that doesn't offer encryption only
  works without a login. Addresses are checked so a saved address can't add extra headers.
- The stream map looks up remote viewers' IP addresses with Plex's own GeoIP service
  (plex.tv, authenticated with your Plex token; the same service Tautulli uses). No other
  third party receives them. Only city-level locations reach the browser, never the IPs.
  Jellyfin and Emby viewers aren't looked up at all (plex.tv would be a third party to them),
  and their IPs are removed the same way.
  You can turn the map off under Settings → General.
- **Backups** downloaded from Settings contain your API keys and the password hash, so they can
  only be downloaded once a settings password is set. Store them like a password manager export.
  A restore runs every app and destination through the same checks as the Settings forms, drops
  unknown settings, and keeps the current password if the backup has none.
- The dashboard view is open on your LAN by default. Turn on **Settings → Security → Also require
  the password to view the dashboard** before exposing it more widely, or put it behind your
  reverse proxy's login (Authelia, Authentik, etc.).
- **Update check**: every 6 hours Media Ops asks GitHub (`api.github.com`) for its latest
  release to see if a newer version is out. It's a plain download; nothing
  about your server is sent. Turn it off under Settings → General.
- Diagnostics reports are redacted (keys, tokens, IPs, emails and usernames removed) so they can
  be shared. Secret-looking query parameters (any name with key, token, pass, auth or secret in
  it, such as a private tracker's `passkey`) and long passkey-like segments in URL paths are
  blanked inside every value, also URL-encoded inside a magnet link; a torrent's `tracker` and
  `magnet_uri` are removed whole.
- Without the dashboard login, don't expose port 8484 to the internet unless a reverse proxy in
  front of it adds authentication.
- **TrueNAS** is always reached over `wss://` (TrueNAS revokes API keys sent over plain http).
  TrueNAS ships with a self-signed certificate, so Media Ops trusts it on first use and remembers
  its fingerprint (`known-certs.json`); if the certificate later changes, the connection is
  refused before the key is sent. Testing or saving TrueNAS in Settings trusts a replaced
  certificate. Give Media Ops a user with the read-only administrator role.
- Mounting the Docker socket gives the container root-equivalent access to the host (`:ro`
  doesn't limit the API). Media Ops only reads the container list, so the example Compose files
  run a read-only socket proxy (`CONTAINERS=1`, `POST=0`) and point Media Ops at it with
  `DOCKER_HOST`; the Unraid template no longer maps the socket by default. That proxy still
  answers every read-only request about containers, including inspect (environment variables,
  mounts), to whatever can reach it, so it has no published port; it refuses changes, exec,
  logs and file downloads. Diagnostics, which
  calls every app, is a POST, so another website can't start it through your browser.
- Replies from apps are capped (128 MB per reply, 64 MB per TrueNAS message, 5 MB per poster),
  so a misbehaving app can't exhaust memory. Settings writes are capped at 64 KB (2 MB for a
  restore), and a client gets 30 seconds to send a request.
- Discord messages can't ping `@everyone`, and Telegram messages are sent as plain text (no
  links or formatting), even when they quote an app's log line.
- The image is built by GitHub Actions pinned to exact commits, so a moved tag can't change
  what runs with the publishing token. It's only published after lint, every test and a smoke
  test pass, only from `main` or a version tag, and `main` only accepts commits that have passed
  those checks.
- Each published image carries build provenance (how and from which commit it was built) and an
  SBOM (every package inside). To see them:
  `docker buildx imagetools inspect ghcr.io/kaiserhomelab/media-ops:latest --format '{{ json .Provenance }}'`
  (or `.SBOM`).
- Every published image also has a signed attestation (Sigstore, via GitHub) tying it to the
  exact commit and workflow run that built it. Check one with
  `gh attestation verify oci://ghcr.io/kaiserhomelab/media-ops:latest -R KaiserHomeLab/media-ops`.
- The base image is pinned to an exact digest. Dependabot opens weekly pull requests for newer
  base images, GitHub Actions and the development tools, and CodeQL scans every change for
  security problems.
