// @vitest-environment happy-dom
/** What staff see on the reply to a channel contact, whom no email can reach. */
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
vi.mock('../components/TicketConversation/hooks/useDocumentIdFromUrl', () => {
  const value = { id: 90 }
  return { useDocumentIdFromUrl: () => value }
})

import { TicketDetailClient } from '../views/TicketDetailView/client'
import TicketConversation from '../components/TicketConversation'

let root: Root
let host: HTMLDivElement

async function show(view: React.ReactElement, email: string, delivery: object = {}) {
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url, 'http://localhost').pathname
    let body: unknown = { docs: [] }
    if (path === '/api/ticket-messages') {
      body = { docs: [{ id: 1, body: 'Our answer', authorType: 'admin', createdAt: '2026-12-01T10:00:00.000Z', ...delivery }] }
    } else if (path === '/api/tickets/90') {
      body = {
        id: 90, ticketNumber: 'TK-0090', subject: 'Channel', status: 'open', createdAt: '2026-12-01T09:00:00.000Z',
        client: { id: 5, email, firstName: 'Jean', lastName: 'C', company: 'Co' },
      }
    }
    return { ok: true, status: 200, json: async () => body }
  })
  await act(async () => root.render(view))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  expect(host.textContent).toContain('Our answer')
}

const resendButtons = () =>
  [...host.querySelectorAll('button')].filter((b) => /Renvoyer email|actions\.resendEmail/.test(b.textContent || ''))

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  Element.prototype.scrollIntoView = () => {}
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe.each([
  ['ticket view', <TicketDetailClient key="detail" />],
  ['ticket conversation', <TicketConversation key="conversation" />],
])('%s', (_name, view) => {
  it.each([
    ['nothing recorded', {}],
    ['a send recorded by an earlier version', { emailSentAt: '2026-12-01T10:00:01.000Z', emailSentTo: '336@whatsapp.channel' }],
  ])('says the reply was not sent, with %s', async (_label, delivery) => {
    await show(view, '336@whatsapp.channel', delivery)

    expect(host.textContent).toMatch(/Non envoyé|detail\.notSent/)
    expect(host.textContent).not.toMatch(/✓ Envoyé|✉ Envoyé/)
    expect(resendButtons()).toEqual([])
  })

  it('keeps the sent mark and the resend button for a real mailbox', async () => {
    await show(view, 'jean@example.com', { emailSentAt: '2026-12-01T10:00:01.000Z', emailSentTo: 'jean@example.com' })

    expect(host.textContent).toContain('Envoyé')
    expect(host.textContent).not.toMatch(/Non envoyé|detail\.notSent/)
    expect(resendButtons()).toHaveLength(1)
  })
})
