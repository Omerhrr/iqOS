#!/usr/bin/env bash
# Rebuild the DEV stack (iqos) gently: one image at a time, low priority, and the IQ sidecar is left alone unless you ask for it
# (restarting it re-authenticates the IQ session). Run from the iqOS folder:
#   bash deploy/rebuild-dev.sh            web + kernel only
#   bash deploy/rebuild-dev.sh sidecar    also rebuild + restart the sidecar
set -euo pipefail
cd "$(dirname "$0")/.."
SVC=(iqos-web iqos-kernel)
[ "${1:-}" = "sidecar" ] && SVC+=(iqos-sidecar)
if [ "$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)" -lt 1500 ] && ! swapon --show=NAME --noheadings | grep -q .; then
  echo "WARNING: under 1.5 GB RAM free and no swap - run: sudo bash deploy/host-setup.sh   (a build can get a kernel OOM-killed)"; read -r -p "continue anyway? [y/N] " a; [ "$a" = y ] || exit 1
fi
for s in "${SVC[@]}"; do echo "== building $s"; nice -n 10 ionice -c3 docker compose build "$s"; done
echo "== starting"; docker compose up -d --no-deps "${SVC[@]}"
docker compose ps
