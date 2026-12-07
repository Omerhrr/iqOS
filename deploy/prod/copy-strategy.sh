#!/usr/bin/env bash
# Copy ONE saved strategy (by id or exact name) from the dev kernel to the prod kernel. Run on the server that hosts both stacks.
#   ./deploy/prod/copy-strategy.sh "Confluence"
# Only the strategy itself moves (name, mode, conditions, script). Trader slots, input overrides, stakes and arming stay a deliberate step in the prod UI.
set -euo pipefail
WHAT="${1:?usage: $0 <strategy id or exact name>}"
DEV="${DEV_KERNEL:-iqos-kernel}"
PROD="${PROD_KERNEL:-iqos-prod-kernel}"
BODY="$(docker exec -e SID="$WHAT" "$DEV" bun -e "
const h = {}; if (process.env.KERNEL_TOKEN) h['x-kernel-token'] = process.env.KERNEL_TOKEN;
const j = await (await fetch('http://127.0.0.1:47312/meta_strategy_list', { headers: h })).json();
const s = (j.strategies || []).find((x) => x.id === process.env.SID || x.name === process.env.SID);
if (!s) { console.error('no strategy with that id or name on dev'); process.exit(2) }
console.log(JSON.stringify({ name: s.name, mode: s.mode, threshold: s.threshold, conditions: s.conditions, script: s.script }))
")"
printf '%s' "$BODY" | docker exec -i "$PROD" bun -e "
const b = await Bun.stdin.text();
const h = { 'content-type': 'application/json' }; if (process.env.KERNEL_TOKEN) h['x-kernel-token'] = process.env.KERNEL_TOKEN;
const r = await fetch('http://127.0.0.1:47312/meta_strategy_save', { method: 'POST', headers: h, body: b });
console.log(r.status, await r.text());
"
