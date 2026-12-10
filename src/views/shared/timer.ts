/**
 * Ticket timer logic shared by the two time-tracking UIs (TicketDetailView and
 * the TicketConversation field). Pure functions with an injected clock and
 * storage so the behaviour is testable without a DOM.
 *
 * Design:
 * - Elapsed time is measured from a start timestamp (`startedAt`) plus the
 *   milliseconds accumulated by earlier runs, never by counting ticks, so a
 *   sleeping laptop or a throttled background tab cannot skew it.
 * - A running timer writes a heartbeat (`seenAt`). When a page is restored, a
 *   timer that was left running is frozen at its last heartbeat instead of
 *   adding the whole time the page was closed.
 * - Only one timer runs at a time (`timer-active` holds the ticket id). Taking
 *   over a timer whose heartbeat is stale freezes it at that heartbeat too.
 * - Several tabs share the storage, which is the only truth: what a tab holds in
 *   memory may be old. A tab only writes its run while the stored one is still
 *   the one it started, and only records a duration that still matches storage.
 *   Resuming, adjusting, recording or discarding from a second tab first stops
 *   the run beating in the first one.
 * - Saving more than MAX_TIMER_MINUTES requires an explicit confirmation.
 */

/** Longest duration saved without an explicit confirmation (4 h). */
export const MAX_TIMER_MINUTES = 240
/** Heartbeat period while a timer runs. */
export const HEARTBEAT_MS = 15_000
/** Heartbeat age above which a running timer is considered abandoned (background tabs tick once a minute). */
export const STALE_HEARTBEAT_MS = 2 * 60_000
/** Age above which a pending send is forgotten (its tab was closed mid-request). */
export const SEND_CLAIM_MS = 2 * 60_000

export interface TimerState {
  running: boolean
  /** Epoch ms of the current run's start; null when paused. */
  startedAt: number | null
  /** Epoch ms of the last heartbeat of the current run. */
  seenAt: number | null
  /** Milliseconds accumulated by earlier runs. */
  accumulatedMs: number
}

export interface TimerStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

const stateKey = (ticketId: string | number) => `timer-state-${ticketId}`
const sendingKey = (ticketId: string | number) => `timer-sending-${ticketId}`
const ACTIVE_KEY = 'timer-active'

export const idleTimer = (): TimerState => ({ running: false, startedAt: null, seenAt: null, accumulatedMs: 0 })

/** Whole seconds elapsed, to the second, as of `now`. */
export function elapsedSeconds(state: TimerState, now: number): number {
  const live = state.running && state.startedAt !== null ? Math.max(0, now - state.startedAt) : 0
  return Math.floor((state.accumulatedMs + live) / 1000)
}

export function startTimer(state: TimerState, now: number): TimerState {
  if (state.running) return state
  return { ...state, running: true, startedAt: now, seenAt: now }
}

export function pauseTimer(state: TimerState, now: number): TimerState {
  if (!state.running || state.startedAt === null) return state
  return { running: false, startedAt: null, seenAt: null, accumulatedMs: state.accumulatedMs + Math.max(0, now - state.startedAt) }
}

export function heartbeat(state: TimerState, now: number): TimerState {
  return state.running ? { ...state, seenAt: now } : state
}

/** Manual +/- adjustment, in minutes. Never goes below zero. */
export function adjustTimer(state: TimerState, deltaMinutes: number): TimerState {
  return { ...state, accumulatedMs: Math.max(0, state.accumulatedMs + deltaMinutes * 60_000) }
}

/**
 * Restores a saved state. A run that was still marked running belonged to a
 * page that no longer exists: freeze it at its last heartbeat, so the time the
 * page was closed (days, possibly) is never counted.
 */
export function restoreTimer(saved: TimerState): TimerState {
  if (!saved.running || saved.startedAt === null) return { ...saved, running: false, startedAt: null, seenAt: null }
  const lastSeen = saved.seenAt ?? saved.startedAt
  return { running: false, startedAt: null, seenAt: null, accumulatedMs: saved.accumulatedMs + Math.max(0, lastSeen - saved.startedAt) }
}

function parseState(raw: string | null): TimerState | null {
  if (!raw) return null
  try {
    const v: unknown = JSON.parse(raw)
    if (typeof v !== 'object' || v === null) return null
    const o = v as Record<string, unknown>
    const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null)
    const accumulatedMs = num(o.accumulatedMs)
    if (accumulatedMs === null || accumulatedMs < 0) return null
    return { running: o.running === true, startedAt: num(o.startedAt), seenAt: num(o.seenAt), accumulatedMs }
  } catch {
    return null
  }
}

/**
 * Reads the stored timer of a ticket (frozen if it was left running). Reading
 * writes nothing: the run may belong to a tab that is still open.
 */
export function loadTimer(storage: TimerStorage, ticketId: string | number): TimerState {
  const saved = parseState(storage.getItem(stateKey(ticketId)))
  if (saved) return restoreTimer(saved)
  // Legacy keys (timer-sec-<id>): keep a plausible value, never replay timer-ts.
  const legacy = Number(storage.getItem(`timer-sec-${ticketId}`) || 0)
  const plausible = Number.isFinite(legacy) && legacy > 0 && legacy <= MAX_TIMER_MINUTES * 60
  const migrated = plausible ? { ...idleTimer(), accumulatedMs: legacy * 1000 } : idleTimer()
  // Write the new key before dropping the old ones: the next load only has this one.
  if (plausible) saveTimer(storage, ticketId, migrated)
  storage.removeItem(`timer-sec-${ticketId}`)
  storage.removeItem(`timer-run-${ticketId}`)
  storage.removeItem(`timer-ts-${ticketId}`)
  return migrated
}

export function saveTimer(storage: TimerStorage, ticketId: string | number, state: TimerState): void {
  if (state.accumulatedMs === 0 && !state.running) storage.removeItem(stateKey(ticketId))
  else storage.setItem(stateKey(ticketId), JSON.stringify(state))
}

/**
 * Ends a stored run that this page does not own. A fresh heartbeat means its tab
 * is still open, so it counts up to `now`; a stale one freezes it there.
 */
function endRun(run: TimerState, now: number): TimerState {
  const lastSeen = run.seenAt ?? run.startedAt ?? now
  return now - lastSeen > STALE_HEARTBEAT_MS ? restoreTimer(run) : pauseTimer(run, now)
}

/**
 * Takes the stored timer of a ticket over before changing it: a run still beating
 * in another tab is stopped, so its total no longer moves. Returns that total.
 */
export function haltTimer(storage: TimerStorage, ticketId: string | number, now: number): TimerState {
  const saved = parseState(storage.getItem(stateKey(ticketId)))
  if (!saved?.running) return loadTimer(storage, ticketId)
  const halted = endRun(saved, now)
  saveTimer(storage, ticketId, halted)
  return halted
}

/**
 * Starts the timer of `ticketId` and pauses the one running on any other
 * ticket (single active timer). A ticket whose heartbeat is stale (closed tab,
 * sleeping page) is frozen at that heartbeat. Returns the started state.
 */
export function startExclusive(storage: TimerStorage, ticketId: string | number, state: TimerState, now: number): TimerState {
  const other = storage.getItem(ACTIVE_KEY)
  if (other && other !== String(ticketId)) {
    const otherState = parseState(storage.getItem(stateKey(other)))
    if (otherState) saveTimer(storage, other, endRun(otherState, now))
  }
  const started = startTimer(state, now)
  storage.setItem(ACTIVE_KEY, String(ticketId))
  saveTimer(storage, ticketId, started)
  return started
}

/** True when another ticket has taken over the active timer slot. */
export function isSupersededByOtherTimer(storage: TimerStorage, ticketId: string | number): boolean {
  const active = storage.getItem(ACTIVE_KEY)
  return active !== null && active !== String(ticketId)
}

/** Releases the active slot if this ticket holds it. */
export function releaseActive(storage: TimerStorage, ticketId: string | number): void {
  if (storage.getItem(ACTIVE_KEY) === String(ticketId)) storage.removeItem(ACTIVE_KEY)
}

/**
 * The stored state of the run this page started, or null once it was replaced:
 * paused, saved or restarted from another tab, or taken over by another ticket.
 */
function ownStoredRun(storage: TimerStorage, ticketId: string | number, run: TimerState): TimerState | null {
  if (!run.running || isSupersededByOtherTimer(storage, ticketId)) return null
  const saved = parseState(storage.getItem(stateKey(ticketId)))
  return saved?.running && saved.startedAt === run.startedAt ? saved : null
}

/** What this page must show: its own run if it still holds it, the stored timer otherwise. */
export function syncTimer(storage: TimerStorage, ticketId: string | number, state: TimerState): TimerState {
  return ownStoredRun(storage, ticketId, state) ?? loadTimer(storage, ticketId)
}

/** Heartbeat of this page's run. Returns null, writing nothing, once the run was replaced. */
export function beatTimer(storage: TimerStorage, ticketId: string | number, run: TimerState, now: number): TimerState | null {
  const own = ownStoredRun(storage, ticketId, run)
  if (!own) return null
  const next = heartbeat(own, now)
  saveTimer(storage, ticketId, next)
  return next
}

/**
 * Pauses this page's run of `ticketId` and returns the resulting state. If the run
 * was replaced, the stored duration is the right one: it wins over the in-memory
 * run, which may have slept since.
 */
export function stopOwnTimer(storage: TimerStorage, ticketId: string | number, state: TimerState, now: number): TimerState {
  const own = ownStoredRun(storage, ticketId, state)
  if (!own) return loadTimer(storage, ticketId)
  const paused = pauseTimer(own, now)
  saveTimer(storage, ticketId, paused)
  releaseActive(storage, ticketId)
  return paused
}

export function clearTimer(storage: TimerStorage, ticketId: string | number): void {
  storage.removeItem(stateKey(ticketId))
  releaseActive(storage, ticketId)
}

export type SaveDecision =
  | { kind: 'none' }
  | { kind: 'save'; minutes: number }
  | { kind: 'confirm'; minutes: number }

/** Decides what saving `seconds` requires: nothing (under 1 min), a plain save, or a confirmation. */
export function decideSave(seconds: number): SaveDecision {
  if (seconds < 60) return { kind: 'none' }
  const minutes = Math.round(seconds / 60)
  return minutes > MAX_TIMER_MINUTES ? { kind: 'confirm', minutes } : { kind: 'save', minutes }
}

export function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return h > 0 ? `${h} h ${String(m).padStart(2, '0')} (${minutes} min)` : `${minutes} min`
}

/**
 * Posts a time entry. `confirmed` must be true for a duration above the cap;
 * otherwise nothing is sent. Returns whether the request went out and succeeded.
 */
export async function postTimeEntry(
  fetchImpl: typeof fetch,
  args: { ticketId: string | number; minutes: number; description: string; now: Date; confirmed: boolean },
): Promise<'sent' | 'failed' | 'needs-confirmation' | 'invalid'> {
  if (!Number.isFinite(args.minutes) || args.minutes < 1) return 'invalid'
  if (args.minutes > MAX_TIMER_MINUTES && !args.confirmed) return 'needs-confirmation'
  try {
    const res = await fetchImpl('/api/time-entries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        ticket: typeof args.ticketId === 'string' && /^\d+$/.test(args.ticketId) ? Number(args.ticketId) : args.ticketId,
        duration: Math.round(args.minutes),
        date: args.now.toISOString(),
        description: args.description,
      }),
    })
    return res.ok ? 'sent' : 'failed'
  } catch {
    return 'failed'
  }
}

/**
 * Records the paused timer shown by this page, once across tabs: nothing is sent
 * if another tab is sending it ('busy') or if the stored timer is no longer the
 * one shown ('changed', after stopping it if it was running elsewhere, so that the
 * next attempt matches). Once sent, only the recorded time leaves the timer, so
 * a run resumed during the request is kept.
 */
export async function postTimer(
  storage: TimerStorage,
  fetchImpl: typeof fetch,
  shown: TimerState,
  args: Parameters<typeof postTimeEntry>[1],
): Promise<Awaited<ReturnType<typeof postTimeEntry>> | 'busy' | 'changed'> {
  const { ticketId } = args
  const claimedAt = Number(storage.getItem(sendingKey(ticketId)) || 0)
  if (args.now.getTime() - claimedAt < SEND_CLAIM_MS) return 'busy'
  const current = haltTimer(storage, ticketId, args.now.getTime())
  if (current.accumulatedMs !== shown.accumulatedMs) return 'changed'
  storage.setItem(sendingKey(ticketId), String(args.now.getTime()))
  // postTimeEntry never throws, so the claim is always released.
  const outcome = await postTimeEntry(fetchImpl, args)
  storage.removeItem(sendingKey(ticketId))
  if (outcome === 'sent') {
    const after = parseState(storage.getItem(stateKey(ticketId))) ?? idleTimer()
    saveTimer(storage, ticketId, { ...after, accumulatedMs: Math.max(0, after.accumulatedMs - current.accumulatedMs) })
    if (!after.running) releaseActive(storage, ticketId)
  }
  return outcome
}

/**
 * Over-cap confirmation: whichever duration the user picks (the proposed one or a typed one),
 * clicking the confirmation button is the explicit consent, so the entry is always `confirmed`.
 */
export function confirmedEntry(pendingMinutes: number, override?: number): { minutes: number; confirmed: true } {
  return { minutes: override ?? pendingMinutes, confirmed: true }
}

/** User-facing message for a non-sent outcome; `needs-confirmation` and `invalid` are not network failures. */
export function timerOutcomeMessage(outcome: 'failed' | 'needs-confirmation' | 'invalid' | 'busy' | 'changed'): string {
  if (outcome === 'busy') return "Ce chrono est déjà en cours d'enregistrement : rien n'a été envoyé en double."
  if (outcome === 'changed') return "Ce chrono a été modifié ou enregistré dans un autre onglet : rien n'a été envoyé, vérifiez la durée affichée."
  if (outcome === 'needs-confirmation') return 'Cette durée dépasse le plafond : confirmez-la pour l\'enregistrer.'
  if (outcome === 'invalid') return 'Durée invalide : saisissez au moins 1 minute.'
  return "L'entrée de temps n'a pas pu être enregistrée."
}
