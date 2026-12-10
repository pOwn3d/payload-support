import { describe, expect, it, vi } from 'vitest'
import {
  MAX_TIMER_MINUTES, confirmedEntry, decideSave, timerOutcomeMessage, elapsedSeconds, heartbeat, idleTimer, isSupersededByOtherTimer,
  loadTimer, pauseTimer, postTimeEntry, postTimer, releaseActive, saveTimer, startExclusive, startTimer, SEND_CLAIM_MS,
  type TimerStorage,
} from '../views/shared/timer'

const makeStorage = (): TimerStorage & { data: Map<string, string> } => {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  }
}

const T0 = Date.UTC(2026, 10, 8, 9, 0, 0)
const MIN = 60_000
const DAY = 24 * 60 * MIN

describe('timer measured from timestamps', () => {
  it('equals the real elapsed time after a simulated sleep, to the second', () => {
    const started = startTimer(idleTimer(), T0)
    // The laptop sleeps: no tick for 2 h 38 min 07 s, then the clock is read once.
    const wake = T0 + (2 * 60 + 38) * MIN + 7000
    expect(elapsedSeconds(started, wake)).toBe((2 * 60 + 38) * 60 + 7)
  })

  it('adds the accumulated time of earlier runs', () => {
    const first = pauseTimer(startTimer(idleTimer(), T0), T0 + 10 * MIN)
    const second = startTimer(first, T0 + 60 * MIN)
    expect(elapsedSeconds(second, T0 + 65 * MIN)).toBe(15 * 60)
  })

  it('does not move while paused', () => {
    const paused = pauseTimer(startTimer(idleTimer(), T0), T0 + 5 * MIN)
    expect(elapsedSeconds(paused, T0 + 99 * DAY)).toBe(5 * 60)
  })
})

describe('restoring a timer left running', () => {
  it('does not add 17 days when the page comes back after 17 days', () => {
    const storage = makeStorage()
    // Page left with the timer running: last heartbeat 20 min after the start.
    let state = startExclusive(storage, '90', idleTimer(), T0)
    state = heartbeat(state, T0 + 20 * MIN)
    saveTimer(storage, '90', state)

    const restored = loadTimer(storage, '90')
    const seventeenDaysLater = T0 + 17 * DAY
    expect(restored.running).toBe(false)
    expect(elapsedSeconds(restored, seventeenDaysLater)).toBe(20 * 60)
    expect(decideSave(elapsedSeconds(restored, seventeenDaysLater)).kind).toBe('save')
  })

  it('freezes the saved state so a second reload cannot replay the gap', () => {
    const storage = makeStorage()
    saveTimer(storage, '7', heartbeat(startTimer(idleTimer(), T0), T0 + 5 * MIN))
    loadTimer(storage, '7')
    expect(elapsedSeconds(loadTimer(storage, '7'), T0 + 30 * DAY)).toBe(5 * 60)
  })

  it('ignores the old timer-run/timer-ts keys that produced 24 918 min', () => {
    const storage = makeStorage()
    storage.setItem('timer-run-5', '1')
    storage.setItem('timer-ts-5', String(T0))
    storage.setItem('timer-sec-5', String(24_918 * 60))
    expect(elapsedSeconds(loadTimer(storage, '5'), T0 + 17 * DAY)).toBe(0)
  })

  it('keeps a plausible legacy duration', () => {
    const storage = makeStorage()
    storage.setItem('timer-sec-5', '600')
    expect(elapsedSeconds(loadTimer(storage, '5'), T0)).toBe(600)
  })

  it('keeps a legacy duration across a second load (it is written before the old keys go)', () => {
    const storage = makeStorage()
    storage.setItem('timer-sec-5', String(120 * 60))
    loadTimer(storage, '5')
    expect(elapsedSeconds(loadTimer(storage, '5'), T0)).toBe(120 * 60)
    expect(storage.getItem('timer-sec-5')).toBeNull()
  })

  it('treats corrupted storage as an idle timer', () => {
    const storage = makeStorage()
    storage.setItem('timer-state-3', '{not json')
    expect(loadTimer(storage, '3')).toEqual(idleTimer())
  })
})

describe('single active timer', () => {
  it('starting a timer on a second ticket pauses the first one', () => {
    const storage = makeStorage()
    // Still alive in another tab: its heartbeat is recent when the second one starts.
    saveTimer(storage, '1', heartbeat(startExclusive(storage, '1', idleTimer(), T0), T0 + 10 * MIN - 1000))
    startExclusive(storage, '2', idleTimer(), T0 + 10 * MIN)

    const first = loadTimer(storage, '1')
    expect(first.running).toBe(false)
    expect(elapsedSeconds(first, T0 + 99 * MIN)).toBe(10 * 60)
    expect(isSupersededByOtherTimer(storage, '1')).toBe(true)
    expect(isSupersededByOtherTimer(storage, '2')).toBe(false)
  })

  it.each([['3 h', 3 * 60 * MIN], ['17 days', 17 * DAY]])(
    'does not count the %s a closed tab was away when another ticket starts first',
    (_label, away) => {
      const storage = makeStorage()
      saveTimer(storage, '1', heartbeat(startExclusive(storage, '1', idleTimer(), T0), T0 + 3000))
      // The tab is closed (no unmount, no more heartbeat), then ticket 2 is started.
      startExclusive(storage, '2', idleTimer(), T0 + away)
      expect(elapsedSeconds(loadTimer(storage, '1'), T0 + away + MIN)).toBe(3)
    },
  )

  it('pauses at "now" a timer whose heartbeat is only throttled (one per minute)', () => {
    const storage = makeStorage()
    startExclusive(storage, '1', idleTimer(), T0)
    startExclusive(storage, '2', idleTimer(), T0 + 2 * MIN)
    expect(elapsedSeconds(loadTimer(storage, '1'), T0 + DAY)).toBe(2 * 60)
  })

  it('releasing the slot lets the same ticket start again without superseding', () => {
    const storage = makeStorage()
    startExclusive(storage, '1', idleTimer(), T0)
    releaseActive(storage, '1')
    expect(isSupersededByOtherTimer(storage, '2')).toBe(false)
  })
})

describe('cap and confirmation', () => {
  it('asks for confirmation above 4 h and not at 4 h', () => {
    expect(decideSave(MAX_TIMER_MINUTES * 60)).toEqual({ kind: 'save', minutes: 240 })
    expect(decideSave((MAX_TIMER_MINUTES + 1) * 60)).toEqual({ kind: 'confirm', minutes: 241 })
  })

  it('sends nothing under one minute', () => {
    expect(decideSave(59)).toEqual({ kind: 'none' })
  })

  it('sends no request for 1 416 min until it is confirmed ("Annuler" sends nothing)', async () => {
    const fetchMock = vi.fn()
    const decision = decideSave(1416 * 60)
    expect(decision).toEqual({ kind: 'confirm', minutes: 1416 })
    const outcome = await postTimeEntry(fetchMock as unknown as typeof fetch, { ticketId: '90', minutes: 1416, description: 'Timer', now: new Date(T0), confirmed: false })
    expect(outcome).toBe('needs-confirmation')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('records 1 416 min only once confirmed', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    const outcome = await postTimeEntry(fetchMock as unknown as typeof fetch, { ticketId: '90', minutes: 1416, description: 'Timer', now: new Date(T0), confirmed: true })
    expect(outcome).toBe('sent')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body)
    expect(body).toMatchObject({ ticket: 90, duration: 1416, description: 'Timer' })
  })

  it('can record the real duration (158 min) typed instead of the aberrant one', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    await postTimeEntry(fetchMock as unknown as typeof fetch, { ticketId: '90', minutes: 158, description: 'Timer', now: new Date(T0), confirmed: false })
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body)
    expect(body.duration).toBe(158)
  })

  it('reports a failed request instead of swallowing it', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('offline'))
    expect(await postTimeEntry(fetchMock as unknown as typeof fetch, { ticketId: '1', minutes: 10, description: 'Timer', now: new Date(T0), confirmed: false })).toBe('failed')
    const notOk = vi.fn().mockResolvedValue({ ok: false })
    expect(await postTimeEntry(notOk as unknown as typeof fetch, { ticketId: '1', minutes: 10, description: 'Timer', now: new Date(T0), confirmed: false })).toBe('failed')
  })
})

describe('manual time entry stays unchanged', () => {
  it('posts the same payload shape as before (ticket, duration, date, description)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    await postTimeEntry(fetchMock as unknown as typeof fetch, { ticketId: '12', minutes: 30, description: 'Saisie manuelle', now: new Date(T0), confirmed: false })
    expect(fetchMock).toHaveBeenCalledWith('/api/time-entries', expect.objectContaining({ method: 'POST', credentials: 'include' }))
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body)
    expect(body).toEqual({ ticket: 12, duration: 30, date: new Date(T0).toISOString(), description: 'Saisie manuelle' })
  })

  it('rejects durations under one minute', async () => {
    const fetchMock = vi.fn()
    expect(await postTimeEntry(fetchMock as unknown as typeof fetch, { ticketId: '1', minutes: 0, description: 'x', now: new Date(T0), confirmed: false })).toBe('invalid')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('over-cap confirmation', () => {
  it('sends a typed real duration above the cap once confirmed (300 min)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    const entry = confirmedEntry(1416, 300)
    expect(entry).toEqual({ minutes: 300, confirmed: true })
    const outcome = await postTimeEntry(fetchMock as unknown as typeof fetch, { ticketId: '90', description: 'Timer', now: new Date(T0), ...entry })
    expect(outcome).toBe('sent')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps the proposed duration, confirmed, when nothing is typed', () => {
    expect(confirmedEntry(1416)).toEqual({ minutes: 1416, confirmed: true })
  })

  it('tells needs-confirmation and invalid apart from a failure', () => {
    const msgs = new Set([timerOutcomeMessage('failed'), timerOutcomeMessage('needs-confirmation'), timerOutcomeMessage('invalid')])
    expect(msgs.size).toBe(3)
  })
})

describe('send claim shared by the tabs', () => {
  const entry = (at: number) => ({ ticketId: '90', minutes: 13, description: 'Timer', now: new Date(at), confirmed: false })
  const paused = { ...idleTimer(), accumulatedMs: 13 * MIN }

  it('forgets the claim of a tab closed in the middle of its request', async () => {
    const storage = makeStorage()
    saveTimer(storage, '90', paused)
    const never = vi.fn(() => new Promise<Response>(() => {}))
    void postTimer(storage, never as unknown as typeof fetch, paused, entry(T0))
    const ok = vi.fn().mockResolvedValue({ ok: true }) as unknown as typeof fetch
    expect(await postTimer(storage, ok, paused, entry(T0 + SEND_CLAIM_MS - 1))).toBe('busy')
    expect(await postTimer(storage, ok, paused, entry(T0 + SEND_CLAIM_MS))).toBe('sent')
    expect(storage.data.size).toBe(0)
  })

  it('empties a run left behind by a tab that died, once its time is recorded', async () => {
    const storage = makeStorage()
    saveTimer(storage, '90', heartbeat(startExclusive(storage, '90', idleTimer(), T0), T0 + 13 * MIN))
    const ok = vi.fn().mockResolvedValue({ ok: true }) as unknown as typeof fetch
    expect(await postTimer(storage, ok, loadTimer(storage, '90'), entry(T0 + DAY))).toBe('sent')
    expect(storage.data.size).toBe(0)
  })

  it('keeps the timer and releases the claim when the server refuses', async () => {
    const storage = makeStorage()
    saveTimer(storage, '90', paused)
    const refused = vi.fn().mockResolvedValue({ ok: false }) as unknown as typeof fetch
    expect(await postTimer(storage, refused, paused, entry(T0))).toBe('failed')
    expect(await postTimer(storage, refused, paused, entry(T0 + 1000))).toBe('failed')
    expect(loadTimer(storage, '90')).toEqual(paused)
  })
})
