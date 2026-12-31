// IQAIR//OS - Persistence (bun:sqlite)
// Account, positions/trade journal, risk config, alerts, agent chat sessions
// and the autopilot bot fleet.

import { Database } from 'bun:sqlite'
import type { AccountState, Position, Candle } from './types'
import type { BotConfig } from './plugins/autopilot'
import type { AlertRule } from './plugins/alert-rules'

export class Store {
  private db: Database
  /** the sqlite file (the archive worker opens its own connection to it) */
  readonly path: string

  constructor(path: string) {
    this.path = path
    this.db = new Database(path, { create: true })
    this.db.run('PRAGMA journal_mode = WAL;')
    // the archive worker writes through its own connection: wait (briefly) for its short write locks instead of failing with SQLITE_BUSY
    this.db.run('PRAGMA busy_timeout = 5000;')
    this.migrate()
    this.seedAccount()
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS account (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        balance REAL NOT NULL,
        start_balance REAL NOT NULL,
        day_key TEXT NOT NULL,
        day_start_balance REAL NOT NULL,
        kill_switch INTEGER NOT NULL DEFAULT 0,
        live_balance REAL,
        live_mode TEXT,
        source TEXT NOT NULL DEFAULT 'paper'
      );
      CREATE TABLE IF NOT EXISTS positions (
        id TEXT PRIMARY KEY,
        ts_open INTEGER NOT NULL,
        ts_close INTEGER,
        asset TEXT NOT NULL,
        tf TEXT NOT NULL,
        side TEXT NOT NULL,
        kind TEXT NOT NULL,
        mode TEXT NOT NULL,
        amount REAL NOT NULL,
        expiry_bars INTEGER NOT NULL DEFAULT 0,
        entry_price REAL NOT NULL,
        exit_price REAL,
        payout REAL NOT NULL DEFAULT 0.85,
        pnl REAL,
        status TEXT NOT NULL,
        strategy TEXT,
        note TEXT,
        live_order_id TEXT,
        settles_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_positions_status ON positions(status);
      CREATE INDEX IF NOT EXISTS idx_positions_ts ON positions(ts_open);
      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        meta TEXT
      );
      CREATE TABLE IF NOT EXISTS copilot_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note',
        content TEXT NOT NULL,
        tags TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_copilot_notes_ts ON copilot_notes(ts);
      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        config TEXT NOT NULL,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS alert_rules (
        id TEXT PRIMARY KEY,
        config TEXT NOT NULL,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lab_strategies (
        id TEXT PRIMARY KEY,
        spec TEXT NOT NULL,
        asset TEXT NOT NULL,
        tf TEXT NOT NULL,
        stats TEXT,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS risk_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config TEXT NOT NULL,
        hwm REAL NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS risk_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS watchdog_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta_trader_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cfd_trader_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS omni_trader_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS brain_trader_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS brain_trader_log (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        log TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS watchdog_state (
        bot_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS watchdog_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        bot_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS candles_archive (
        asset TEXT NOT NULL,
        tf TEXT NOT NULL,
        time INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume INTEGER NOT NULL,
        PRIMARY KEY (asset, tf, time)
      );
      CREATE TABLE IF NOT EXISTS os_mode (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        mode TEXT NOT NULL,
        reason TEXT,
        ts INTEGER NOT NULL,
        config TEXT
      );
      CREATE TABLE IF NOT EXISTS live_stats (
        mode TEXT PRIMARY KEY,
        start_balance REAL NOT NULL,
        day_key TEXT NOT NULL,
        day_start REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS adaptive_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ticks_archive (
        asset TEXT NOT NULL,
        ts INTEGER NOT NULL,
        price REAL NOT NULL,
        bid REAL,
        ask REAL,
        qb REAL,
        qa REAL,
        PRIMARY KEY (asset, ts)
      );
    `)
    // column migrations for databases created before the column existed:
    // CREATE TABLE IF NOT EXISTS is a no-op on an existing table, so the
    // account source column must be added explicitly (guarded - it throws
    // when the column is already there).
    // broker quote behind each archived tick (bid / ask when it printed, qb / qa = the last quote at that same price)
    for (const col of ['bid', 'ask', 'qb', 'qa']) {
      try { this.db.run(`ALTER TABLE ticks_archive ADD COLUMN ${col} REAL`) } catch { /* already there */ }
    }
    try {
      this.db.run(`ALTER TABLE account ADD COLUMN source TEXT NOT NULL DEFAULT 'paper'`)
    } catch {
      // column already exists - nothing to migrate
    }
    // positions: leverage/tp/sl/strike/expiry_sec were long set on the
    // in-memory Position at trade time but NEVER had columns here, so every
    // read-back via listPositions() (which runs on every candle close) came
    // back with them undefined - CFD margin calls/TP/SL and digital strike
    // settlement were silently defeated the moment a position round-tripped
    // through the DB. entry_score/confidence/p_up are new: the model's
    // belief AT ENTRY, for calibration against what actually happened.
    for (const stmt of [
      `ALTER TABLE positions ADD COLUMN leverage REAL`,
      `ALTER TABLE positions ADD COLUMN tp REAL`,
      `ALTER TABLE positions ADD COLUMN sl REAL`,
      `ALTER TABLE positions ADD COLUMN strike REAL`,
      `ALTER TABLE positions ADD COLUMN expiry_sec INTEGER`,
      `ALTER TABLE positions ADD COLUMN entry_score REAL`,
      `ALTER TABLE positions ADD COLUMN entry_confidence REAL`,
      `ALTER TABLE positions ADD COLUMN entry_p_up REAL`,
      // Task 59: put-side calibration probability (see types.ts entryPDown)
      `ALTER TABLE positions ADD COLUMN entry_p_down REAL`,
      `ALTER TABLE positions ADD COLUMN entry_regime TEXT`,
      // entry_session: which trading session (ASIA/LONDON/OVERLAP/NEWYORK/OFF)
      // was active at entry - lets the adaptive gate learn "this setup only
      // actually works during London/NY overlap" instead of pooling a
      // strategy's record across hours that behave completely differently.
      `ALTER TABLE positions ADD COLUMN entry_session TEXT`,
      // price_at_decision: the price AT THE MOMENT the AI Trader decided,
      // so a shadow-mode (non-acted) call can still be graded win/loss
      // later by comparing this to the price at ts + expiryMin - without
      // it there was no way to tell the model "you were right/wrong" on
      // the vast majority of its own cycles, since shadow mode never opens
      // a real position to read a pnl back from.
      `ALTER TABLE ai_trader_decisions ADD COLUMN price_at_decision REAL`,
    ]) {
      try {
        this.db.run(stmt)
      } catch {
        // column already exists - nothing to migrate
      }
    }
    this.db.run(`
      CREATE TABLE IF NOT EXISTS validations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        asset TEXT NOT NULL,
        tf TEXT NOT NULL,
        strategy_id TEXT NOT NULL,
        params TEXT NOT NULL,
        verdict TEXT NOT NULL,
        oos_net REAL NOT NULL,
        is_net REAL NOT NULL,
        win_rate REAL NOT NULL,
        efficiency_pct REAL NOT NULL,
        folds INTEGER NOT NULL,
        folds_profitable INTEGER NOT NULL,
        total_trades INTEGER NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_validations_lookup ON validations(asset, tf, strategy_id, ts);
      CREATE TABLE IF NOT EXISTS otc_verdicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        asset TEXT NOT NULL,
        strategy_key TEXT NOT NULL,
        tf TEXT NOT NULL,
        verdict TEXT NOT NULL,
        edge_z REAL NOT NULL,
        real_win_rate REAL NOT NULL,
        real_trades INTEGER NOT NULL,
        placebo_wr_mean REAL NOT NULL,
        placebo_wr_std REAL NOT NULL,
        placebo_series INTEGER NOT NULL,
        calibration_source TEXT NOT NULL,
        report TEXT,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_otc_verdicts_lookup ON otc_verdicts(asset, strategy_key, ts);
      CREATE TABLE IF NOT EXISTS otc_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_trader_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_trader_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        asset TEXT NOT NULL,
        tf TEXT NOT NULL,
        direction TEXT NOT NULL,
        confidence REAL NOT NULL,
        expiry_min REAL,
        reasoning TEXT NOT NULL,
        snapshot TEXT NOT NULL,
        live INTEGER NOT NULL,
        acted INTEGER NOT NULL,
        position_id TEXT,
        provider TEXT,
        model TEXT,
        error TEXT,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_trader_decisions_ts ON ai_trader_decisions(ts);
      -- price_at_decision: see migration below (long after this table was
      -- first shipped, so CREATE TABLE IF NOT EXISTS alone won't add it to
      -- an already-existing database).
    `)
  }

  private seedAccount(): void {
    const row = this.db.query('SELECT id FROM account WHERE id = 1').get()
    if (!row) {
      const dayKey = new Date().toISOString().slice(0, 10)
      this.db.run(
        'INSERT INTO account (id, balance, start_balance, day_key, day_start_balance) VALUES (1, 10000, 10000, ?, 10000)',
        [dayKey]
      )
    }
  }

  // ---------- account ----------

  getAccount(): AccountState {
    const row = this.db.query('SELECT * FROM account WHERE id = 1').get() as {
      balance: number
      start_balance: number
      day_key: string
      day_start_balance: number
      kill_switch: number
      live_balance: number | null
      live_mode: string | null
    }
    const totalPnl = row.balance - row.start_balance
    return {
      balance: row.balance,
      startBalance: row.start_balance,
      mode: 'sim',
      balanceMode: row.live_mode ?? 'PRACTICE',
      dayKey: row.day_key,
      dayStartBalance: row.day_start_balance,
      dayPnl: row.balance - row.day_start_balance,
      totalPnl,
      killSwitch: row.kill_switch === 1,
      openPositions: this.listPositions('open').length,
      liveBalance: row.live_balance,
      source: 'paper', // overridden by execution.account() when trading on iq
    }
  }

  rolloverDay(): void {
    const today = new Date().toISOString().slice(0, 10)
    const row = this.db.query('SELECT day_key FROM account WHERE id = 1').get() as { day_key: string }
    if (row.day_key !== today) {
      this.db.run('UPDATE account SET day_key = ?, day_start_balance = (SELECT balance FROM account WHERE id = 1) WHERE id = 1', [today])
    }
  }

  adjustBalance(delta: number): void {
    this.db.run('UPDATE account SET balance = balance + ? WHERE id = 1', [delta])
  }

  resetAccount(balance: number): void {
    const dayKey = new Date().toISOString().slice(0, 10)
    this.db.run(
      'UPDATE account SET balance = ?, start_balance = ?, day_key = ?, day_start_balance = ?, kill_switch = 0 WHERE id = 1',
      [balance, balance, dayKey, balance]
    )
    this.db.run('DELETE FROM positions WHERE status = "open" AND mode = "paper"')
  }

  /** Full wipe for "connect a new account and see how it does from zero":
   * every trade (paper AND live, open AND closed - the whole journal bot
   * stats/auto-trader stats are rebuilt FROM), the per-mode live P/L
   * baselines (so the next live balance sync re-baselines fresh off the
   * NEW account's balance instead of measuring against the old account's
   * numbers), the risk-breach/watchdog event logs, and the paper ledger
   * (back to a clean $10,000, live balance/mode cleared so a stale reading
   * doesn't show until the new account syncs). Bot configs, saved
   * strategies, alert rules and risk/auto-trader CONFIG are untouched -
   * this clears DATA, not setup. */
  clearAllTradingData(): void {
    this.db.run('DELETE FROM positions')
    this.db.run('DELETE FROM live_stats')
    this.db.run('DELETE FROM risk_events')
    this.db.run('DELETE FROM watchdog_state')
    this.db.run('DELETE FROM watchdog_events')
    const dayKey = new Date().toISOString().slice(0, 10)
    this.db.run(
      'UPDATE account SET balance = ?, start_balance = ?, day_key = ?, day_start_balance = ?, kill_switch = 0, live_balance = NULL, live_mode = NULL WHERE id = 1',
      [10000, 10000, dayKey, 10000]
    )
  }

  setKillSwitch(on: boolean): void {
    this.db.run('UPDATE account SET kill_switch = ? WHERE id = 1', [on ? 1 : 0])
  }

  setLiveBalance(amount: number, mode: string): void {
    this.db.run('UPDATE account SET live_balance = ?, live_mode = ? WHERE id = 1', [amount, mode])
    this.snapshotLiveBalance(mode, amount)
  }

  /** Per-mode live P/L baselines. IQ practice and real are two different broker
   * accounts - the paper ledger's start/day balances mean nothing for them.
   * First balance ever observed for a mode becomes its total-P/L baseline; the
   * first balance observed on a new day rolls the day-P/L baseline. Idempotent
   * (writes only on insert or day change) - called on every live sync. */
  snapshotLiveBalance(mode: string, balance: number): void {
    const dayKey = new Date().toISOString().slice(0, 10)
    const row = this.db.query('SELECT day_key FROM live_stats WHERE mode = ?').get(mode) as { day_key: string } | null
    if (!row) {
      this.db.run(
        'INSERT INTO live_stats (mode, start_balance, day_key, day_start) VALUES (?, ?, ?, ?)',
        [mode, balance, dayKey, balance]
      )
    } else if (row.day_key !== dayKey) {
      this.db.run('UPDATE live_stats SET day_key = ?, day_start = ? WHERE mode = ?', [dayKey, balance, mode])
    }
  }

  getLiveStat(mode: string): { startBalance: number; dayKey: string; dayStart: number } | null {
    const row = this.db
      .query('SELECT start_balance, day_key, day_start FROM live_stats WHERE mode = ?')
      .get(mode) as { start_balance: number; day_key: string; day_start: number } | null
    return row ? { startBalance: row.start_balance, dayKey: row.day_key, dayStart: row.day_start } : null
  }

  /** Persisted account source ('paper' | 'iq') - survives kernel restarts so
   * the boot sequence restores the SAME ledger + feed the operator left on. */
  getSource(): 'paper' | 'iq' {
    const row = this.db.query('SELECT source FROM account WHERE id = 1').get() as { source?: string } | null
    return row?.source === 'iq' ? 'iq' : 'paper'
  }

  setSource(source: 'paper' | 'iq'): void {
    this.db.run('UPDATE account SET source = ? WHERE id = 1', [source])
  }

  // ---------- positions ----------

  insertPosition(p: Position): void {
    this.db.run(
      `INSERT INTO positions (id, ts_open, asset, tf, side, kind, mode, amount, expiry_bars, entry_price, payout, status, strategy, note, live_order_id, settles_at, leverage, tp, sl, strike, expiry_sec, entry_score, entry_confidence, entry_p_up, entry_p_down, entry_regime, entry_session)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        p.id, p.tsOpen, p.asset, p.tf, p.side, p.kind, p.mode, p.amount, p.expiryBars, p.entryPrice, p.payout, p.status,
        p.strategy ?? null, p.note ?? null, p.liveOrderId ?? null, p.settlesAt ?? null,
        p.leverage ?? null, p.tp ?? null, p.sl ?? null, p.strike ?? null, p.expirySec ?? null,
        p.entryScore ?? null, p.entryConfidence ?? null, p.entryPUp ?? null, p.entryPDown ?? null, p.entryRegime ?? null, p.entrySession ?? null,
      ]
    )
  }

  getPosition(id: string): Position | null {
    const row = this.db.query('SELECT * FROM positions WHERE id = ?').get(id) as Record<string, unknown> | null
    return row ? this.rowToPosition(row) : null
  }

  /**
   * True-up a live position from the broker's own books (portfolio v4):
   * expiration_time -> settles_at (IQ aligns expiries to minute boundaries,
   * our local now+N*60 guess can be off by +-30s) and openPrice ->
   * entry_price (IQ settles against ITS open quote, not our feed tick).
   * strike -> strike (digitals: IQ's absolute strike vs our feed-derived one).
   */
  updateLiveMeta(id: string, patch: { settlesAt?: number; entryPrice?: number; strike?: number }): void {
    const sets: string[] = []
    const vals: (number | string)[] = []
    if (patch.settlesAt !== undefined) {
      sets.push('settles_at = ?')
      vals.push(patch.settlesAt)
    }
    if (patch.entryPrice !== undefined) {
      sets.push('entry_price = ?')
      vals.push(patch.entryPrice)
    }
    if (patch.strike !== undefined) {
      sets.push('strike = ?')
      vals.push(patch.strike)
    }
    if (!sets.length) return
    vals.push(id)
    this.db.run(`UPDATE positions SET ${sets.join(', ')} WHERE id = ?`, vals)
  }

  listPositions(status?: 'open' | 'closed', limit = 200): Position[] {
    let rows: Record<string, unknown>[]
    if (status === 'open') {
      rows = this.db.query("SELECT * FROM positions WHERE status = 'open' ORDER BY ts_open DESC LIMIT ?").all(limit) as Record<string, unknown>[]
    } else if (status === 'closed') {
      rows = this.db.query("SELECT * FROM positions WHERE status != 'open' ORDER BY ts_open DESC LIMIT ?").all(limit) as Record<string, unknown>[]
    } else {
      rows = this.db.query('SELECT * FROM positions ORDER BY ts_open DESC LIMIT ?').all(limit) as Record<string, unknown>[]
    }
    return rows.map((r) => this.rowToPosition(r))
  }

  /** Soak-report support: every position OPENED at or after sinceTs (open or
   *  closed), oldest-filter irrelevant - ordered newest first, capped so a
   *  very long window can't blow memory. Includes open (not-yet-settled)
   *  rows so the soak report can flag ones still pending past their expiry. */
  listPositionsSince(sinceTs: number, limit = 5000): Position[] {
    const rows = this.db
      .query('SELECT * FROM positions WHERE ts_open >= ? ORDER BY ts_open DESC LIMIT ?')
      .all(sinceTs, limit) as Record<string, unknown>[]
    return rows.map((r) => this.rowToPosition(r))
  }

  settlePosition(id: string, exitPrice: number, status: string, pnl: number, tsClose?: number): Position | null {
    // tsClose: the BROKER's close time when we have it (IQ's settled-trade
    // row) - history must show when IQ actually closed the trade, not when
    // our poll first noticed. Falls back to our settle moment (paper, manual
    // closes, or a broker row without a sane close_time).
    // AUDIT FIX (Task 58, P2): the update used to match ANY status - two
    // concurrent settle paths (double closePosition inside the sell
    // round-trip, settle + poll race) both wrote the row and both emitted
    // positionClosed/account/alerts. The guard makes settlement idempotent:
    // only a still-open position can transition, the loser of the race gets
    // null and its caller's funnel is a no-op.
    const res = this.db.run(
      "UPDATE positions SET status = ?, exit_price = ?, pnl = ?, ts_close = ? WHERE id = ? AND status = 'open'",
      [status, exitPrice, pnl, tsClose ?? Math.floor(Date.now() / 1000), id]
    )
    if (!res.changes) return null
    return this.getPosition(id)
  }

  lossStreak(): { count: number; lastLossTs: number } {
    const rows = this.db
      .query("SELECT status, ts_close FROM positions WHERE status != 'open' ORDER BY ts_close DESC LIMIT 20")
      .all() as { status: string; ts_close: number | null }[]
    let count = 0
    let lastLossTs = 0
    for (const r of rows) {
      if (r.status === 'lost') {
        count++
        lastLossTs = Math.max(lastLossTs, r.ts_close ?? 0)
      } else if (r.status === 'won') break
      // 'closed' rows (manual spot exits) don't break the streak evaluation
    }
    return { count, lastLossTs }
  }

  private rowToPosition(r: Record<string, unknown>): Position {
    return {
      id: r.id as string,
      tsOpen: r.ts_open as number,
      tsClose: (r.ts_close as number) ?? undefined,
      asset: r.asset as string,
      tf: r.tf as Position['tf'],
      side: r.side as Position['side'],
      kind: r.kind as Position['kind'],
      mode: r.mode as Position['mode'],
      amount: r.amount as number,
      expiryBars: r.expiry_bars as number,
      entryPrice: r.entry_price as number,
      exitPrice: (r.exit_price as number) ?? undefined,
      payout: r.payout as number,
      pnl: (r.pnl as number) ?? undefined,
      status: r.status as Position['status'],
      strategy: (r.strategy as string) ?? undefined,
      note: (r.note as string) ?? undefined,
      liveOrderId: (r.live_order_id as string) ?? undefined,
      settlesAt: (r.settles_at as number) ?? undefined,
      leverage: (r.leverage as number) ?? undefined,
      tp: (r.tp as number) ?? undefined,
      sl: (r.sl as number) ?? undefined,
      strike: (r.strike as number) ?? undefined,
      expirySec: (r.expiry_sec as number) ?? undefined,
      entryScore: (r.entry_score as number) ?? undefined,
      entryConfidence: (r.entry_confidence as number) ?? undefined,
      entryPUp: (r.entry_p_up as number) ?? undefined,
      entryPDown: (r.entry_p_down as number) ?? undefined,
      entryRegime: (r.entry_regime as string) ?? undefined,
      entrySession: (r.entry_session as string) ?? undefined,
    }
  }

  // ---------- adaptive confidence gate ----------

  /** Realized record for one (asset, tf, strategyId, side[, regime][, session])
   * bucket, scoped to entries whose |entryScore| falls in [scoreFloor,
   * scoreFloor + scoreBucketWidth) - "this exact setup", not the strategy's
   * average across every score it's ever fired at. regime/session are both
   * optional, independently: pass either to split the bucket further (a
   * strategy can be a coin-flip in one regime/session and genuinely strong
   * in another); omit either to pool across it when a bucket is too thin to
   * judge that finely. Only CLOSED (won/lost) trades count - opens are still
   * undecided. */
  adaptiveBucketStats(
    asset: string,
    tf: string,
    strategyId: string,
    side: string,
    scoreFloor: number,
    scoreBucketWidth: number,
    regime?: string,
    session?: string
  ): { trades: number; wins: number } {
    const params: (string | number)[] = [asset, tf, strategyId, side, scoreFloor, scoreFloor + scoreBucketWidth]
    let sql = `SELECT COUNT(*) AS n, SUM(CASE WHEN status = 'won' THEN 1 ELSE 0 END) AS w
       FROM positions
       WHERE asset = ? AND tf = ? AND strategy = ? AND side = ? AND status IN ('won','lost')
         AND entry_score IS NOT NULL AND ABS(entry_score) >= ? AND ABS(entry_score) < ?`
    if (regime) {
      sql += ' AND entry_regime = ?'
      params.push(regime)
    }
    if (session) {
      sql += ' AND entry_session = ?'
      params.push(session)
    }
    const row = this.db.query(sql).get(...params) as { n: number; w: number | null } | null
    return { trades: row?.n ?? 0, wins: row?.w ?? 0 }
  }

  // ---------- adaptive gate config ----------

  getAdaptiveConfig(): unknown | null {
    const row = this.db.query('SELECT config FROM adaptive_config WHERE id = 1').get() as { config: string } | null
    if (!row) return null
    try {
      return JSON.parse(row.config)
    } catch {
      return null
    }
  }

  saveAdaptiveConfig(config: unknown): void {
    this.db.run('INSERT INTO adaptive_config (id, config) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config', [
      JSON.stringify(config),
    ])
  }

  // ---------- strategy validations (walk-forward research gate) ----------

  /** Record a walk-forward verdict so bot arming can require a recent pass. */
  saveValidation(v: {
    asset: string
    tf: string
    strategyId: string
    params: Record<string, number | string>
    verdict: 'robust' | 'weak' | 'failed'
    oosNet: number
    isNet: number
    winRate: number
    efficiencyPct: number
    folds: number
    foldsProfitable: number
    totalTrades: number
  }): void {
    this.db.run(
      `INSERT INTO validations (asset, tf, strategy_id, params, verdict, oos_net, is_net, win_rate, efficiency_pct, folds, folds_profitable, total_trades, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        v.asset, v.tf, v.strategyId, JSON.stringify(v.params), v.verdict, v.oosNet, v.isNet, v.winRate,
        v.efficiencyPct, v.folds, v.foldsProfitable, v.totalTrades, Math.floor(Date.now() / 1000),
      ]
    )
  }

  /** Most recent validation for (asset, tf, strategyId), regardless of age - the
   * caller decides how stale is too stale. Params are not matched (a strategy
   * tends to be re-validated with its best-found params, not the exact bot
   * config) - this checks "has this edge been walk-forward-checked at all",
   * not "with these exact numbers". */
  latestValidation(
    asset: string,
    tf: string,
    strategyId: string
  ): {
    verdict: 'robust' | 'weak' | 'failed'
    oosNet: number
    isNet: number
    winRate: number
    efficiencyPct: number
    foldsProfitable: number
    folds: number
    totalTrades: number
    ts: number
  } | null {
    const row = this.db
      .query(
        'SELECT verdict, oos_net, is_net, win_rate, efficiency_pct, folds_profitable, folds, total_trades, ts FROM validations WHERE asset = ? AND tf = ? AND strategy_id = ? ORDER BY ts DESC LIMIT 1'
      )
      .get(asset, tf, strategyId) as {
      verdict: string
      oos_net: number
      is_net: number
      win_rate: number
      efficiency_pct: number
      folds_profitable: number
      folds: number
      total_trades: number
      ts: number
    } | null
    if (!row) return null
    return {
      verdict: row.verdict as 'robust' | 'weak' | 'failed',
      oosNet: row.oos_net,
      isNet: row.is_net,
      winRate: row.win_rate,
      efficiencyPct: row.efficiency_pct,
      foldsProfitable: row.folds_profitable,
      folds: row.folds,
      totalTrades: row.total_trades,
      ts: row.ts,
    }
  }

  /** Most recent ROBUST validation for (tf, strategyId) on ANY asset - the
   * universe-sweep bots' research gate. A sweep bot trades whichever pairs the
   * Next Global board surfaces, so demanding a per-pair verdict for all ~25 of
   * them is unpassable busywork; the honest bar it CAN meet is "this strategy,
   * at this timeframe, has recently been walk-forward proven somewhere".
   * Returns null when no robust verdict exists at all. */
  latestRobustValidationAnyAsset(
    tf: string,
    strategyId: string
  ): { asset: string; oosNet: number; winRate: number; totalTrades: number; ts: number } | null {
    const row = this.db
      .query(
        "SELECT asset, oos_net, win_rate, total_trades, ts FROM validations WHERE tf = ? AND strategy_id = ? AND verdict = 'robust' ORDER BY ts DESC LIMIT 1"
      )
      .get(tf, strategyId) as { asset: string; oos_net: number; win_rate: number; total_trades: number; ts: number } | null
    if (!row) return null
    return { asset: row.asset, oosNet: row.oos_net, winRate: row.win_rate, totalTrades: row.total_trades, ts: row.ts }
  }

  /** All (asset, tf, strategyId) combos with a saved validation - powers the
   * research-gate status panel without one HTTP round trip per bot instrument. */
  listLatestValidations(): {
    asset: string
    tf: string
    strategyId: string
    verdict: 'robust' | 'weak' | 'failed'
    oosNet: number
    isNet: number
    winRate: number
    efficiencyPct: number
    foldsProfitable: number
    folds: number
    totalTrades: number
    ts: number
  }[] {
    const rows = this.db
      .query(
        `SELECT v.asset, v.tf, v.strategy_id, v.verdict, v.oos_net, v.is_net, v.win_rate, v.efficiency_pct, v.folds_profitable, v.folds, v.total_trades, v.ts
         FROM validations v
         WHERE v.ts = (SELECT MAX(v2.ts) FROM validations v2 WHERE v2.asset = v.asset AND v2.tf = v.tf AND v2.strategy_id = v.strategy_id)
         ORDER BY v.ts DESC`
      )
      .all() as {
      asset: string
      tf: string
      strategy_id: string
      verdict: string
      oos_net: number
      is_net: number
      win_rate: number
      efficiency_pct: number
      folds_profitable: number
      folds: number
      total_trades: number
      ts: number
    }[]
    return rows.map((row) => ({
      asset: row.asset,
      tf: row.tf,
      strategyId: row.strategy_id,
      verdict: row.verdict as 'robust' | 'weak' | 'failed',
      oosNet: row.oos_net,
      isNet: row.is_net,
      winRate: row.win_rate,
      efficiencyPct: row.efficiency_pct,
      foldsProfitable: row.folds_profitable,
      folds: row.folds,
      totalTrades: row.total_trades,
      ts: row.ts,
    }))
  }

  // ---------- OTC defense (placebo verdicts + guard config) ----------

  saveOtcVerdict(v: {
    asset: string
    strategyKey: string
    tf: string
    verdict: string
    edgeZ: number
    realWinRate: number
    realTrades: number
    placeboWrMean: number
    placeboWrStd: number
    placeboSeries: number
    calibrationSource: string
    report: unknown
  }): void {
    this.db.run(
      `INSERT INTO otc_verdicts (asset, strategy_key, tf, verdict, edge_z, real_win_rate, real_trades, placebo_wr_mean, placebo_wr_std, placebo_series, calibration_source, report, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        v.asset, v.strategyKey, v.tf, v.verdict, v.edgeZ, v.realWinRate, v.realTrades,
        v.placeboWrMean, v.placeboWrStd, v.placeboSeries, v.calibrationSource,
        JSON.stringify(v.report ?? null), Math.floor(Date.now() / 1000),
      ],
    )
  }

  /** Newest verdict for (asset, strategyKey) within maxAgeSec, or null. */
  latestOtcVerdict(asset: string, strategyKey: string, maxAgeSec: number): {
    verdict: string
    edgeZ: number
    realWinRate: number
    realTrades: number
    placeboWrMean: number
    placeboWrStd: number
    placeboSeries: number
    calibrationSource: string
    ts: number
  } | null {
    const cutoff = Math.floor(Date.now() / 1000) - Math.floor(maxAgeSec)
    const row = this.db
      .query(
        `SELECT verdict, edge_z, real_win_rate, real_trades, placebo_wr_mean, placebo_wr_std, placebo_series, calibration_source, ts
         FROM otc_verdicts WHERE asset = ? AND strategy_key = ? AND ts >= ?
         ORDER BY ts DESC LIMIT 1`,
      )
      .get(asset, strategyKey, cutoff) as
      | { verdict: string; edge_z: number; real_win_rate: number; real_trades: number; placebo_wr_mean: number; placebo_wr_std: number; placebo_series: number; calibration_source: string; ts: number }
      | null
    if (!row) return null
    return {
      verdict: row.verdict,
      edgeZ: row.edge_z,
      realWinRate: row.real_win_rate,
      realTrades: row.real_trades,
      placeboWrMean: row.placebo_wr_mean,
      placeboWrStd: row.placebo_wr_std,
      placeboSeries: row.placebo_series,
      calibrationSource: row.calibration_source,
      ts: row.ts,
    }
  }

  listOtcVerdicts(limit = 50): { asset: string; strategyKey: string; tf: string; verdict: string; edgeZ: number; realWinRate: number; realTrades: number; placeboWrMean: number; placeboSeries: number; calibrationSource: string; ts: number }[] {
    const rows = this.db
      .query(
        `SELECT asset, strategy_key, tf, verdict, edge_z, real_win_rate, real_trades, placebo_wr_mean, placebo_series, calibration_source, ts
         FROM otc_verdicts ORDER BY ts DESC LIMIT ?`,
      )
      .all(limit) as { asset: string; strategy_key: string; tf: string; verdict: string; edge_z: number; real_win_rate: number; real_trades: number; placebo_wr_mean: number; placebo_series: number; calibration_source: string; ts: number }[]
    return rows.map((r) => ({
      asset: r.asset,
      strategyKey: r.strategy_key,
      tf: r.tf,
      verdict: r.verdict,
      edgeZ: r.edge_z,
      realWinRate: r.real_win_rate,
      realTrades: r.real_trades,
      placeboWrMean: r.placebo_wr_mean,
      placeboSeries: r.placebo_series,
      calibrationSource: r.calibration_source,
      ts: r.ts,
    }))
  }

  /** Soak-report support: OTC verdicts (walk-forward placebo tests, written
   *  by /otc_defense_run - NOT every check() consult, which isn't persisted
   *  anywhere) recorded at or after sinceTs, oldest first. */
  listOtcVerdictsSince(sinceTs: number, limit = 5000): { asset: string; strategyKey: string; verdict: string; ts: number }[] {
    const rows = this.db
      .query(`SELECT asset, strategy_key, verdict, ts FROM otc_verdicts WHERE ts >= ? ORDER BY ts ASC LIMIT ?`)
      .all(sinceTs, limit) as { asset: string; strategy_key: string; verdict: string; ts: number }[]
    return rows.map((r) => ({ asset: r.asset, strategyKey: r.strategy_key, verdict: r.verdict, ts: r.ts }))
  }

  /** Keep the verdict ledger bounded - called on plugin start. */
  pruneOtcVerdicts(keep = 500): void {
    this.db.run(
      `DELETE FROM otc_verdicts WHERE id NOT IN (SELECT id FROM otc_verdicts ORDER BY ts DESC, id DESC LIMIT ?)`,
      [keep],
    )
  }

  getOtcConfig(): unknown | null {
    const row = this.db.query('SELECT config FROM otc_config WHERE id = 1').get() as { config: string } | null
    if (!row) return null
    try {
      return JSON.parse(row.config)
    } catch {
      return null
    }
  }

  saveOtcConfig(config: unknown): void {
    this.db.run(
      `INSERT INTO otc_config (id, config, ts) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET config = excluded.config, ts = excluded.ts`,
      [JSON.stringify(config), Math.floor(Date.now() / 1000)],
    )
  }

  // ---------- AI Trader (LLM-reasoned decision loop) ----------

  getAiTraderConfig(): unknown | null {
    const row = this.db.query('SELECT config FROM ai_trader_config WHERE id = 1').get() as { config: string } | null
    if (!row) return null
    try {
      return JSON.parse(row.config)
    } catch {
      return null
    }
  }

  saveAiTraderConfig(config: unknown): void {
    this.db.run('INSERT INTO ai_trader_config (id, config) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config', [
      JSON.stringify(config),
    ])
  }

  /** One row per decision cycle - including every SKIP, not just acted-on
   * trades, so the shadow-mode log actually shows what the AI would have
   * done and why, not just a sparse trade history. */
  recordAiTraderDecision(d: {
    asset: string
    tf: string
    direction: 'call' | 'put' | 'skip'
    confidence: number
    expiryMin?: number
    reasoning: string
    snapshot: unknown
    live: boolean
    acted: boolean
    positionId?: string
    provider?: string
    model?: string
    error?: string
    /** Price at the moment of THIS decision - the anchor a shadow-mode
     * (non-acted) call gets graded win/loss against later, by comparing it
     * to the price at ts + expiryMin once that time has actually passed. */
    priceAtDecision?: number
    ts: number
  }): void {
    this.db.run(
      `INSERT INTO ai_trader_decisions
         (asset, tf, direction, confidence, expiry_min, reasoning, snapshot, live, acted, position_id, provider, model, error, price_at_decision, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        d.asset, d.tf, d.direction, d.confidence, d.expiryMin ?? null, d.reasoning,
        JSON.stringify(d.snapshot), d.live ? 1 : 0, d.acted ? 1 : 0,
        d.positionId ?? null, d.provider ?? null, d.model ?? null, d.error ?? null,
        d.priceAtDecision ?? null, d.ts,
      ],
    )
  }

  listAiTraderDecisions(limit = 100): {
    id: number
    asset: string
    tf: string
    direction: string
    confidence: number
    expiryMin: number | null
    reasoning: string
    snapshot: unknown
    live: boolean
    acted: boolean
    positionId: string | null
    provider: string | null
    model: string | null
    error: string | null
    priceAtDecision: number | null
    ts: number
  }[] {
    const rows = this.db
      .query(
        `SELECT id, asset, tf, direction, confidence, expiry_min, reasoning, snapshot, live, acted, position_id, provider, model, error, price_at_decision, ts
         FROM ai_trader_decisions ORDER BY ts DESC, id DESC LIMIT ?`,
      )
      .all(limit) as {
      id: number; asset: string; tf: string; direction: string; confidence: number; expiry_min: number | null
      reasoning: string; snapshot: string; live: number; acted: number; position_id: string | null
      provider: string | null; model: string | null; error: string | null; price_at_decision: number | null; ts: number
    }[]
    return rows.map((r) => ({
      id: r.id,
      asset: r.asset,
      tf: r.tf,
      direction: r.direction,
      confidence: r.confidence,
      expiryMin: r.expiry_min,
      reasoning: r.reasoning,
      snapshot: (() => {
        try {
          return JSON.parse(r.snapshot)
        } catch {
          return null
        }
      })(),
      live: Boolean(r.live),
      acted: Boolean(r.acted),
      positionId: r.position_id,
      provider: r.provider,
      model: r.model,
      error: r.error,
      priceAtDecision: r.price_at_decision,
      ts: r.ts,
    }))
  }

  /** Keep the decision log bounded - called on plugin start. */
  pruneAiTraderDecisions(keep = 1000): void {
    this.db.run(
      `DELETE FROM ai_trader_decisions WHERE id NOT IN (SELECT id FROM ai_trader_decisions ORDER BY ts DESC, id DESC LIMIT ?)`,
      [keep],
    )
  }

  /** Wipe the whole AI Trader decision log - user-initiated "clear log", not a size-bound prune. */
  clearAiTraderDecisions(): void {
    this.db.run(`DELETE FROM ai_trader_decisions`)
  }

  // ---------- alerts / journal ----------

  recordAlert(level: string, message: string, ts: number): void {
    this.db.run('INSERT INTO alerts (ts, level, message) VALUES (?, ?, ?)', [ts, level, message])
    this.pruneEventTables()
  }

  listAlerts(limit = 100): { ts: number; level: string; message: string }[] {
    return this.db
      .query('SELECT ts, level, message FROM alerts ORDER BY ts DESC LIMIT ?')
      .all(limit) as { ts: number; level: string; message: string }[]
  }

  /** Soak-report support: every alert at or after sinceTs, oldest first (so
   *  frequency counts and "repeats N times in a row" reasoning reads
   *  chronologically). Capped - a long window with a repeating error could
   *  otherwise return tens of thousands of near-identical rows. */
  listAlertsSince(sinceTs: number, limit = 20000): { ts: number; level: string; message: string }[] {
    return this.db
      .query('SELECT ts, level, message FROM alerts WHERE ts >= ? ORDER BY ts ASC LIMIT ?')
      .all(sinceTs, limit) as { ts: number; level: string; message: string }[]
  }

  // ---------- agent chat ----------

  saveChat(sessionId: string, role: string, content: string, meta?: unknown): void {
    this.db.run('INSERT INTO chat_messages (session_id, ts, role, content, meta) VALUES (?, ?, ?, ?, ?)', [
      sessionId,
      Math.floor(Date.now() / 1000),
      role,
      content,
      meta ? JSON.stringify(meta) : null,
    ])
  }

  listChat(sessionId: string, limit = 60): { ts: number; role: string; content: string }[] {
    return this.db
      .query('SELECT ts, role, content FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT ?')
      .all(sessionId, limit) as unknown as { ts: number; role: string; content: string }[]
  }

  clearChat(sessionId: string): number {
    const row = this.db.query('SELECT COUNT(*) as n FROM chat_messages WHERE session_id = ?').get(sessionId) as { n: number }
    this.db.run('DELETE FROM chat_messages WHERE session_id = ?', [sessionId])
    return row.n ?? 0
  }

  // ---------- copilot persistent memory ----------

  saveNote(kind: string, content: string, tags?: string): { id: number; ts: number } {
    const ts = Math.floor(Date.now() / 1000)
    const out = this.db
      .query('INSERT INTO copilot_notes (ts, kind, content, tags) VALUES (?, ?, ?, ?) RETURNING id, ts')
      .get(ts, kind, content, tags ?? null) as { id: number; ts: number } | null
    return { id: out?.id ?? 0, ts }
  }

  listNotes(q: string, limit = 30): { id: number; ts: number; kind: string; content: string; tags: string | null }[] {
    // AUDIT FIX (Task 58, P2): clamp raised 100 -> 500. The memory gate scans
    // rule notes and used to silently lose rules past the newest 100 notes
    // (asked for 200, silently got 100). Callers still pass explicit limits.
    const lim = Math.min(Math.max(limit, 1), 500)
    if (q) {
      const like = `%${q.toLowerCase()}%`
      return this.db
        .query(
          "SELECT id, ts, kind, content, tags FROM copilot_notes WHERE lower(content) LIKE ? OR lower(kind) LIKE ? OR lower(coalesce(tags,'')) LIKE ? ORDER BY id DESC LIMIT ?"
        )
        .all(like, like, like, lim) as unknown as { id: number; ts: number; kind: string; content: string; tags: string | null }[]
    }
    return this.db
      .query('SELECT id, ts, kind, content, tags FROM copilot_notes ORDER BY id DESC LIMIT ?')
      .all(lim) as unknown as { id: number; ts: number; kind: string; content: string; tags: string | null }[]
  }

  deleteNote(id: number): boolean {
    const res = this.db.run('DELETE FROM copilot_notes WHERE id = ?', [id])
    return res.changes > 0
  }

  // ---------- autopilot bots ----------

  saveBot(bot: BotConfig): void {
    const now = Math.floor(Date.now() / 1000)
    const existing = this.db.query('SELECT created_ts FROM bots WHERE id = ?').get(bot.id) as { created_ts: number } | null
    this.db.run(
      'INSERT INTO bots (id, config, created_ts, updated_ts) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config, updated_ts = excluded.updated_ts',
      [bot.id, JSON.stringify(bot), existing?.created_ts ?? now, now]
    )
  }

  deleteBot(id: string): boolean {
    const res = this.db.run('DELETE FROM bots WHERE id = ?', [id])
    return res.changes > 0
  }

  listBots(): { bot: BotConfig; createdTs: number }[] {
    const rows = this.db.query('SELECT config, created_ts FROM bots ORDER BY created_ts ASC').all() as {
      config: string
      created_ts: number
    }[]
    return rows.map((r) => {
      try {
        return { bot: JSON.parse(r.config) as BotConfig, createdTs: r.created_ts }
      } catch {
        // corrupted row - drop it rather than poison the fleet
        this.db.run('DELETE FROM bots WHERE config = ?', [r.config])
        return null
      }
    }).filter((x): x is { bot: BotConfig; createdTs: number } => x !== null)
  }

  /** Journal rows for one bot (positions tagged note = bot:{id}). */
  botJournal(botId: string, limit = 200): Position[] {
    const rows = this.db
      .query("SELECT * FROM positions WHERE note = ? ORDER BY ts_open DESC LIMIT ?")
      .all(`bot:${botId}`, limit) as Record<string, unknown>[]
    return rows.map((r) => this.rowToPosition(r))
  }

  // ---------- lab strategies (AI-learned custom specs) ----------

  saveLabStrategy(row: { id: string; spec: unknown; asset: string; tf: string; stats?: unknown }): void {
    const now = Math.floor(Date.now() / 1000)
    const existing = this.db.query('SELECT created_ts FROM lab_strategies WHERE id = ?').get(row.id) as { created_ts: number } | null
    this.db.run(
      'INSERT INTO lab_strategies (id, spec, asset, tf, stats, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET spec = excluded.spec, asset = excluded.asset, tf = excluded.tf, stats = excluded.stats, updated_ts = excluded.updated_ts',
      [row.id, JSON.stringify(row.spec), row.asset, row.tf, row.stats ? JSON.stringify(row.stats) : null, existing?.created_ts ?? now, now]
    )
  }

  deleteLabStrategy(id: string): boolean {
    const res = this.db.run('DELETE FROM lab_strategies WHERE id = ?', [id])
    return res.changes > 0
  }

  /** Wipes the entire AI Lab-learned strategy library in one shot - the
   * backing table for the "Delete all" button, not a per-row loop, so it
   * can't half-fail partway through a large library. Returns how many rows
   * were actually removed. */
  deleteAllLabStrategies(): number {
    const res = this.db.run('DELETE FROM lab_strategies')
    return res.changes
  }

  listLabStrategies(): { id: string; spec: unknown; asset: string; tf: string; stats: unknown; createdTs: number; updatedTs: number }[] {
    const rows = this.db
      .query('SELECT id, spec, asset, tf, stats, created_ts, updated_ts FROM lab_strategies ORDER BY updated_ts DESC')
      .all() as { id: string; spec: string; asset: string; tf: string; stats: string | null; created_ts: number; updated_ts: number }[]
    return rows
      .map((r) => {
        try {
          return { id: r.id, spec: JSON.parse(r.spec), asset: r.asset, tf: r.tf, stats: r.stats ? JSON.parse(r.stats) : null, createdTs: r.created_ts, updatedTs: r.updated_ts }
        } catch {
          this.db.run('DELETE FROM lab_strategies WHERE id = ?', [r.id])
          return null
        }
      })
      .filter((x): x is { id: string; spec: unknown; asset: string; tf: string; stats: unknown; createdTs: number; updatedTs: number } => x !== null)
  }

  // ---------- alert rules ----------

  saveAlertRule(rule: AlertRule): void {
    const now = Math.floor(Date.now() / 1000)
    const existing = this.db.query('SELECT created_ts FROM alert_rules WHERE id = ?').get(rule.id) as { created_ts: number } | null
    this.db.run(
      'INSERT INTO alert_rules (id, config, created_ts, updated_ts) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config, updated_ts = excluded.updated_ts',
      [rule.id, JSON.stringify(rule), existing?.created_ts ?? now, now]
    )
  }

  deleteAlertRule(id: string): boolean {
    const res = this.db.run('DELETE FROM alert_rules WHERE id = ?', [id])
    return res.changes > 0
  }

  listAlertRules(): { rule: AlertRule; createdTs: number }[] {
    const rows = this.db.query('SELECT config, created_ts FROM alert_rules ORDER BY created_ts ASC').all() as {
      config: string
      created_ts: number
    }[]
    return rows
      .map((r) => {
        try {
          return { rule: JSON.parse(r.config) as AlertRule, createdTs: r.created_ts }
        } catch {
          // corrupted row - drop it rather than poison the evaluator
          this.db.run('DELETE FROM alert_rules WHERE config = ?', [r.config])
          return null
        }
      })
      .filter((x): x is { rule: AlertRule; createdTs: number } => x !== null)
  }

  // ---------- sentinel (risk governance) ----------

  /** Persisted sentinel config blob (limits + breakers + high-water mark). */
  getSentinelState(): { config: unknown; hwm: number } | null {
    const row = this.db.query('SELECT config, hwm FROM risk_config WHERE id = 1').get() as { config: string; hwm: number } | null
    if (!row) return null
    try {
      return { config: JSON.parse(row.config), hwm: row.hwm }
    } catch {
      return null
    }
  }

  saveSentinelState(config: unknown, hwm: number): void {
    this.db.run(
      'INSERT INTO risk_config (id, config, hwm) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config, hwm = excluded.hwm',
      [JSON.stringify(config), hwm]
    )
  }

  recordRiskEvent(kind: string, message: string, ts: number): void {
    this.db.run('INSERT INTO risk_events (ts, kind, message) VALUES (?, ?, ?)', [ts, kind, message])
    this.pruneEventTables()
  }

  listRiskEvents(limit = 50): { ts: number; kind: string; message: string }[] {
    return this.db
      .query('SELECT ts, kind, message FROM risk_events ORDER BY id DESC LIMIT ?')
      .all(limit) as { ts: number; kind: string; message: string }[]
  }

  // ---------- os mode (human-in-the-loop governor) ----------

  /** Persisted OS mode row: mode + last change reason + auto-trader config blob. */
  getOsMode(): { mode: string; reason: string | null; ts: number; config: unknown } | null {
    const row = this.db.query('SELECT mode, reason, ts, config FROM os_mode WHERE id = 1').get() as {
      mode: string
      reason: string | null
      ts: number
      config: string | null
    } | null
    if (!row) return null
    let config: unknown = null
    try {
      config = row.config ? JSON.parse(row.config) : null
    } catch {
      config = null
    }
    return { mode: row.mode, reason: row.reason, ts: row.ts, config }
  }

  saveOsMode(mode: string, reason: string, ts: number, config: unknown): void {
    this.db.run(
      'INSERT INTO os_mode (id, mode, reason, ts, config) VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, reason = excluded.reason, ts = excluded.ts, config = excluded.config',
      [mode, reason, ts, config === null ? null : JSON.stringify(config)]
    )
  }

  // ---------- meta trader (plugins/metatrader.ts) ----------
  // Same single-row JSON-blob shape as watchdog_config below - meta trader's
  // config is persisted/restored exactly like the auto-trader's, just under
  // its own table so the two never collide.

  getMetaTraderConfig(): unknown | null {
    const row = this.db.query('SELECT config FROM meta_trader_config WHERE id = 1').get() as { config: string } | null
    if (!row) return null
    try {
      return JSON.parse(row.config)
    } catch {
      return null
    }
  }

  saveMetaTraderConfig(config: unknown): void {
    this.db.run('INSERT INTO meta_trader_config (id, config) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config', [
      JSON.stringify(config),
    ])
  }

  // ---------- cfd trader (plugins/cfdtrader.ts) ----------
  getCfdTraderConfig(): unknown | null {
    const row = this.db.query('SELECT config FROM cfd_trader_config WHERE id = 1').get() as { config: string } | null
    if (!row) return null
    try { return JSON.parse(row.config) } catch { return null }
  }

  saveCfdTraderConfig(config: unknown): void {
    this.db.run('INSERT INTO cfd_trader_config (id, config) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config', [JSON.stringify(config)])
  }

  /** Move an OPEN paper CFD's stop/target (percent-of-entry, the engine's own unit) - breakeven / trailing. */
  updateCfdLevels(id: string, patch: { tp?: number; sl?: number }): void {
    const sets: string[] = [], vals: (number | string)[] = []
    if (patch.tp !== undefined) { sets.push('tp = ?'); vals.push(patch.tp) }
    if (patch.sl !== undefined) { sets.push('sl = ?'); vals.push(patch.sl) }
    if (!sets.length) return
    vals.push(id)
    this.db.run(`UPDATE positions SET ${sets.join(', ')} WHERE id = ? AND status = 'open'`, vals)
  }

  // ---------- omni trader (plugins/omnitrader.ts) ----------
  // Same single-row JSON-blob shape as meta trader's config above - its own
  // table so the two engines' persisted config never collide.

  getOmniTraderConfig(): unknown | null {
    const row = this.db.query('SELECT config FROM omni_trader_config WHERE id = 1').get() as { config: string } | null
    if (!row) return null
    try {
      return JSON.parse(row.config)
    } catch {
      return null
    }
  }

  saveOmniTraderConfig(config: unknown): void {
    this.db.run('INSERT INTO omni_trader_config (id, config) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config', [
      JSON.stringify(config),
    ])
  }

  // ---------- brain trader (plugins/braintrader.ts) ----------
  // Config (single JSON row) plus the rolling decision log (last ~300 decisions, one JSON row) so shadow results survive restarts.

  getBrainTraderConfig(): unknown | null {
    const row = this.db.query('SELECT config FROM brain_trader_config WHERE id = 1').get() as { config: string } | null
    if (!row) return null
    try {
      return JSON.parse(row.config)
    } catch {
      return null
    }
  }

  saveBrainTraderConfig(config: unknown): void {
    this.db.run('INSERT INTO brain_trader_config (id, config) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config', [JSON.stringify(config)])
  }

  getBrainTraderLog(): unknown[] | null {
    const row = this.db.query('SELECT log FROM brain_trader_log WHERE id = 1').get() as { log: string } | null
    if (!row) return null
    try {
      const v = JSON.parse(row.log)
      return Array.isArray(v) ? v : null
    } catch {
      return null
    }
  }

  saveBrainTraderLog(log: unknown[]): void {
    this.db.run('INSERT INTO brain_trader_log (id, log) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET log = excluded.log', [JSON.stringify(log)])
  }

  // ---------- watchdog (strategy health) ----------

  getWatchdogConfig(): unknown | null {
    const row = this.db.query('SELECT config FROM watchdog_config WHERE id = 1').get() as { config: string } | null
    if (!row) return null
    try {
      return JSON.parse(row.config)
    } catch {
      return null
    }
  }

  saveWatchdogConfig(config: unknown): void {
    this.db.run('INSERT INTO watchdog_config (id, config) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config', [
      JSON.stringify(config),
    ])
  }

  getWatchdogStates(): { botId: string; state: unknown; updatedTs: number }[] {
    const rows = this.db.query('SELECT bot_id, state, updated_ts FROM watchdog_state').all() as {
      bot_id: string
      state: string
      updated_ts: number
    }[]
    return rows.map((r) => {
      try {
        return { botId: r.bot_id, state: JSON.parse(r.state), updatedTs: r.updated_ts }
      } catch {
        // corrupted row - drop it rather than poison the health engine
        this.db.run('DELETE FROM watchdog_state WHERE bot_id = ?', [r.bot_id])
        return null
      }
    }).filter((x): x is { botId: string; state: unknown; updatedTs: number } => x !== null)
  }

  saveWatchdogState(botId: string, state: unknown): void {
    this.db.run(
      'INSERT INTO watchdog_state (bot_id, state, updated_ts) VALUES (?, ?, ?) ON CONFLICT(bot_id) DO UPDATE SET state = excluded.state, updated_ts = excluded.updated_ts',
      [botId, JSON.stringify(state), Math.floor(Date.now() / 1000)]
    )
  }

  deleteWatchdogState(botId: string): void {
    this.db.run('DELETE FROM watchdog_state WHERE bot_id = ?', [botId])
  }

  recordWatchdogEvent(botId: string, kind: string, message: string, ts: number): void {
    this.db.run('INSERT INTO watchdog_events (ts, bot_id, kind, message) VALUES (?, ?, ?, ?)', [ts, botId, kind, message])
    this.pruneEventTables()
  }

  private eventInsertCounter = 0

  /** AUDIT FIX (Task 58, P2): alerts / risk_events / watchdog_events grew
   * forever (every bus alert INSERTs; watchdog+sentinel events double-write
   * two tables each; an alert-storm rule could grow them per tick). Keep 14
   * days + hard row caps, checked on a cheap counter instead of every insert. */
  private pruneEventTables(): void {
    this.eventInsertCounter++
    if (this.eventInsertCounter % 500 !== 0) return
    const cutoff = Math.floor(Date.now() / 1000) - 14 * 86400
    try {
      this.db.run('DELETE FROM alerts WHERE ts < ?', [cutoff])
      this.db.run('DELETE FROM risk_events WHERE ts < ?', [cutoff])
      this.db.run('DELETE FROM watchdog_events WHERE ts < ?', [cutoff])
      this.db.run('DELETE FROM alerts WHERE id NOT IN (SELECT id FROM alerts ORDER BY id DESC LIMIT 50000)')
      this.db.run('DELETE FROM risk_events WHERE id NOT IN (SELECT id FROM risk_events ORDER BY id DESC LIMIT 20000)')
      this.db.run('DELETE FROM watchdog_events WHERE id NOT IN (SELECT id FROM watchdog_events ORDER BY id DESC LIMIT 20000)')
    } catch {
      // pruning is best-effort housekeeping
    }
  }

  listWatchdogEvents(limit = 50): { ts: number; bot_id: string; kind: string; message: string }[] {
    return this.db
      .query('SELECT ts, bot_id, kind, message FROM watchdog_events ORDER BY id DESC LIMIT ?')
      .all(limit) as { ts: number; bot_id: string; kind: string; message: string }[]
  }

  // ---------- candles archive (deep history) ----------

  /** Batched UPSERT of closed candles. Rows may overlap existing keys - PK dedupes. */
  saveCandles(rows: { asset: string; tf: string; time: number; open: number; high: number; low: number; close: number; volume: number }[]): void {
    if (!rows.length) return
    const stmt = this.db.prepare(
      'INSERT INTO candles_archive (asset, tf, time, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(asset, tf, time) DO UPDATE SET open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close, volume = excluded.volume'
    )
    const tx = this.db.transaction((batch: typeof rows) => {
      for (const r of batch) stmt.run(r.asset, r.tf, r.time, r.open, r.high, r.low, r.close, r.volume)
    })
    for (let i = 0; i < rows.length; i += 500) tx(rows.slice(i, i + 500))
  }

  /** Newest `limit` archived candles for one asset|tf, ascending by time. */
  getCandlesArchive(asset: string, tf: string, limit: number): Candle[] {
    const rows = this.db
      .query('SELECT time, open, high, low, close, volume FROM candles_archive WHERE asset = ? AND tf = ? ORDER BY time DESC LIMIT ?')
      .all(asset, tf, Math.max(1, Math.min(limit, 40_000))) as { time: number; open: number; high: number; low: number; close: number; volume: number }[]
    return rows.reverse().map((r) => ({ time: r.time, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume }))
  }

  /** the newest `limit` archived bars at or before `end` (ascending) */
  getCandlesArchiveBefore(asset: string, tf: string, end: number, limit: number): Candle[] {
    return (this.db.query('SELECT time, open, high, low, close, volume FROM candles_archive WHERE asset = ? AND tf = ? AND time <= ? ORDER BY time DESC LIMIT ?').all(asset, tf, end, limit) as Candle[]).reverse()
  }

  /** File archived candles / ticks of one name under another, `chunk` rows at a time (call until it returns 0). Rows newer than `before` (epoch seconds) stay. */
  moveArchive(from: string, to: string, before: number, chunk = 5000): number {
    const c = this.db.prepare('UPDATE OR REPLACE candles_archive SET asset = ? WHERE rowid IN (SELECT rowid FROM candles_archive WHERE asset = ? AND time < ? LIMIT ?)').run(to, from, before, chunk).changes
    if (c) return c
    return this.db.prepare('UPDATE OR REPLACE ticks_archive SET asset = ? WHERE rowid IN (SELECT rowid FROM ticks_archive WHERE asset = ? AND ts < ? LIMIT ?)').run(to, from, before * 1000, chunk).changes
  }

  /** Delete specific archived rows (the sim-bar cleaner). Returns how many rows were removed. */
  deleteCandleRows(asset: string, tf: string, times: number[]): number {
    if (!times.length) return 0
    const stmt = this.db.prepare('DELETE FROM candles_archive WHERE asset = ? AND tf = ? AND time = ?')
    let n = 0
    const tx = this.db.transaction((batch: number[]) => { for (const t of batch) n += Number(stmt.run(asset, tf, t).changes) })
    for (let i = 0; i < times.length; i += 500) tx(times.slice(i, i + 500))
    return n
  }

  archiveCount(asset: string, tf: string): number {
    const row = this.db.query('SELECT COUNT(*) n FROM candles_archive WHERE asset = ? AND tf = ?').get(asset, tf) as { n: number }
    return row.n
  }

  /** The [oldest, newest] timestamp window actually backed by REAL archived
   * bars for one asset|tf, or null if it has none. market-data.ts's
   * buildSeries() layers [synthetic prehistory][real archive][synthetic
   * gap-fill] around this range - any candle whose time falls outside
   * [oldest, newest] is a deterministic synthetic fill, not a real traded
   * bar. Backtests/sweeps use this to report what fraction of the window
   * they actually ran against is real market history vs the simulator. */
  archiveBounds(asset: string, tf: string): { oldest: number; newest: number; n: number } | null {
    const row = this.db
      .query('SELECT MIN(time) oldest, MAX(time) newest, COUNT(*) n FROM candles_archive WHERE asset = ? AND tf = ?')
      .get(asset, tf) as { oldest: number | null; newest: number | null; n: number }
    if (row.oldest === null || row.newest === null || row.n === 0) return null
    return { oldest: row.oldest, newest: row.newest, n: row.n }
  }

  /** Per-asset archive depth across EVERY timeframe it has any bars for - the
   * targeted counterpart to archiveStats()'s global top-12, which only shows
   * the busiest asset|tf keys overall and silently drops a thin instrument
   * entirely (missing from that list is NOT proof of zero bars - it just
   * means it didn't make the top 12 across the whole archive). Use this to
   * actually answer "does asset X have bars at tf Y" for any instrument. */
  archiveStatsForAsset(asset: string): { asset: string; perTf: { tf: string; n: number; oldest: number; newest: number }[] } {
    const rows = this.db
      .query('SELECT tf, COUNT(*) n, MIN(time) oldest, MAX(time) newest FROM candles_archive WHERE asset = ? GROUP BY tf ORDER BY n DESC')
      .all(asset) as { tf: string; n: number; oldest: number; newest: number }[]
    return { asset, perTf: rows }
  }

  archiveStats(): {
    rows: number
    keys: number
    top: { asset: string; tf: string; n: number; oldest: number; newest: number }[]
    perTf: { tf: string; n: number }[]
  } {
    const tot = this.db.query('SELECT COUNT(*) n, COUNT(DISTINCT asset || "|" || tf) k FROM candles_archive').get() as { n: number; k: number }
    const top = this.db
      .query('SELECT asset, tf, COUNT(*) n, MIN(time) oldest, MAX(time) newest FROM candles_archive GROUP BY asset, tf ORDER BY n DESC LIMIT 12')
      .all() as { asset: string; tf: string; n: number; oldest: number; newest: number }[]
    const perTf = this.db.query('SELECT tf, COUNT(*) n FROM candles_archive GROUP BY tf').all() as { tf: string; n: number }[]
    return { rows: tot.n, keys: tot.k, top, perTf }
  }

  // ---------- ticks archive (raw price-change stream, Phase 2b of the MRC
  // offline-validation work: candles_archive alone can't back-test
  // tick-fidelity-only measurements like path_efficiency/reversal_count -
  // see otcfootprint.ts's queueArchive() for the write-behind that feeds
  // this table from the SAME de-duped price-change buffer every tick-aware
  // strategy/indicator already reads, so what's archived here is exactly
  // what the live engine saw, not a separate sample.) ----------

  /** Batched UPSERT of raw (asset, ts, price) ticks. Rows may overlap
   * existing keys - PK (asset, ts) dedupes, same convention as
   * saveCandles(). */
  saveTicks(rows: { asset: string; ts: number; price: number; bid?: number; ask?: number; qb?: number; qa?: number }[]): void {
    if (!rows.length) return
    const stmt = this.db.prepare(
      'INSERT INTO ticks_archive (asset, ts, price, bid, ask, qb, qa) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(asset, ts) DO UPDATE SET price = excluded.price, bid = excluded.bid, ask = excluded.ask, qb = excluded.qb, qa = excluded.qa'
    )
    const tx = this.db.transaction((batch: typeof rows) => {
      for (const r of batch) stmt.run(r.asset, r.ts, r.price, r.bid ?? null, r.ask ?? null, r.qb ?? null, r.qa ?? null)
    })
    for (let i = 0; i < rows.length; i += 500) tx(rows.slice(i, i + 500))
  }

  /** Archived ticks for one asset, ascending by ts (ms epoch). `sinceTs`
   * (ms) is optional - omit for the newest `limit` ticks. */
  getTicksArchive(asset: string, limit: number, sinceTs?: number): { ts: number; price: number; bid?: number | null; ask?: number | null; qb?: number | null; qa?: number | null }[] {
    const cap = Math.max(1, Math.min(limit, 2_000_000))
    const rows =
      sinceTs === undefined
        ? (this.db
            .query('SELECT ts, price, bid, ask, qb, qa FROM ticks_archive WHERE asset = ? ORDER BY ts DESC LIMIT ?')
            .all(asset, cap) as { ts: number; price: number }[])
        : (this.db
            .query('SELECT ts, price, bid, ask, qb, qa FROM ticks_archive WHERE asset = ? AND ts >= ? ORDER BY ts ASC LIMIT ?')
            .all(asset, sinceTs, cap) as { ts: number; price: number }[])
    return sinceTs === undefined ? rows.reverse() : rows
  }

  ticksArchiveStats(): { rows: number; assets: number; top: { asset: string; n: number; oldest: number; newest: number }[] } {
    const tot = this.db.query('SELECT COUNT(*) n, COUNT(DISTINCT asset) k FROM ticks_archive').get() as { n: number; k: number }
    const top = this.db
      .query('SELECT asset, COUNT(*) n, MIN(ts) oldest, MAX(ts) newest FROM ticks_archive GROUP BY asset ORDER BY n DESC LIMIT 12')
      .all() as { asset: string; n: number; oldest: number; newest: number }[]
    return { rows: tot.n, assets: tot.k, top }
  }

  /** Trim every asset to its newest `cap` ticks. Same shape as
   * pruneArchive() below, one dimension narrower (no `tf`). */
  pruneTicksArchive(cap: number): number {
    const over = this.db.query('SELECT asset, COUNT(*) n FROM ticks_archive GROUP BY asset HAVING n > ?').all(cap) as { asset: string; n: number }[]
    if (!over.length) return 0
    const del = this.db.prepare(
      'DELETE FROM ticks_archive WHERE asset = ? AND ts <= (SELECT ts FROM ticks_archive WHERE asset = ? ORDER BY ts DESC LIMIT 1 OFFSET ?)'
    )
    const tx = this.db.transaction((batch: typeof over) => {
      let n = 0
      for (const k of batch) n += del.run(k.asset, k.asset, cap - 1).changes
      return n
    })
    return tx(over)
  }

  /** Trim every asset|tf key to its newest `cap` bars; `perTf` gives a timeframe its own cap (1m keeps about a month). Returns removed rows. */
  pruneArchive(cap: number, perTf: Record<string, number> = {}): number {
    const over = this.db
      .query('SELECT asset, tf, COUNT(*) n FROM candles_archive GROUP BY asset, tf HAVING n > ?')
      .all(Math.min(cap, ...Object.values(perTf))) as { asset: string; tf: string; n: number }[]
    if (!over.length) return 0
    const del = this.db.prepare(
      'DELETE FROM candles_archive WHERE asset = ? AND tf = ? AND time <= (SELECT time FROM candles_archive WHERE asset = ? AND tf = ? ORDER BY time DESC LIMIT 1 OFFSET ?)'
    )
    const tx = this.db.transaction((batch: typeof over) => {
      let n = 0
      for (const k of batch) { const c = perTf[k.tf] ?? cap; if (k.n > c) n += del.run(k.asset, k.tf, k.asset, k.tf, c).changes }
      return n
    })
    return tx(over)
  }

  stats(): { trades: number; wins: number; losses: number; netPnl: number } {
    const row = this.db
      .query(
        `SELECT COUNT(*) as trades,
                SUM(CASE WHEN status = 'won' THEN 1 ELSE 0 END) as wins,
                SUM(CASE WHEN status = 'lost' THEN 1 ELSE 0 END) as losses,
                COALESCE(SUM(pnl), 0) as netPnl
         FROM positions WHERE status != 'open'`
      )
      .get() as { trades: number; wins: number | null; losses: number | null; netPnl: number }
    return { trades: row.trades, wins: row.wins ?? 0, losses: row.losses ?? 0, netPnl: row.netPnl }
  }

  /** Closed positions with optional note-prefix filter (e.g. 'bot:' for autopilot trades). */
  journal(notePrefix?: string, limit = 500): Position[] {
    const rows = (
      notePrefix
        ? this.db.query("SELECT * FROM positions WHERE status != 'open' AND note LIKE ? ORDER BY ts_open DESC LIMIT ?").all(`${notePrefix}%`, limit)
        : this.db.query("SELECT * FROM positions WHERE status != 'open' ORDER BY ts_open DESC LIMIT ?").all(limit)
    ) as Record<string, unknown>[]
    return rows.map((r) => this.rowToPosition(r)).reverse()
  }
}
