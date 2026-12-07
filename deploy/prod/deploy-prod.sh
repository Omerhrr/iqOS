#!/usr/bin/env bash
# Deploy (or roll back) the PRODUCTION iqOS instance from a fixed git tag, so changes you keep making on dev never reach it by accident.
#   ./deploy/prod/deploy-prod.sh v1.0        deploy that tag (or commit)
#   ./deploy/prod/deploy-prod.sh rollback    go back to the release that ran before
#   ./deploy/prod/deploy-prod.sh status      what is running
# Run it inside a SEPARATE checkout of the repo (e.g. /opt/iqos-prod), not the dev folder - the checkout is switched to the tag.
set -euo pipefail
cd "$(dirname "$0")/../.."
COMPOSE=(docker compose -f docker-compose.prod.yml --env-file .env.prod)
[ -f .env.prod ] || { echo "missing .env.prod - copy deploy/prod/.env.prod.example and fill in KERNEL_TOKEN"; exit 1; }

case "${1:-}" in
  status)
    echo "release: $(git describe --tags --always 2>/dev/null) ($(git rev-parse --short HEAD))"
    "${COMPOSE[@]}" ps
    exit 0 ;;
  rollback)
    [ -f .prev-release ] || { echo "no previous release recorded"; exit 1; }
    TARGET="$(cat .prev-release)" ;;
  "")
    echo "usage: $0 <git-tag-or-commit> | rollback | status"; exit 1 ;;
  *)
    TARGET="$1" ;;
esac

CURRENT="$(git rev-parse HEAD)"
git fetch --tags --quiet
git checkout --quiet "$TARGET"
echo "$CURRENT" > .prev-release
echo "building $(git describe --tags --always) ..."
"${COMPOSE[@]}" up -d --build

echo "waiting for the kernel to report healthy ..."
for i in $(seq 1 40); do
  S="$(docker inspect -f '{{.State.Health.Status}}' iqos-prod-kernel 2>/dev/null || echo starting)"
  [ "$S" = healthy ] && { echo "kernel healthy - release $(git describe --tags --always) is live"; exit 0; }
  sleep 3
done
echo "kernel did not become healthy in 2 minutes - check: docker logs iqos-prod-kernel (roll back with: $0 rollback)"; exit 1
