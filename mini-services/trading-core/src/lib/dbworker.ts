// IQAIR//OS - database worker: the archive writes (candles, ticks), the periodic prunes and the long tick-history reads run here, on their OWN thread and sqlite connection, so a slow
// disk write / a full-table prune can never freeze the kernel's main loop (websocket pings, trades, every request). See dbwriter.ts for the main-thread side.
import { Database } from 'bun:sqlite'

const ctx = self as unknown as { onmessage: ((e: MessageEvent) => void) | null; postMessage: (m: unknown) => void }
let db: Database | null = null
const CHUNK = 200 // rows per transaction: keeps each write lock short so the main thread's own writes (positions, account) never wait long

type Row = Record<string, unknown>

ctx.onmessage = (e: MessageEvent) => {
  const m = e.data as { id?: number; op: string; path?: string; rows?: Row[]; cap?: number; perTf?: Record<string, number>; asset?: string; limit?: number; since?: number }
  try {
    if (m.op === 'open') {
      db = new Database(String(m.path), { create: true })
      db.run('PRAGMA journal_mode = WAL;')
      db.run('PRAGMA busy_timeout = 5000;')
      ctx.postMessage({ id: m.id, ok: true })
      return
    }
    if (!db) throw new Error('database worker is not open')
    let result: unknown
    if (m.op === 'saveCandles') {
      const stmt = db.prepare('INSERT INTO candles_archive (asset, tf, time, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(asset, tf, time) DO UPDATE SET open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close, volume = excluded.volume')
      const tx = db.transaction((batch: Row[]) => { for (const r of batch) stmt.run(r.asset as string, r.tf as string, r.time as number, r.open as number, r.high as number, r.low as number, r.close as number, r.volume as number) })
      const rows = m.rows ?? []
      for (let i = 0; i < rows.length; i += CHUNK) tx(rows.slice(i, i + CHUNK))
    } else if (m.op === 'saveTicks') {
      const stmt = db.prepare('INSERT INTO ticks_archive (asset, ts, price, bid, ask, qb, qa) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(asset, ts) DO UPDATE SET price = excluded.price, bid = excluded.bid, ask = excluded.ask, qb = excluded.qb, qa = excluded.qa')
      const tx = db.transaction((batch: Row[]) => { for (const r of batch) stmt.run(r.asset as string, r.ts as number, r.price as number, (r.bid ?? null) as number | null, (r.ask ?? null) as number | null, (r.qb ?? null) as number | null, (r.qa ?? null) as number | null) })
      const rows = m.rows ?? []
      for (let i = 0; i < rows.length; i += CHUNK) tx(rows.slice(i, i + CHUNK))
    } else if (m.op === 'pruneCandles') {
      const cap = Number(m.cap), perTf = m.perTf ?? {}
      const over = db.query('SELECT asset, tf, COUNT(*) n FROM candles_archive GROUP BY asset, tf HAVING n > ?').all(Math.min(cap, ...Object.values(perTf))) as { asset: string; tf: string; n: number }[]
      const del = db.prepare('DELETE FROM candles_archive WHERE asset = ? AND tf = ? AND time <= (SELECT time FROM candles_archive WHERE asset = ? AND tf = ? ORDER BY time DESC LIMIT 1 OFFSET ?)')
      let n = 0
      for (const k of over) { const c = perTf[k.tf] ?? cap; if (k.n > c) n += del.run(k.asset, k.tf, k.asset, k.tf, c).changes }
      result = n
    } else if (m.op === 'pruneTicks') {
      const cap = Number(m.cap)
      const over = db.query('SELECT asset, COUNT(*) n FROM ticks_archive GROUP BY asset HAVING n > ?').all(cap) as { asset: string }[]
      const del = db.prepare('DELETE FROM ticks_archive WHERE asset = ? AND ts <= (SELECT ts FROM ticks_archive WHERE asset = ? ORDER BY ts DESC LIMIT 1 OFFSET ?)')
      let n = 0
      for (const k of over) n += del.run(k.asset, k.asset, cap).changes
      result = n
    } else if (m.op === 'getTicks') {
      const cap = Math.max(1, Math.min(Number(m.limit) || 1000, 60_000))
      result = m.since === undefined
        ? (db.query('SELECT ts, price, bid, ask, qb, qa FROM ticks_archive WHERE asset = ? ORDER BY ts DESC LIMIT ?').all(String(m.asset), cap) as { ts: number; price: number }[]).reverse()
        : db.query('SELECT ts, price, bid, ask, qb, qa FROM ticks_archive WHERE asset = ? AND ts >= ? ORDER BY ts ASC LIMIT ?').all(String(m.asset), Number(m.since), cap)
    } else if (m.op !== 'ping') throw new Error('unknown database job ' + m.op)
    if (m.id !== undefined) ctx.postMessage({ id: m.id, ok: true, result })
  } catch (err) {
    ctx.postMessage({ id: m.id, ok: false, op: m.op, error: err instanceof Error ? err.message : String(err) })
  }
}
