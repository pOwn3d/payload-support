import { useState, useRef, useEffect } from 'react'
import {
  adjustTimer, decideSave, elapsedSeconds, heartbeat, idleTimer, isSupersededByOtherTimer, loadTimer,
  confirmedEntry, postTimeEntry, releaseActive, saveTimer, startExclusive, stopOwnTimer, timerOutcomeMessage, type TimerState,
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
    return () => {
      stopIntervals()
      // Leaving the page or switching ticket pauses the timer, it never keeps counting.
      if (timerRef.current.running) stopOwnTimer(localStorage, id, timerRef.current, Date.now())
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

  const handleTimerStart = (reset = false) => {
    if (id === undefined || timerRef.current.running) return
    setTimerError('')
    // The duration waiting for confirmation is about to change.
    setPendingConfirm(null)
    const base = reset ? idleTimer() : timerRef.current
    const started = startExclusive(localStorage, id, base, Date.now())
    timerRef.current = started
    setTimer(started)
    stopIntervals()
    timerIntervalRef.current = setInterval(() => {
      if (isSupersededByOtherTimer(localStorage, id)) { handleTimerStop(); return }
      commit(heartbeat(timerRef.current, Date.now()))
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

  const submitTimer = async (minutes: number, confirmed: boolean) => {
    if (!id) return
    setAddingTime(true)
    setTimerError('')
    try {
      const outcome = await postTimeEntry(fetch, { ticketId: id, minutes, description: timerDescription.trim() || 'Timer', now: new Date(), confirmed })
      if (outcome === 'sent') {
        setTimeSuccess(`${minutes} min ajoutées (timer)`)
        setTimeout(() => setTimeSuccess(''), 3000)
        setPendingConfirm(null)
        setTimerDescription('')
        stopIntervals()
        commit(idleTimer())
        releaseActive(localStorage, id)
        fetchAll()
      } else {
        setTimerError(timerOutcomeMessage(outcome))
      }
    } finally {
      setAddingTime(false)
    }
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
    stopIntervals()
    commit(idleTimer())
    if (id !== undefined) releaseActive(localStorage, id)
    setPendingConfirm(null)
    setTimerDescription('')
  }

  /** Manual +/- adjustment of the accumulated time. */
  const setTimerSeconds = (update: (prev: number) => number) => {
    setPendingConfirm(null)
    const current = elapsedSeconds(timerRef.current, Date.now())
    commit(adjustTimer(timerRef.current, (update(current) - current) / 60))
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
