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
import { startExclusive, stopOwnTimer, idleTimer } from '../views/shared/timer'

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

/** Extra mounted copies of a view, each standing for another browser tab (same localStorage). */
let otherTabs: Array<{ root: Root; host: HTMLDivElement }> = []

afterEach(() => {
  for (const tab of otherTabs) { act(() => tab.root.unmount()); tab.host.remove() }
  otherTabs = []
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
/** Opens `element` in a second tab and returns a switch between the two: the button helpers read `host`. */
const openTab = async (element: React.ReactElement) => {
  const first = host
  const tab = { host: document.body.appendChild(document.createElement('div')), root: undefined as unknown as Root }
  tab.root = createRoot(tab.host)
  otherTabs.push(tab)
  await act(async () => { tab.root.render(element) })
  await flush()
  return { first: () => { host = first }, second: () => { host = tab.host } }
}
const stored = () => JSON.parse(localStorage.getItem('timer-state-90') ?? 'null') as { running: boolean; accumulatedMs: number } | null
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

  it('stops a run replaced while the tab was throttled, even once the other timer is paused', async () => {
    await mount()
    await click(view.start())
    await advance(3000)
    // No tick of this tab while ticket 2 is started and paused elsewhere: the active slot is free again.
    vi.setSystemTime(T0 + 20_000)
    const other = startExclusive(localStorage, '2', idleTimer(), Date.now())
    stopOwnTimer(localStorage, '2', other, Date.now())
    await advance(5000)
    expect(stored()).toMatchObject({ running: false, accumulatedMs: 20_000 })
    expect(view.resume()).toBeTruthy()
  })

  it('records a ticket once when it is saved from two tabs, one after the other', async () => {
    storePaused(13)
    await mount()
    const tabs = await openTab(view.element)
    await click(view.save())
    answerPosts()
    await flush()
    tabs.second()
    await click(view.save())
    answerPosts()
    await flush()
    expect(posted).toEqual([13])
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('autre onglet')
    expect(host.textContent).not.toMatch(/00:13:00|13:00/)
  })

  it('records a ticket once when the second tab saves while the first is still sending', async () => {
    storePaused(13)
    await mount()
    const tabs = await openTab(view.element)
    await click(view.save())
    tabs.second()
    await click(view.save())
    answerPosts()
    await flush()
    expect(posted).toEqual([13])
  })

  it('keeps the time added elsewhere when a stale tab resumes', async () => {
    storePaused(10)
    await mount()
    const tabs = await openTab(view.element)
    tabs.second()
    await click(view.resume())
    vi.setSystemTime(Date.now() + 50 * MIN)
    await advance(1000)
    await click(view.pause())
    tabs.first()
    await click(view.resume())
    await click(view.pause())
    expect(stored()!.accumulatedMs).toBe(60 * MIN + 1000)
    expect(host.textContent).toMatch(/01:00:01|60:01/)
  })

  it('hands the run over when the same ticket is resumed in a second tab', async () => {
    await mount()
    await click(view.start())
    await advance(3000)
    const tabs = await openTab(view.element)
    // Merely opening the ticket elsewhere does not stop the first tab.
    await advance(2000)
    expect(stored()).toMatchObject({ running: true })
    tabs.second()
    await click(view.resume())
    await advance(2000)
    tabs.first()
    expect(view.resume()).toBeTruthy()
    tabs.second()
    expect(view.pause()).toBeTruthy()
    expect(stored()).toMatchObject({ running: true })
  })

  it('keeps what was counted after a resume made while the entry was being sent', async () => {
    storePaused(13)
    await mount()
    await click(view.save())
    await click(view.resume())
    await advance(3000)
    answerPosts()
    await flush()
    await advance(2000)
    await click(view.pause())
    expect(posted).toEqual([13])
    expect(stored()!.accumulatedMs).toBe(5000)
  })

  it('says nothing about another send when both clicks land in the same instant', async () => {
    storePaused(13)
    await mount()
    const save = view.save()
    await act(async () => { save.click(); save.click() })
    expect(host.querySelector('[role="alert"]')).toBeNull()
    answerPosts()
    await flush()
    expect(posted).toEqual([13])
  })

  /** The first tab runs the timer for 2 min, a second one opens, and the first keeps beating. */
  const runningElsewhere = async () => {
    await mount()
    await click(view.start())
    await advance(2 * MIN)
    const tabs = await openTab(view.element)
    await advance(3000)
    tabs.second()
    return tabs
  }

  it('records from a second tab a timer still running in the first', async () => {
    const tabs = await runningElsewhere()
    await click(view.save())
    // The shown duration was behind: nothing is sent, but the first tab is stopped.
    expect(posted).toEqual([])
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('autre onglet')
    expect(stored()).toMatchObject({ running: false, accumulatedMs: 2 * MIN + 3000 })
    await advance(3000)
    tabs.first()
    expect(view.resume()).toBeTruthy()
    tabs.second()
    await click(view.save())
    answerPosts()
    await flush()
    expect(posted).toEqual([2])
    expect(stored()).toBeNull()
    // The first tab still shows the recorded duration: saving it sends nothing more.
    tabs.first()
    await click(view.save())
    answerPosts()
    await flush()
    expect(posted).toEqual([2])
  })

  it('counts up to the takeover when a second tab resumes over a throttled run', async () => {
    await mount()
    await click(view.start())
    await advance(3000)
    const tabs = await openTab(view.element)
    // 30 s without a tick of the first tab.
    vi.setSystemTime(Date.now() + 30_000)
    tabs.second()
    await click(view.resume())
    await click(view.pause())
    expect(stored()!.accumulatedMs).toBe(33_000)
  })

  it('records an abandoned run up to its last heartbeat only', async () => {
    localStorage.setItem('timer-state-90', JSON.stringify({ running: true, startedAt: T0 - 180 * MIN, seenAt: T0 - 167 * MIN, accumulatedMs: 0 }))
    await mount()
    await click(view.save())
    answerPosts()
    await flush()
    expect(posted).toEqual([13])
    expect(stored()).toBeNull()
  })

  it('keeps what was counted by a resume paused before the entry was sent', async () => {
    storePaused(13)
    await mount()
    await click(view.save())
    await click(view.resume())
    await advance(3000)
    await click(view.pause())
    answerPosts()
    await flush()
    expect(posted).toEqual([13])
    expect(stored()).toMatchObject({ running: false, accumulatedMs: 3000 })
    expect(host.textContent).toMatch(/00:00:03|00:03/)
  })

  it('pauses its run when the tab is closed or reloaded', async () => {
    await mount()
    await click(view.start())
    await advance(3000)
    await act(async () => { window.dispatchEvent(new Event('pagehide')) })
    expect(stored()).toMatchObject({ running: false, accumulatedMs: 3000 })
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

describe('stale conversation field', () => {
  const twoTabs = async () => {
    storePaused(10)
    await act(async () => { root.render(<Field />) })
    const tabs = await openTab(<Field />)
    // The second tab adds 30 min; the first one still shows 10.
    tabs.second()
    await click(byTitle('+30 min'))
    tabs.first()
  }

  it('adjusts from the stored total, not from what it shows', async () => {
    await twoTabs()
    await click(byTitle('+5 min'))
    expect(stored()!.accumulatedMs).toBe(45 * MIN)
  })

  it('does not discard time it has never shown', async () => {
    await twoTabs()
    await click(byTitle('Annuler'))
    expect(stored()!.accumulatedMs).toBe(40 * MIN)
    expect(host.textContent).toContain('00:40:00')
    await click(byTitle('Annuler'))
    expect(stored()).toBeNull()
  })

  /** The first tab runs the timer for 2 min, a second one opens, then the first one goes on. */
  const runningElsewhere = async () => {
    await act(async () => { root.render(<Field />) })
    await click(byText('Démarrer'))
    await advance(2 * MIN)
    return openTab(<Field />)
  }

  it('discards a timer still running in another tab, on the second click', async () => {
    const tabs = await runningElsewhere()
    await advance(3000)
    tabs.second()
    await click(byTitle('Annuler'))
    expect(stored()).toMatchObject({ running: false, accumulatedMs: 2 * MIN + 3000 })
    await advance(3000)
    await click(byTitle('Annuler'))
    expect(stored()).toBeNull()
    // The first tab still shows the discarded duration: saving it sends nothing.
    tabs.first()
    await click(button((b) => b.title.startsWith('Sauvegarder')))
    expect(posted).toEqual([])
    expect(byText('Démarrer')).toBeTruthy()
  })

  it('counts up to the adjustment when the other tab is throttled', async () => {
    const tabs = await runningElsewhere()
    vi.setSystemTime(Date.now() + 30_000)
    tabs.second()
    await click(byTitle('+5 min'))
    expect(stored()).toMatchObject({ running: false, accumulatedMs: 7 * MIN + 30_000 })
  })
})
