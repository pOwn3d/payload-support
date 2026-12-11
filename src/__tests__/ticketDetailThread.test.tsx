// @vitest-environment happy-dom
/** The admin ticket screens, driven through the real components with a stand-in API. */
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
  const value = { features: {} }
  return { useFeatures: () => value }
})

import { TicketDetailClient } from '../views/TicketDetailView/client'
import { fetchTicketMessages } from '../components/TicketConversation/fetchTicketMessages'

const messages = Array.from({ length: 201 }, (_, i) => ({
  id: i + 1, body: `message number ${i + 1}.`, authorType: 'client', createdAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
}))

let root: Root
let host: HTMLDivElement
let writes: Array<{ url: string; method: string; body: Record<string, unknown> }>
let refuseTags: 'status' | 'network' | null
let refuseDate = false

beforeEach(async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  writes = []
  refuseTags = null
  refuseDate = false
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method && init.method !== 'GET') {
      const body = JSON.parse(init.body || '{}') as Record<string, unknown>
      writes.push({ url, method: init.method, body })
      if (body.tags && refuseTags === 'network') throw new TypeError('offline')
      if ('fixedAmountBilledAt' in body && refuseDate) return { ok: false, status: 400, json: async () => ({}) }
      if (body.tags && refuseTags === 'status') return { ok: false, status: 400, json: async () => ({}) }
    }
    const query = new URL(url, 'http://localhost')
    let body: unknown = { docs: [] }
    if (query.pathname === '/api/ticket-messages') {
      // Paginates like Payload.
      const limit = Number(query.searchParams.get('limit'))
      const page = Number(query.searchParams.get('page') || 1)
      body = { docs: messages.slice((page - 1) * limit, page * limit), hasNextPage: page * limit < messages.length }
    } else if (query.pathname === '/api/tickets/90') {
      body = { id: 90, ticketNumber: 'TK-0090', subject: 'Thread', status: 'open', tags: ['seo'], createdAt: messages[0]!.createdAt, billedAmount: 300, fixedAmountBilledAt: '2026-11-20T12:00:00.000Z' }
    }
    return { ok: true, status: 200, json: async () => body }
  }))
  Element.prototype.scrollIntoView = () => {}
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => root.render(<TicketDetailClient />))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const tagWrites = () => writes.filter((w) => 'tags' in w.body)

async function addTag(value: string) {
  const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'detail.addTagBtn')!
  await act(async () => button.click())
  const field = host.querySelector<HTMLSelectElement>('select[aria-label="detail.addTag"]')!
  expect(field).not.toBeNull()
  await act(async () => {
    field.value = value
    field.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

describe('admin ticket view', () => {
  it('shows the billing date of a fixed amount and lets it be changed', async () => {
    const label = [...host.querySelectorAll('label')].find((l) => l.textContent === 'detail.billing.billingDate')!
    const field = host.querySelector<HTMLInputElement>(`[id="${label.htmlFor}"]`)!
    expect(field.value).toBe('2026-11-20')
    const leave = () => act(async () => { field.dispatchEvent(new Event('focusout', { bubbles: true })) })
    const dateWrites = () => writes.filter((w) => 'fixedAmountBilledAt' in w.body).map((w) => w.body)

    await leave()
    expect(dateWrites()).toEqual([])
    field.value = '2026-10-31'
    await leave()
    expect(dateWrites()).toEqual([{ fixedAmountBilledAt: '2026-10-31T12:00:00.000Z' }])
    expect(host.textContent).not.toContain('detail.billing.billingDateError')

    refuseDate = true
    field.value = '2026-09-30'
    await leave()
    expect(host.textContent).toContain('detail.billing.billingDateError')
  })

  it('shows the messages past the first page', () => {
    expect(host.textContent).toContain('message number 201.')
    expect(host.textContent).toContain('message number 1.')
  })

  it('marks the ticket read without updating the ticket itself', () => {
    expect(writes.filter((w) => w.method === 'PATCH')).toEqual([])
    expect(writes).toContainEqual({ url: '/api/support/mark-read', method: 'POST', body: { ticketId: '90' } })
  })

  it('saves tags as the values the collection accepts', async () => {
    await addTag('design')

    expect(tagWrites().map((w) => w.body)).toEqual([{ tags: ['seo', 'design'] }])
    expect(host.textContent).toContain('Design')
  })

  it.each(['status', 'network'] as const)('says so and keeps the previous tags when saving fails (%s)', async (failure) => {
    refuseTags = failure
    await addTag('design')

    expect(host.querySelector('[role="alert"]')?.textContent).toBe('detail.tagError')
    expect(host.querySelectorAll('button[aria-label="detail.removeTag"]')).toHaveLength(1)
  })
})

describe('fetchTicketMessages', () => {
  it('hands back the failing page, so an expired session stays visible', async () => {
    vi.stubGlobal('fetch', async (url: string) =>
      url.endsWith('page=1')
        ? new Response(JSON.stringify({ docs: [1], hasNextPage: true }))
        : new Response('', { status: 401 }))

    expect((await fetchTicketMessages(90)).status).toBe(401)
  })
})
