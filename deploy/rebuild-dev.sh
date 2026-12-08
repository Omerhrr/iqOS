#!/usr/bin/env bash
# Rebuild the DEV stack (iqos) gently: one image at a time, low priority, and the IQ sidecar is left alone unless you ask for it
# (restarting it re-authenticates the IQ session). Run from the iqOS folder:
#   bash deploy/rebuild-dev.sh            web + kernel only
#   bash deploy/rebuild-dev.sh sidecar    also rebuild + restart the sidecar
set -euo pipefail
cd "$(dirname "$0")/.."
# the sidecar may run through the VPN (gluetun): keep that override in every compose call, otherwise the sidecar would be recreated on the direct network and gluetun shows up as an "orphan"
F=(-f docker-compose.yml)
case "$(docker inspect -f '{{.HostConfig.NetworkMode}}' iqos-sidecar 2>/dev/null || echo none)" in container:*) F+=(-f docker-compose.vpn.yml); echo "sidecar is on the VPN - using docker-compose.vpn.yml too";; esac
SVC=(iqos-web iqos-kernel)
[ "${1:-}" = "sidecar" ] && SVC+=(iqos-sidecar)
if [ "$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)" -lt 1500 ] && ! swapon --show=NAME --noheadings | grep -q .; then
  echo "WARNING: under 1.5 GB RAM free and no swap - run: sudo bash deploy/host-setup.sh   (a build can get a kernel OOM-killed)"; read -r -p "continue anyway? [y/N] " a; [ "$a" = y ] || exit 1
fi
for s in "${SVC[@]}"; do echo "== building $s"; nice -n 10 ionice -c3 docker compose "${F[@]}" build "$s"; done
echo "== starting"; docker compose "${F[@]}" up -d --no-deps "${SVC[@]}"
docker compose "${F[@]}" ps
