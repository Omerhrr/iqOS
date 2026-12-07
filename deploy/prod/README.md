# iqOS production instance (validated strategies)

A second, frozen copy of iqOS that runs beside your dev stack on the same server. Dev keeps changing; prod only changes when you deploy a git tag.

| | dev (existing) | prod (this kit) |
|---|---|---|
| compose | `docker-compose.yml` | `docker-compose.prod.yml` (project `iqos-prod`) |
| containers | iqos-web / iqos-kernel / iqos-sidecar | iqos-prod-web / -kernel / -sidecar |
| volumes | iqos-kernel-data, iqos-sidecar-session | iqos-prod-kernel-data, iqos-prod-sidecar-session |
| Caddy alias | iqos-web | iqos-prod-web (unique on `booklet_booklet`) |
| URL | iqos.rogan.live | iqos-prod.rogan.live |
| IQ account | your main one | the separate prod account |
| code | working folder | separate checkout at a tag (/opt/iqos-prod) |

## One-time setup (on the server)

1. Tag the version you validated, from your PC: `git tag v1.0 && git push --tags`.
2. `git clone <your repo url> /opt/iqos-prod && cd /opt/iqos-prod`
3. `cp deploy/prod/.env.prod.example .env.prod` then set `KERNEL_TOKEN` (`openssl rand -hex 24`) and any LLM keys.
4. DNS: add an A record `iqos-prod` pointing at the server.
5. Caddy: paste `deploy/prod/Caddyfile.prod.snippet` into your Caddyfile (make the hash with `caddy hash-password`), reload Caddy.
6. `./deploy/prod/deploy-prod.sh v1.0`
7. Open the prod URL, go to Settings -> LIVE mode, set the sidecar URL to `http://iqos-prod-sidecar:47313`, log in with the SEPARATE IQ account. Stay on PRACTICE balance until you've watched it trade correctly.

## Moving a validated strategy dev -> prod

`./deploy/prod/copy-strategy.sh "Confluence"` (run on the server). It copies the strategy only. Then in the prod UI set its trader slot, inputs, stake and arm it yourself. That step is deliberate.

## Updating / rolling back

- New validated build: tag it, push, then `./deploy/prod/deploy-prod.sh v1.1`
- Something wrong: `./deploy/prod/deploy-prod.sh rollback`
- State: `./deploy/prod/deploy-prod.sh status`

Data lives in the named volumes, so redeploys keep strategies and the IQ session.

## Notes

- The compose in the repo root has no `KERNEL_TOKEN` passthrough; prod does. Set the same on dev when convenient.
- `KERNEL_TOKEN` is baked into the web image; changing it needs `deploy-prod.sh` again (rebuild).
- Verify on the server: `docker exec iqos-prod-kernel bun -e "fetch('http://127.0.0.1:47312/broker_clock',{headers:{'x-kernel-token':process.env.KERNEL_TOKEN}}).then(r=>r.text()).then(console.log)"`
