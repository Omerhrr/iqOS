// OTC footprint offline study: does each signal predict the next 1-2 minutes?
// Run on the VPS from mini-services/trading-core:
//   bun run scripts/otcfp_trap_study.ts /path/to/iqos.db [bucketSecList=60,300,900] [chunkHours=12]
// Break-even at 85% payout is 54.1%. Reads ticks_archive only (read-only).
import { Database } from 'bun:sqlite'
import { buildFootprint } from '../src/analytics/otcfootprint'

const path = process.argv[2]
const BUCKETS = (process.argv[3] ?? '60,300,900').split(',').map(Number)
const chunkH = Number(process.argv[4] ?? 12)
if (!path) { console.error('usage: bun run otcfp_trap_study.ts <db> [chunkHours]'); process.exit(1) }
const db = new Database(path, { readonly: true })
const assets = (db.query('SELECT asset, COUNT(*) n FROM ticks_archive GROUP BY asset HAVING n > 2000 ORDER BY n DESC').all() as { asset: string; n: number }[])

let BS = 60
type Tally = { n: number; w1: number; w2: number; t1: number; t2: number }
let T: Record<string, Tally> = {}
const add = (k: string, dir: 1 | -1, e: number, c1: number, c2: number | null) => {
  const t = (T[k] ??= { n: 0, w1: 0, w2: 0, t1: 0, t2: 0 })
  t.n++
  if (c1 !== e) { t.t1++; if ((c1 - e) * dir > 0) t.w1++ }
  if (c2 != null && c2 !== e) { t.t2++; if ((c2 - e) * dir > 0) t.w2++ }
}

function run() {
for (const { asset } of assets) {
  const rows = db.query('SELECT ts, price FROM ticks_archive WHERE asset = ? ORDER BY ts ASC').all(asset) as { ts: number; price: number }[]
  if (rows.length < 2000) continue
  const step = chunkH * 3600_000
  for (let s = rows[0].ts; s < rows[rows.length - 1].ts; s += step) {
    const slice = rows.filter((r) => r.ts >= s && r.ts < s + step)
    if (slice.length < 500) continue
    const end = slice[slice.length - 1].ts
    const fp = buildFootprint(slice, { minutes: Math.ceil(step / 60_000), bucketSec: BS, minDelta: Math.max(3, Math.round(3 * BS / 60)), asset, nowMs: end, dataSourceLabel: 'archive' })
    const b = fp.buckets
    for (let i = 0; i < b.length - 2; i++) {
      if (b[i + 1].time - b[i].time !== BS) continue // gap in data
      const e = b[i].close
      const c1 = b[i + 1].close
      const c2 = b[i + 2].time - b[i].time === 2 * BS ? b[i + 2].close : null
      if (b[i].divergence === 'put-trap') add('divergence put-trap -> PUT', -1, e, c1, c2)
      if (b[i].divergence === 'call-trap') add('divergence call-trap -> CALL', 1, e, c1, c2)
      if (b[i].exhaustion === 'up') add('exhaustion up -> PUT (fade)', -1, e, c1, c2)
      if (b[i].exhaustion === 'down') add('exhaustion down -> CALL (fade)', 1, e, c1, c2)
      if (b[i].stagnation >= 3 && b[i].closePos >= 0.8) add('stagnation at high -> PUT (fade)', -1, e, c1, c2)
      if (b[i].stagnation >= 3 && b[i].closePos <= 0.2) add('stagnation at low -> CALL (fade)', 1, e, c1, c2)
      // control: same trades in the opposite direction (follow) for each signal
      if (b[i].divergence === 'put-trap') add('CONTROL follow put-trap -> CALL', 1, e, c1, c2)
      if (b[i].divergence === 'call-trap') add('CONTROL follow call-trap -> PUT', -1, e, c1, c2)
      add('BASELINE every bar -> CALL', 1, e, c1, c2)
    }
  }
}
}
const pct = (w: number, t: number) => (t ? (100 * w / t).toFixed(1) + '%' : '-')
const z = (w: number, t: number) => (t ? ((w / t - 0.5) / Math.sqrt(0.25 / t)).toFixed(2) : '-')
for (const bs of BUCKETS) {
  BS = bs; T = {}; run()
  console.log(`\n=== bucket ${bs}s (horizons: 1 and 2 buckets) assets: ${assets.length} break-even 54.1% ===`)
  console.log('signal'.padEnd(40), 'n'.padStart(6), '1x win'.padStart(8), 'z'.padStart(6), '2x win'.padStart(8), 'z'.padStart(6))
  for (const [k, t] of Object.entries(T)) console.log(k.padEnd(40), String(t.n).padStart(6), pct(t.w1, t.t1).padStart(8), z(t.w1, t.t1).padStart(6), pct(t.w2, t.t2).padStart(8), z(t.w2, t.t2).padStart(6))
}
