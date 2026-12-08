#!/usr/bin/env bash
# One-time server setup: swap + sane swappiness, so a rebuild can never run the box out of RAM and make the OS kill a kernel (that is what made iqos2 ask for a re-login).
#   sudo bash deploy/host-setup.sh [swap-size-GB, default 4]
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root (sudo)"; exit 1; }
GB="${1:-4}"
if swapon --show=NAME --noheadings | grep -q .; then
  echo "swap already active:"; swapon --show
else
  [ -f /swapfile ] && { echo "/swapfile exists but is not active - remove or activate it first"; exit 1; }
  fallocate -l "${GB}G" /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=$((GB*1024))
  chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo "swap on: ${GB}G"
fi
sysctl -w vm.swappiness=10 >/dev/null
grep -q '^vm.swappiness' /etc/sysctl.conf && sed -i 's/^vm.swappiness.*/vm.swappiness=10/' /etc/sysctl.conf || echo 'vm.swappiness=10' >> /etc/sysctl.conf
free -h
