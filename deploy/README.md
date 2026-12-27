# Deploying iqOS to the Netcup VDS (/opt/, Docker, Caddy, iqos.rogan.live)

## 1. Get the code onto the server

```bash
cd /opt
git clone <your-repo-url> iqos
cd iqos
```

## 2. Configure environment

```bash
cp .env.example .env
# edit .env: enable/point at whichever LLM provider you use (ZAI/Anthropic/etc)
```

`docker-compose.yml` reads these same variable names from `.env` automatically
via `${VAR:-default}` interpolation - `docker compose` picks up a `.env` file
in the same directory with no extra flags.

## 3. Join (or create) the shared Caddy network

Find the network your existing Caddy container is on:

```bash
docker inspect <your-caddy-container-name> --format '{{json .NetworkSettings.Networks}}'
```

If it's not already an explicitly-named external network, create one and
attach Caddy to it (or just note the existing network name and put that name
in `docker-compose.yml`'s `caddy:` network block here instead of the
placeholder).

## 4. Build and start

```bash
docker compose up -d --build
docker compose logs -f iqos-kernel   # confirm "kernel listening on :47312 (compose KERNEL_PORT; host-mode keeps the classic :3030)"
docker compose logs -f iqos-web      # confirm Next.js boot, no /api/kernel 502 loops
```

## 5. Wire up Caddy

Add the block in `deploy/Caddyfile.snippet` to your existing Caddy
container's Caddyfile, then reload it:

```bash
docker exec <your-caddy-container-name> caddy reload --config /etc/caddy/Caddyfile
```

## 6. Cloudflare DNS

Add an `A` record: `iqos` -> this server's public IP, in the `rogan.live`
zone. Match the proxy status (orange/grey cloud) you use for your other
subdomains on this same box.

## 7. Verify before going live

- Visit `https://iqos.rogan.live` - OS shell should load, market watch/chart
  should populate (confirms the web container is reaching the kernel
  container over the internal Docker network, not localhost).
- Check `/api/kernel` returns `{ok:true,kernel:"running"}` - if it 502s,
  the kernel container isn't up yet or `KERNEL_URL` is wrong.
- **Keep IQ Option credentials in paper/practice mode** on this deployment
  until you've watched it run for a while - same rule as the plan you picked
  earlier (git repo + paper trading first).

## Notes on what changed for Docker

- `KERNEL_URL` env var (defaults to `http://127.0.0.1:3030` if unset) now
  controls every place the web app talks to the kernel: the agent/copilot
  tool loop, the `/api/kernel` health check, and the `next.config.ts`
  `XTransformPort` rewrite. In compose it's set to
  `http://iqos-kernel:47312` (Docker's internal DNS resolves service names).
- All three containers listen on deliberately unusual internal ports rather
  than the common 3000/8080/8788 defaults, so they won't collide with
  whatever conventions your other `/opt/` projects use on the same host:
  web `47311`, kernel `47312` (`KERNEL_PORT` env var), sidecar `47313`
  (`SIDECAR_PORT` env var). None of these are published to the host or
  internet except through Caddy's reverse proxy to `iqos-web:47311`; change
  them freely in `docker-compose.yml` if `47311-47313` happen to already be
  taken on your box.
- `KERNEL_MANAGED=false` (set in compose) stops `/api/kernel` from trying to
  `spawn()` the kernel as a child process - that only ever made sense when
  both processes ran on the same host/VM. In Docker, the kernel is its own
  container with its own restart policy and healthcheck.
- The kernel container is **not** published to the host or the internet at
  all - only `iqos-web` can reach it, over the internal `iqos-internal`
  network, by service name. Nothing needs the old `Caddyfile`'s `:81`
  `XTransformPort`-to-`localhost:<port>` gateway trick anymore, since that
  was solving same-origin browser access on a single host; here the browser
  never talks to the kernel directly; it goes through the Next.js server,
  which resolves `KERNEL_URL` itself. The repo-root `Caddyfile` is now dead
  for this deployment - don't wire it into the Docker setup.
- Kernel SQLite data (`mini-services/trading-core/data/os.db*`) persists in
  the named volume `iqos-kernel-data`, independent of container
  rebuilds/redeploys.

## P0 security baseline (KERNEL_TOKEN)

The kernel ships with a P0 security baseline: token auth, per-IP rate
limiting and an append-only audit trail.

1. **Generate a token** on the VDS and put it in `.env` (repo root - compose
   interpolates it into both containers automatically):
   ```bash
   echo "KERNEL_TOKEN=$(openssl rand -hex 24)" >> .env
   docker compose up -d --build   # the web image bakes it at build time
   ```
2. **What gets enforced** once `KERNEL_TOKEN` is set:
   - Kernel: every REST route except `/health` and the `/socket.io/` feed
     requires the token (`x-kernel-token` header, `Authorization: Bearer`, or
     `?token=` for quick scripts). Wrong/missing token = 401.
   - Web: the token never reaches the browser. The agent/keeper API routes
     read it from runtime env; `src/middleware.ts` injects it into the
     browser's `?XTransformPort=` rewrite path. NOTE: middleware inlines the
     token at BUILD time (same as the kernel URL), so rotating the token
     means `docker compose up -d --build` again.
   - Rate limit: per-IP token bucket, 240 burst / 4 req-s per IP, `429` with
     `retry-after` above that.
   - Audit: every state-changing (POST) call plus every 401/429 lands in the
     kernel's `data/audit.jsonl` (query strings stripped so `?token=` is
     never logged; bodies are never logged either - the live-mode login body
     carries broker credentials).
3. **Remaining P0 tail** (tracked, deliberately not in this pass):
   - Web auth: put the OS behind Caddy basic auth on the VDS - one block in
     your existing Caddyfile:
     ```
     iqos.rogan.live {
             basic_auth {
                     rogan <bcrypt-hash-from-caddy-hash-password>
             }
             reverse_proxy iqos-web:47311
     }
     ```
   - Telegram alert bridge (needs a bot token from you).
   - Consistent SQLite snapshot backups of the kernel's data volume.

## MCP connector (Claude and other AI apps)

Lets an outside AI use the Copilot's tools at `https://iqos.rogan.live/api/mcp`.

1. Make a key and rebuild:
   ```bash
   echo "MCP_KEY=$(openssl rand -hex 24)" >> .env
   bash deploy/rebuild-dev.sh
   ```
2. Let Claude's servers past the site password: see the `@mcp` block in `deploy/Caddyfile.snippet`, then reload Caddy.
3. In Claude: Settings -> Connectors -> Add custom connector -> `https://iqos.rogan.live/api/mcp`. iqOS shows a consent page; type the key there.

What it may do is decided in the kernel (`mini-services/trading-core/src/lib/agentguard.ts`), not only in the tool list:
- Research and saving its OWN strategies (`meta:ai-*`, `custom:ai-*`, `msl_ai_*`): always.
- Bots and traders: only while the account is PRACTICE or paper. Everything it touches gets a **demo lock**: on a REAL account its orders are refused, and never copied to real follower accounts, until you press Start on that bot / trader yourself.
- Trades, account switching, risk limits, copy trading, logins, chats: never.

To sign every app out: change `MCP_KEY` in `.env` and run `docker compose up -d iqos-web`. To switch it off: remove the line. Command-line apps can send the key directly as `Authorization: Bearer <key>`.
Another app's sign-in address can be allowed with `MCP_REDIRECTS=https://...` (comma separated).

## LIVE mode (IQ Option) - the `live/` sidecar

`live/iqair_sidecar.py` bridges the kernel to IQ Option via the `iqair`
library. It's optional - only needed if/when you turn on LIVE mode in
Settings - and is included in `docker-compose.yml` as `iqos-sidecar`.

- It now binds `0.0.0.0:47313 (compose SIDECAR_PORT; host-mode keeps the classic :8788)` inside the container (was hardcoded to
  `127.0.0.1`, which would make it unreachable from any other container -
  overridable via `SIDECAR_HOST`/`SIDECAR_PORT` env vars).
- It's on the internal network only, not published to the host or internet.
- In the OS shell: **Settings -> LIVE mode -> URL**, use
  `http://iqos-sidecar:47313` instead of the old `http://127.0.0.1:8788`
  default (that default is still fine for local/Windows use outside Docker).
- Its `.iq_session` file (persisted broker session, so restarts don't force
  a re-login) lives in the named volume `iqos-sidecar-session`.
- **Stay in PRACTICE mode** on this deployment until you've watched it run
  for a while - same "paper trading first" plan as before. Nothing here
  changes that; LIVE is a manual opt-in per the existing UI toggle.
- If you never plan to use LIVE mode on this box, comment out the
  `iqos-sidecar` service in `docker-compose.yml` entirely.
