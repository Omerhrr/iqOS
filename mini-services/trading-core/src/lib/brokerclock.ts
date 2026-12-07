// IQAIR//OS - THE BROKER'S CLOCK.
// An option's real length is decided by the BROKER's clock, not this PC's: IQ expires turbo/binary options on a minute boundary at least 30 s after the order lands, so the same
// "1 min" order runs anywhere from ~30 s to ~90 s depending on which second (on the BROKER's clock) it arrives. Everything time-critical therefore reads brokerNowMs() instead of Date.now().
// brokerNowMs() = this machine's clock + a measured offset to IQ's server clock (the sidecar reads IQ's own timeSync stream and serves it on /clock; this module samples it every few
// seconds and keeps the lowest-latency sample). Until the first sample arrives the offset is 0, i.e. exactly the old behaviour.
// A TIME ZONE is not a clock error: an epoch timestamp is identical everywhere. IQ's platform shows its clock in the user's zone (UTC+1 here), iqOS shows UTC - the SAME instant. iqZoneHours()
// is only the zone used when a script asks for the platform's displayed time (`timing.iqHour()` / `timing.iqClock()`); it never shifts the maths.
let offsetMs = 0
let synced = false
let lastSyncAt = 0
let lastRttMs = 0
let oneWayMs = 150 // order lead: how long before the wanted second the order must LEAVE so it ARRIVES on it (EMA of half the measured order round trip)
let zoneHours = 1
let samples: Array<{ at: number; rtt: number; off: number }> = []

export function brokerNowMs(): number { return Date.now() + offsetMs }
export function brokerOffsetMs(): number { return offsetMs }
export function brokerSynced(): boolean { return synced }
export function iqZoneHours(): number { return zoneHours }
export function setIqZoneHours(h: number): void { if (Number.isFinite(h) && h >= -12 && h <= 14) zoneHours = h }
/** how far ahead of the wanted second an order must be sent (ms) */
export function orderLeadMs(): number { return oneWayMs }
export function noteOrderRtt(rtt: number): void {
  if (!Number.isFinite(rtt) || rtt <= 0 || rtt > 5000) return
  oneWayMs = Math.min(800, Math.max(20, Math.round(oneWayMs * 0.7 + (rtt / 2) * 0.3)))
}
/** feed one measurement: `serverMs` = the broker clock read at some instant between `t0` and `t1` (local ms). Keeps the lowest-latency sample of the last 60 s (the one with the least network noise). */
export function noteBrokerSample(serverMs: number, t0: number, t1: number): void {
  if (!Number.isFinite(serverMs) || !(t1 >= t0)) return
  const rtt = t1 - t0
  samples.push({ at: t1, rtt, off: serverMs - (t0 + t1) / 2 })
  samples = samples.filter((s) => t1 - s.at <= 60_000)
  let best = samples[0]
  for (const s of samples) if (s.rtt < best.rtt) best = s
  offsetMs = Math.round(best.off)
  lastRttMs = best.rtt
  synced = true
  lastSyncAt = t1
}
export function resetBrokerClock(): void { offsetMs = 0; synced = false; lastSyncAt = 0; lastRttMs = 0; samples = []; oneWayMs = 150 }
export function brokerClockInfo(): { synced: boolean; offsetMs: number; ageSec: number | null; sampleRttMs: number; orderLeadMs: number; zoneHours: number; brokerNow: string; localNow: string } {
  const now = Date.now()
  return { synced, offsetMs, ageSec: synced ? Math.round((now - lastSyncAt) / 100) / 10 : null, sampleRttMs: lastRttMs, orderLeadMs: oneWayMs, zoneHours, brokerNow: new Date(now + offsetMs).toISOString(), localNow: new Date(now).toISOString() }
}
/** one sync round trip against the sidecar's /clock */
export async function syncBrokerClock(baseUrl: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
  try {
    const t0 = Date.now()
    const res = await fetchFn(`${baseUrl.replace(/\/$/, '')}/clock`, { signal: AbortSignal.timeout(2500) })
    const t1 = Date.now()
    const j = (await res.json()) as { ok?: boolean; data?: { serverMs?: number | null }; serverMs?: number | null }
    const serverMs = j.data?.serverMs ?? j.serverMs
    if (typeof serverMs !== 'number') return false
    noteBrokerSample(serverMs, t0, t1)
    return true
  } catch { return false }
}
let timer: ReturnType<typeof setInterval> | null = null
export function startBrokerClockSync(getUrl: () => string, everyMs = 4000): void {
  if (timer) return
  const tick = (): void => { const u = getUrl(); if (u) void syncBrokerClock(u) }
  timer = setInterval(tick, everyMs)
  tick()
}
/** resolve at the given BROKER-clock instant: coarse timer first, then a spin for the last few ms (the event loop must not be busy elsewhere for this to be exact - heavy work lives on worker threads) */
export async function sleepUntilBroker(targetMs: number): Promise<void> {
  for (;;) {
    const d = targetMs - brokerNowMs()
    if (d <= 0) return
    if (d > 25) { await new Promise((r) => setTimeout(r, d - 20)); continue }
    const end = performance.now() + d
    while (performance.now() < end) { /* spin */ }
    return
  }
}
