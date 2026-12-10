import { useState, useRef, useEffect } from 'react'
import {
  adjustTimer, beatTimer, decideSave, elapsedSeconds, haltTimer, idleTimer, loadTimer,
  confirmedEntry, postTimer, releaseActive, saveTimer, startExclusive, stopOwnTimer, syncTimer, timerOutcomeMessage, type TimerState,
} from '../../../views/shared/timer'

export function useTimeTracking(id: string | number | undefined, fetchAll: () => void) {
  const [duration, setDuration] = useState('')
  const [timeDescription, setTimeDescription] = useState('')
  const [addingTime, setAddingTime] = useState(false)
  const [timeSuccess, setTimeSuccess] = useState('')
  // Timer state is a start timestamp + accumulated ms (see views/shared/timer.ts);
  // `tick` only forces a re-render, it is never the source of the duration.
  const [timer, setTimer] = useState<TimerState>(idleTimer)
  const [, setTick] = useState(0)
  const [timerDescription, setTimerDescription] = useState('')
  const [pendingConfirm, setPendingConfirm] = useState<number | null>(null)
  const [timerError, setTimerError] = useState('')
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const timerKeepAliveRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const timerRef = useRef(timer)
  timerRef.current = timer
  // Blocks a second click before React has re-rendered the disabled buttons.
  const timerSendingRef = useRef(false)

  const timerRunning = timer.running
  const timerSeconds = elapsedSeconds(timer, Date.now())

  const commit = (next: TimerState) => {
    timerRef.current = next
    setTimer(next)
    if (id !== undefined) saveTimer(localStorage, id, next)
  }

  const stopIntervals = () => {
    if (timerIntervalRef.current) { clearInterval(timerIntervalRef.current); timerIntervalRef.current = null }
    if (timerKeepAliveRef.current) { clearInterval(timerKeepAliveRef.current); timerKeepAliveRef.current = null }
  }

  // Restore the saved timer (frozen if it was left running) when the ticket is known.
  useEffect(() => {
    if (id === undefined) return
    const restored = loadTimer(localStorage, id)
    timerRef.current = restored
    setTimer(restored)
    const pauseOnLeave = () => {
      if (timerRef.current.running) stopOwnTimer(localStorage, id, timerRef.current, Date.now())
    }
    // Closing or reloading the tab does not run the cleanup below.
    window.addEventListener('pagehide', pauseOnLeave)
    return () => {
      window.removeEventListener('pagehide', pauseOnLeave)
      stopIntervals()
      // Leaving the page or switching ticket pauses the timer, it never keeps counting.
      pauseOnLeave()
    }
  }, [id])

  const handleAddTime = async () => {
    if (!duration || !id) return
    setAddingTime(true)
    setTimeSuccess('')
    try {
      const res = await fetch('/api/time-entries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          ticket: id,
          duration: parseInt(duration, 10),
          date: new Date().toISOString(),
          description: timeDescription.trim() || undefined,
        }),
      })
      if (res.ok) {
        setDuration('')
        setTimeDescription('')
        setTimeSuccess(`${duration} min ajoutées`)
        setTimeout(() => setTimeSuccess(''), 3000)
        fetchAll()
      }
    } catch { /* ignore */ } finally {
      setAddingTime(false)
    }
  }

  const handleTimerStart = () => {
    if (id === undefined || timerRef.current.running) return
    setTimerError('')
    // The duration waiting for confirmation is about to change.
    setPendingConfirm(null)
    // Resume from the stored total: another tab may have added to it or recorded it.
    const started = startExclusive(localStorage, id, haltTimer(localStorage, id, Date.now()), Date.now())
    timerRef.current = started
    setTimer(started)
    stopIntervals()
    timerIntervalRef.current = setInterval(() => {
      const beat = beatTimer(localStorage, id, timerRef.current, Date.now())
      if (!beat) { handleTimerStop(); return }
      timerRef.current = beat
      setTimer(beat)
      setTick((n) => n + 1)
    }, 1000)
    timerKeepAliveRef.current = setInterval(() => {
      fetch('/api/users/me', { credentials: 'include' }).catch(() => { /* keep-alive only; the next one retries */ })
    }, 5 * 60 * 1000)
  }

  const handleTimerStop = () => {
    stopIntervals()
    if (id === undefined) return
    const stopped = stopOwnTimer(localStorage, id, timerRef.current, Date.now())
    timerRef.current = stopped
    setTimer(stopped)
  }

  /** Shows what storage holds after another tab (or a send) changed it. */
  const refreshTimer = () => {
    if (id === undefined) return
    const next = syncTimer(localStorage, id, timerRef.current)
    if (!next.running) stopIntervals()
    timerRef.current = next
    setTimer(next)
    setPendingConfirm(null)
  }

  const submitTimer = async (minutes: number, confirmed: boolean) => {
    if (!id || timerSendingRef.current) return
    timerSendingRef.current = true
    setAddingTime(true)
    setTimerError('')
    // postTimer never throws, so the guard is always released.
    const outcome = await postTimer(localStorage, fetch, timerRef.current, { ticketId: id, minutes, description: timerDescription.trim() || 'Timer', now: new Date(), confirmed })
    timerSendingRef.current = false
    setAddingTime(false)
    if (outcome === 'sent') {
      setTimeSuccess(`${minutes} min ajoutées (timer)`)
      setTimeout(() => setTimeSuccess(''), 3000)
      setTimerDescription('')
      refreshTimer()
      fetchAll()
      return
    }
    setTimerError(timerOutcomeMessage(outcome))
    if (outcome === 'changed') { refreshTimer(); fetchAll() }
  }

  const handleTimerSave = async () => {
    const decision = decideSave(elapsedSeconds(timerRef.current, Date.now()))
    if (decision.kind === 'none') return
    if (decision.kind === 'confirm') { setPendingConfirm(decision.minutes); return }
    await submitTimer(decision.minutes, false)
  }

  /** Over-cap confirmation: save as is, or save the real duration typed by the user. */
  const handleTimerConfirm = async (minutesOverride?: number) => {
    if (pendingConfirm === null) return
    const entry = confirmedEntry(pendingConfirm, minutesOverride)
    await submitTimer(entry.minutes, entry.confirmed)
  }

  const handleTimerConfirmCancel = () => setPendingConfirm(null)

  const handleTimerDiscard = () => {
    if (id !== undefined && haltTimer(localStorage, id, Date.now()).accumulatedMs !== timerRef.current.accumulatedMs) {
      // Never discard time this page has not shown.
      refreshTimer()
      return
    }
    stopIntervals()
    commit(idleTimer())
    if (id !== undefined) releaseActive(localStorage, id)
    setPendingConfirm(null)
    setTimerDescription('')
  }

  /** Manual +/- adjustment of the accumulated time. */
  const setTimerSeconds = (update: (prev: number) => number) => {
    setPendingConfirm(null)
    if (id === undefined) return
    const base = haltTimer(localStorage, id, Date.now())
    const current = elapsedSeconds(base, Date.now())
    commit(adjustTimer(base, (update(current) - current) / 60))
  }

  return {
    duration, setDuration,
    timeDescription, setTimeDescription,
    addingTime, timeSuccess,
    timerRunning, timerSeconds, setTimerSeconds, timerDescription, setTimerDescription,
    pendingConfirm, timerError, handleTimerConfirm, handleTimerConfirmCancel,
    handleAddTime, handleTimerStart, handleTimerStop, handleTimerSave, handleTimerDiscard,
  }
}
