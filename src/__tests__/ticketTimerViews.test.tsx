// @vitest-environment happy-dom
/**
 * The guards that live in the two time-tracking UIs, driven through the real
 * components: the TicketConversation hook + panel, and the ticket detail view.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => {
  const params = new URLSearchParams('id=90')
  const router = { push: () => {}, replace: () => {}, refresh: () => {}, back: () => {} }
  return { useSearchParams: () => params, useRouter: () => router, usePathname: () => '/admin/support/ticket' }
})
vi.mock('../components/TicketConversation/hooks/useTranslation', () => {
  const value = { t: (key: string) => key, locale: 'fr', setLocale: () => {} }
  return { useTranslation: () => value }
})
vi.mock('../components/TicketConversation/hooks/useFeatures', () => {
  const value = { features: { timeTracking: true } }
  return { useFeatures: () => value }
})

import { useTimeTracking } from '../components/TicketConversation/hooks/useTimeTracking'
import { TimeTrackingPanel } from '../components/TicketConversation/components/TimeTrackingPanel'
import { TicketDetailClient } from '../views/TicketDetailView/client'
import { startExclusive, idleTimer } from '../views/shared/timer'

const T0 = Date.UTC(2026, 10, 8, 9, 0, 0)
const MIN = 60_000

let root: Root
let host: HTMLDivElement
/** Durations posted to /api/time-entries, in order. */
let posted: number[]
/** Lets the pending POSTs answer. */
let answerPosts: () => void

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers({ now: T0 })
  // Node's own `localStorage` global shadows happy-dom's and is unusable without a backing file.
  const data = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  })
  posted = []
  const waiting: Array<() => void> = []
  answerPosts = () => waiting.splice(0).forEach((resolve) => resolve())
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (url === '/api/time-entries' && init?.method === 'POST') {
      posted.push((JSON.parse(init.body!) as { duration: number }).duration)
      await new Promise<void>((resolve) => waiting.push(resolve))
    }
    const body = url.startsWith('/api/tickets/90')
      ? { id: 90, ticketNumber: 'TK-0090', subject: 'Timer', status: 'open', createdAt: new Date(T0).toISOString() }
      : { docs: [] }
    return { ok: true, status: 200, json: async () => body }
  }))
  Element.prototype.scrollIntoView = () => {}
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const buttons = () => [...host.querySelectorAll('button')]
const button = (match: (b: HTMLButtonElement) => boolean) => {
  const found = buttons().find(match)
  if (!found) throw new Error(`button not found among: ${buttons().map((b) => b.textContent).join(' | ')}`)
  return found
}
const byText = (text: string) => button((b) => (b.textContent ?? '').includes(text))
const byLabel = (label: string) => button((b) => b.getAttribute('aria-label') === label)
const byTitle = (title: string) => button((b) => b.title === title)
const click = (el: HTMLElement) => act(async () => { el.click() })
const dialog = () => host.querySelector('[role="alertdialog"]')
/** A paused timer of `minutes` already stored for ticket 90. */
const storePaused = (minutes: number) =>
  localStorage.setItem('timer-state-90', JSON.stringify({ running: false, startedAt: null, seenAt: null, accumulatedMs: minutes * MIN }))

function Field() {
  const tt = useTimeTracking(90, () => {})
  return <TimeTrackingPanel timeEntries={[]} totalMinutes={0} {...tt} />
}

const views = [
  {
    name: 'conversation field',
    element: <Field />,
    start: () => byText('Démarrer'),
    pause: () => byText('Pause'),
    resume: () => byText('Reprendre'),
    save: () => button((b) => b.title.startsWith('Sauvegarder')),
  },
  {
    name: 'ticket detail view',
    element: <TicketDetailClient />,
    start: () => byLabel('detail.timerStart'),
    pause: () => byLabel('detail.timerPause'),
    resume: () => byLabel('detail.timerStart'),
    save: () => byLabel('detail.timerSave'),
  },
]

describe.each(views)('timer in the $name', (view) => {
  const mount = async (strict = false) => {
    await act(async () => { root.render(strict ? <React.StrictMode>{view.element}</React.StrictMode> : view.element) })
    await flush()
  }

  it('keeps a legacy duration across a reload, effects run twice included', async () => {
    localStorage.setItem('timer-sec-90', String(120 * 60))
    await mount(true)
    expect(host.textContent).toMatch(/02:00:00|120:00/)
    act(() => root.unmount())
    root = createRoot(host)
    await mount()
    expect(host.textContent).toMatch(/02:00:00|120:00/)
  })

  it('does not overwrite the takeover of another ticket with its own slept-through run', async () => {
    await mount()
    await click(view.start())
    await advance(3000)
    // The page sleeps for 3 h (no heartbeat), ticket 2 is started elsewhere, then it wakes up.
    vi.setSystemTime(T0 + 180 * MIN)
    startExclusive(localStorage, '2', idleTimer(), Date.now())
    await advance(1000)
    expect(JSON.parse(localStorage.getItem('timer-state-90')!)).toMatchObject({ running: false, accumulatedMs: 3000 })
  })

  it('sends one entry on a double click on save', async () => {
    storePaused(13)
    await mount()
    const save = view.save()
    await click(save)
    await click(save)
    answerPosts()
    await flush()
    expect(posted).toEqual([13])
  })

  it('sends one entry on a double click on the over-cap confirmation', async () => {
    storePaused(1000)
    await mount()
    await click(view.save())
    const confirm = byText('Enregistrer telle quelle')
    await click(confirm)
    await click(confirm)
    answerPosts()
    await flush()
    expect(posted).toEqual([1000])
  })

  it('disables the confirmation buttons while the entry is being sent', async () => {
    storePaused(1000)
    await mount()
    await click(view.save())
    await click(byText('Enregistrer telle quelle'))
    expect(byText('Enregistrer telle quelle').disabled).toBe(true)
    expect(view.save().disabled).toBe(true)
    answerPosts()
    await flush()
  })

  it('can send again after the first request has answered', async () => {
    storePaused(13)
    await mount()
    await click(view.save())
    answerPosts()
    await flush()
    await click(view.start())
    await advance(2 * MIN)
    await click(view.pause())
    await click(view.save())
    answerPosts()
    await flush()
    expect(posted).toEqual([13, 2])
  })

  it('closes the confirmation when the timer is resumed', async () => {
    storePaused(300)
    await mount()
    await click(view.save())
    expect(dialog()).not.toBeNull()
    await click(view.resume())
    expect(dialog()).toBeNull()
    expect(posted).toEqual([])
  })
})

describe('send guard of the ticket detail view', () => {
  it('holds when both clicks land before the buttons are re-rendered disabled', async () => {
    storePaused(13)
    await act(async () => { root.render(<TicketDetailClient />) })
    await flush()
    const save = byLabel('detail.timerSave')
    await act(async () => { save.click(); save.click() })
    answerPosts()
    await flush()
    expect(posted).toEqual([13])
  })
})

describe('timer adjustments in the conversation field', () => {
  it.each(['+5 min', '-5 min'])('closes the confirmation on %s', async (title) => {
    storePaused(300)
    await act(async () => { root.render(<Field />) })
    await click(button((b) => b.title.startsWith('Sauvegarder')))
    expect(dialog()).not.toBeNull()
    await click(byTitle(title))
    expect(dialog()).toBeNull()
  })
})
