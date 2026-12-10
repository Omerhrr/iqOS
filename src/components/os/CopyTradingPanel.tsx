'use client'

// IQAIR//OS - Copy Trading tab
// Add other IQ Option accounts (login once), activate them, and every LIVE order this account places is repeated on each activated account.
// Each follower runs in its own sidecar session (kernel plugins/copytrade.ts); passwords are used for the login call only and never stored.
// A failed copy is shown here and never retried (a late retry would enter at a different price).

import { useCallback, useEffect, useRef, useState } from 'react'
import { addCopyFollower, getCopyTrade, reconnectCopyFollower, removeCopyFollower, setCopyFollowerBalance, setCopyMaster, updateCopyFollower, type CopyFollower, type CopyStakeKind, type CopyTradeState } from '@/lib/os/client'

interface Props { onError?: (msg: string) => void }

const POLL_MS = 6000
const STAKE_KINDS: { id: CopyStakeKind; label: string; hint: string }[] = [
  { id: 'same', label: 'same as mine', hint: 'stakes exactly what my trade stakes' },
  { id: 'mult', label: 'multiplier', hint: 'my stake x value (0.5 = half, 2 = double)' },
  { id: 'fixed', label: 'fixed amount', hint: 'always this amount, whatever I stake' },
]
const inputCls = 'rounded border border-[#2a3750] bg-[#080d16] px-1.5 py-1 font-mono text-[11px] text-[#cbd5e6] outline-none focus:border-[#4b6fb0]'
const btn = 'rounded border border-[#2a3750] bg-[#141d2e] px-2 py-1 font-mono text-[10px] uppercase text-[#9fb0cc] hover:border-[#4b6fb0] hover:text-white disabled:opacity-40'
const money = (x?: number) => (typeof x === 'number' ? x.toLocaleString(undefined, { maximumFractionDigits: 2 }) : 'n/a')
const stakeText = (f: CopyFollower) => (f.stake.kind === 'same' ? 'same as mine' : f.stake.kind === 'mult' ? `${f.stake.value}x mine` : `fixed ${f.stake.value}`) + (f.maxStake > 0 ? `, max ${f.maxStake}` : '')

export default function CopyTradingPanel({ onError }: Props) {
  const [st, setSt] = useState<CopyTradeState | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const alive = useRef(true)
  // add form
  const [label, setLabel] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [mode, setMode] = useState<'PRACTICE' | 'REAL'>('PRACTICE')
  const [kind, setKind] = useState<CopyStakeKind>('same')
  const [value, setValue] = useState('1')
  const [maxStake, setMaxStake] = useState('')
  // per-follower inline editors
  const [reconId, setReconId] = useState<string | null>(null)
  const [reconPw, setReconPw] = useState('')
  const [editId, setEditId] = useState<string | null>(null)
  const [eKind, setEKind] = useState<CopyStakeKind>('same')
  const [eValue, setEValue] = useState('1')
  const [eMax, setEMax] = useState('')

  const refresh = useCallback(async () => {
    try { const r = await getCopyTrade(); if (alive.current) setSt(r) } catch (e) { if (alive.current) onError?.(`copy trading: ${(e as Error).message}`) }
  }, [onError])
  useEffect(() => { alive.current = true; void refresh(); const t = setInterval(() => void refresh(), POLL_MS); return () => { alive.current = false; clearInterval(t) } }, [refresh])

  const run = async (key: string, fn: () => Promise<{ ok: boolean; error?: string }>, okMsg?: string) => {
    setBusy(key); setMsg(null)
    try { const r = await fn(); if (!r.ok) setMsg(r.error ?? 'failed'); else if (okMsg) setMsg(okMsg); await refresh() } catch (e) { setMsg((e as Error).message) } finally { setBusy(null) }
  }

  const add = () => run('add', async () => {
    const r = await addCopyFollower({ label: label.trim() || undefined, email: email.trim(), password, balanceMode: mode, stake: { kind, value: Number(value) || 1 }, maxStake: Number(maxStake) || 0 })
    if (r.ok) { setPassword(''); setEmail(''); setLabel('') }
    return r
  }, 'account added - it is NOT active yet. Switch it on below when you are ready.')

  const activeCount = st?.followers.filter((f) => f.enabled).length ?? 0

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-auto p-2 font-mono text-[11px] text-[#9fb0cc]">
      <div className="flex flex-wrap items-center gap-3 rounded border border-[#1c2739] bg-[#0a101b] p-2">
        <div>
          <div className="text-[12px] text-white">Copy trading</div>
          <div className="text-[10px] text-[#7c8aa5]">Every live order I place is repeated on each activated account below, at the same moment.</div>
        </div>
        <button type="button" disabled={busy !== null || !st} onClick={() => void run('master', () => setCopyMaster(!st?.master), st?.master ? 'copy trading OFF' : 'copy trading ON')}
          className={`ml-auto rounded border px-3 py-1 text-[11px] uppercase ${st?.master ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300' : 'border-[#2a3750] bg-[#141d2e] text-[#7c8aa5]'}`}>
          {st?.master ? `ON - ${activeCount} account${activeCount === 1 ? '' : 's'} active` : 'OFF'}
        </button>
      </div>
      {st?.master && activeCount === 0 && <div className="rounded border border-amber-500/30 bg-amber-500/10 p-1.5 text-[10px] text-amber-200">Master switch is on but no account is activated, so nothing is copied.</div>}
      {st?.lastOrder && (
        <div className={`rounded border p-1.5 text-[10px] ${st.lastOrder.result.startsWith('NOT') ? 'border-amber-500/30 bg-amber-500/10 text-amber-200' : 'border-[#1c2739] bg-[#0a101b] text-[#9fb0cc]'}`}>
          My last live order: {st.lastOrder.asset} {st.lastOrder.direction} at {new Date(st.lastOrder.ts * 1000).toLocaleTimeString()} - {st.lastOrder.result}
        </div>
      )}
      {msg && <div className="rounded border border-[#2a3750] bg-[#0a101b] p-1.5 text-[10px] text-[#cbd5e6]">{msg}</div>}

      <div className="rounded border border-[#1c2739] bg-[#0a101b] p-2">
        <div className="mb-1 text-[10px] uppercase text-[#4b5a72]">Add an account</div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-0.5"><span className="text-[9px] uppercase text-[#4b5a72]">name</span><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Sis" className={`${inputCls} w-28`} /></label>
          <label className="flex flex-col gap-0.5"><span className="text-[9px] uppercase text-[#4b5a72]">IQ Option email</span><input value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" className={`${inputCls} w-52`} /></label>
          <label className="flex flex-col gap-0.5"><span className="text-[9px] uppercase text-[#4b5a72]">password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" className={`${inputCls} w-40`} /></label>
          <label className="flex flex-col gap-0.5"><span className="text-[9px] uppercase text-[#4b5a72]">trades on</span>
            <select value={mode} onChange={(e) => setMode(e.target.value as 'PRACTICE' | 'REAL')} className={inputCls}><option value="PRACTICE">practice balance</option><option value="REAL">REAL balance</option></select></label>
          <label className="flex flex-col gap-0.5"><span className="text-[9px] uppercase text-[#4b5a72]">stake</span>
            <select value={kind} onChange={(e) => setKind(e.target.value as CopyStakeKind)} title={STAKE_KINDS.find((k) => k.id === kind)?.hint} className={inputCls}>{STAKE_KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}</select></label>
          {kind !== 'same' && <label className="flex flex-col gap-0.5"><span className="text-[9px] uppercase text-[#4b5a72]">{kind === 'mult' ? 'x' : 'amount'}</span><input value={value} onChange={(e) => setValue(e.target.value)} className={`${inputCls} w-16`} /></label>}
          <label className="flex flex-col gap-0.5"><span className="text-[9px] uppercase text-[#4b5a72]">max stake</span><input value={maxStake} onChange={(e) => setMaxStake(e.target.value)} placeholder="none" className={`${inputCls} w-16`} /></label>
          <button type="button" className={btn} disabled={busy !== null || !email.trim() || !password} onClick={() => void add()}>{busy === 'add' ? 'logging in…' : 'add account'}</button>
        </div>
        <div className="mt-1 text-[9px] text-[#4b5a72]">Only add accounts you own or have the owner's permission to trade. The password is used once to log in; only the broker session is kept, never the password. A new account stays inactive until you activate it.</div>
      </div>

      <div className="flex flex-col gap-1.5">
        {st && st.followers.length === 0 && <div className="rounded border border-dashed border-[#1c2739] p-3 text-center text-[10px] text-[#4b5a72]">No accounts yet.</div>}
        {st?.followers.map((f) => {
          const s = f.status
          const stat = st.stats[f.id]
          return (
            <div key={f.id} className={`rounded border p-2 ${f.enabled ? 'border-emerald-500/40 bg-emerald-500/5' : 'border-[#1c2739] bg-[#0a101b]'}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12px] text-white">{f.label}</span>
                <span className="text-[10px] text-[#7c8aa5]">{f.email}</span>
                <span className={`rounded border px-1 text-[9px] uppercase ${f.balanceMode === 'REAL' ? 'border-rose-500/50 text-rose-300' : 'border-sky-500/40 text-sky-300'}`}>{f.balanceMode}</span>
                <span className={`rounded border px-1 text-[9px] uppercase ${s.connected ? 'border-emerald-500/40 text-emerald-300' : 'border-rose-500/40 text-rose-300'}`}>{s.connected ? 'connected' : s.running ? 'logged out' : 'offline'}</span>
                {s.connected && <span className="text-[10px] text-[#9fb0cc]">balance {money(s.balance)}{s.mode ? ` (${s.mode.toLowerCase()})` : ''}</span>}
                <span className="text-[10px] text-[#7c8aa5]">stake: {stakeText(f)}</span>
                {stat && <span className="text-[10px] text-[#7c8aa5]">copied {stat.ok}{stat.failed ? `, failed ${stat.failed}` : ''}</span>}
                <div className="ml-auto flex flex-wrap items-center gap-1">
                  <button type="button" disabled={busy !== null || (!f.enabled && !s.connected)} title={!s.connected && !f.enabled ? 'log the account in first (reconnect)' : ''}
                    onClick={() => void run(`en-${f.id}`, () => updateCopyFollower(f.id, { enabled: !f.enabled }))}
                    className={`rounded border px-2 py-1 text-[10px] uppercase ${f.enabled ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300' : 'border-[#2a3750] bg-[#141d2e] text-[#9fb0cc]'} disabled:opacity-40`}>{f.enabled ? 'active' : 'activate'}</button>
                  <button type="button" className={btn} disabled={busy !== null} onClick={() => { setEditId(editId === f.id ? null : f.id); setEKind(f.stake.kind); setEValue(String(f.stake.value)); setEMax(f.maxStake ? String(f.maxStake) : '') }}>stake</button>
                  <button type="button" className={btn} disabled={busy !== null} onClick={() => void run(`bal-${f.id}`, () => setCopyFollowerBalance(f.id, f.balanceMode === 'REAL' ? 'PRACTICE' : 'REAL'))}>{f.balanceMode === 'REAL' ? 'to practice' : 'to REAL'}</button>
                  <button type="button" className={btn} disabled={busy !== null} onClick={() => { setReconId(reconId === f.id ? null : f.id); setReconPw('') }}>log in again</button>
                  <button type="button" className={`${btn} hover:!border-rose-500 hover:!text-rose-300`} disabled={busy !== null} onClick={() => { if (window.confirm(`Remove ${f.label}? It stops receiving copies and its saved session is deleted.`)) void run(`rm-${f.id}`, () => removeCopyFollower(f.id)) }}>remove</button>
                </div>
              </div>
              {editId === f.id && (
                <div className="mt-1.5 flex flex-wrap items-end gap-2 border-t border-[#1c2739] pt-1.5">
                  <select value={eKind} onChange={(e) => setEKind(e.target.value as CopyStakeKind)} className={inputCls}>{STAKE_KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}</select>
                  {eKind !== 'same' && <input value={eValue} onChange={(e) => setEValue(e.target.value)} className={`${inputCls} w-16`} />}
                  <label className="flex items-center gap-1 text-[10px]">max <input value={eMax} onChange={(e) => setEMax(e.target.value)} placeholder="none" className={`${inputCls} w-16`} /></label>
                  <button type="button" className={btn} disabled={busy !== null} onClick={() => void run(`st-${f.id}`, async () => { const r = await updateCopyFollower(f.id, { stake: { kind: eKind, value: Number(eValue) || 1 }, maxStake: Number(eMax) || 0 }); if (r.ok) setEditId(null); return r })}>save</button>
                </div>
              )}
              {reconId === f.id && (
                <div className="mt-1.5 flex flex-wrap items-end gap-2 border-t border-[#1c2739] pt-1.5">
                  <input type="password" value={reconPw} onChange={(e) => setReconPw(e.target.value)} autoComplete="new-password" placeholder="password" className={`${inputCls} w-44`} />
                  <button type="button" className={btn} disabled={busy !== null || !reconPw} onClick={() => void run(`rc-${f.id}`, async () => { const r = await reconnectCopyFollower(f.id, reconPw); if (r.ok) { setReconId(null); setReconPw('') } return r }, 'logged in again')}>log in</button>
                </div>
              )}
            </div>
          )
        })}
      </div>

      <div className="rounded border border-[#1c2739] bg-[#0a101b] p-2">
        <div className="mb-1 text-[10px] uppercase text-[#4b5a72]">Recent copies</div>
        {(!st || st.log.length === 0) && <div className="text-[10px] text-[#4b5a72]">Nothing copied yet.</div>}
        <div className="max-h-64 overflow-auto">
          {st?.log.map((r, i) => (
            <div key={`${r.masterOrderId}-${r.followerId}-${i}`} className="flex flex-wrap items-baseline gap-2 border-b border-[#111a2a] py-0.5 text-[10px]">
              <span className="text-[#4b5a72]">{new Date(r.ts * 1000).toLocaleTimeString()}</span>
              <span className="text-[#cbd5e6]">{r.label}</span>
              <span>{r.asset}</span>
              <span className={r.direction === 'call' ? 'text-emerald-300' : 'text-rose-300'}>{r.direction}</span>
              <span>{money(r.amount)}</span>
              {r.ok ? <span className="text-emerald-300">copied · {r.ms} ms</span> : <span className="text-rose-300">not copied: {r.error}</span>}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
