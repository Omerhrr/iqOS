'use client'
// A long Backtest Lab run (backtest / optimizer / walk-forward / asset sweep) as a job the page can lose and find again:
//  * `opts` goes to osPost as its 3rd argument: the kernel's job id is remembered under `key` (per browser) and exposed for a Cancel button;
//  * on mount, a job left over from before a reload is picked up again and its result handed to `onResult`.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { cancelJob, resumeJob } from '@/lib/os/client'

export function useResumableJob<T>(key: string, onResult: (r: T) => void, onError: (m: string) => void) {
  const [jobId, setJobId] = useState<string | null>(null)
  const [resuming, setResuming] = useState(false)
  const cb = useRef({ onResult, onError })
  cb.current = { onResult, onError }
  useEffect(() => {
    const p = resumeJob<T>(key, setJobId)
    if (!p) return
    let dead = false
    setResuming(true)
    p.then((r) => { if (!dead) cb.current.onResult(r) })
      .catch((e) => { if (!dead) cb.current.onError(e instanceof Error ? e.message : String(e)) })
      .finally(() => { if (!dead) { setResuming(false); setJobId(null) } })
    return () => { dead = true }
  }, [key])
  const opts = useMemo(() => ({ key, onJob: setJobId }), [key])
  const cancel = useCallback(async () => { if (jobId) { try { await cancelJob(jobId) } catch { /* the poll will report what happened */ } } }, [jobId])
  const clear = useCallback(() => setJobId(null), [])
  return { jobId, resuming, opts, cancel, clear }
}
