// @vitest-environment happy-dom
/**
 * Plain text put into the reply editor must stay text: client fields, stored
 * message bodies and AI output are shown as written.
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
  const value = { features: { canned: true, ai: true } }
  return { useFeatures: () => value }
})

import { TicketDetailClient } from '../views/TicketDetailView/client'
import { useAI } from '../components/TicketConversation/hooks/useAI'
import TicketConversation from '../components/TicketConversation'

const TAG = '<img src=x data-probe="1">'

let root: Root
let host: HTMLDivElement

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const data = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: string }) => {
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
    if (url === '/api/support/ai') {
      const { action } = JSON.parse(init!.body!) as { action: string }
      return json({ reply: `suggested ${TAG}`, rewritten: `rewritten ${TAG}`, sentiment: action })
    }
    if (url.startsWith('/api/tickets/90')) {
      return json({ id: 90, ticketNumber: 'TK-0090', subject: 'S', status: 'open', createdAt: new Date().toISOString(), client: { id: 1, firstName: TAG, lastName: 'L', company: 'Co', email: 'c@example.com' } })
    }
    if (url.startsWith('/api/canned-responses')) return json({ docs: [{ id: 5, title: 'Hello', body: 'Bonjour {{client.firstName}}\nà bientôt' }] })
    if (url.startsWith('/api/ticket-messages')) return json({ docs: [{ id: 7, body: `message ${TAG}`, authorType: 'client', createdAt: new Date().toISOString() }] })
    return json({ docs: [] })
  }))
  Element.prototype.scrollIntoView = () => {}
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
const editors = () => [...host.querySelectorAll<HTMLElement>('.rte-editor')]
const click = (element: Element) => act(async () => { (element as HTMLElement).click() })
const button = (text: string) => {
  const found = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text) || b.getAttribute('aria-label') === text)
  if (!found) throw new Error(`button not found: ${text}`)
  return found
}
const openDetail = async () => {
  await act(async () => { root.render(<TicketDetailClient />) })
  await settle()
}
/** Fills the draft with a canned response, so that it holds the tag as text. */
const pickCanned = async () => {
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="detail.cannedResponses"]')!
  await act(async () => {
    select.value = '5'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}
const expectText = (editor: HTMLElement, text: string) => {
  expect(editor.querySelector('[data-probe]')).toBeNull()
  expect(editor.textContent).toContain(text)
  expect(editor.textContent).toContain(TAG)
}

describe('plain text inserted into the editor', () => {
  it('keeps a client name as text when a canned response is picked', async () => {
    await act(async () => { root.render(<TicketDetailClient />) })
    await settle()
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="detail.cannedResponses"]')!
    await act(async () => {
      select.value = '5'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expectText(editors().at(-1)!, 'Bonjour')
    expect(editors().at(-1)!.querySelector('br')).not.toBeNull()
  })

  it('keeps the AI suggestion as text when it is inserted in the ticket view', async () => {
    await openDetail()
    await click(button('detail.iaSuggestion'))
    await settle()
    await click(button('composer.aiSuggestion.insert'))
    expectText(editors().at(-1)!, 'suggested')
  })

  it('keeps the AI rewrite as text in the ticket view', async () => {
    await openDetail()
    await pickCanned()
    await click(button('Reformuler'))
    await click(button('Reformuler').nextElementSibling!.querySelector('button')!) // first style of the menu
    await settle()
    expectText(editors().at(-1)!, 'rewritten')
  })

  it('keeps the draft as text when a code block is added in the ticket view', async () => {
    await openDetail()
    await pickCanned()
    await click(button('Insérer un bloc de code'))
    await click(button('JavaScript'))
    expectText(editors().at(-1)!, '```javascript')
  })

  it('keeps the draft as text when a code block is added in the conversation field', async () => {
    window.history.pushState({}, '', '/admin/collections/tickets/90')
    await act(async () => { root.render(<TicketConversation />) })
    await settle()
    const draft = host.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(draft, `draft ${TAG}`)
      draft.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click(button('Insérer un bloc de code'))
    await click(button('JavaScript'))
    await click(host.querySelector('[data-action="send-reply"]')!)
    await settle()

    const sent = vi.mocked(fetch).mock.calls.find(([url, init]) => url === '/api/ticket-messages' && init?.method === 'POST')
    const { bodyHtml } = JSON.parse(String(sent![1]!.body)) as { bodyHtml: string }
    expect(bodyHtml).toContain('```javascript')
    expect(bodyHtml).toContain('&lt;img')
    expect(bodyHtml).not.toContain('<img')
  })

  it('keeps a stored message body as text when it is edited', async () => {
    await act(async () => { root.render(<TicketDetailClient />) })
    await settle()
    const edit = host.querySelector<HTMLButtonElement>('button[aria-label="detail.editMessageLabel"]')!
    await act(async () => { edit.click() })
    expectText(editors()[0], 'message')
  })

  it.each([
    ['suggestion', 'handleAiSuggestReply', 'suggested'],
    ['rewrite', 'handleAiRewrite', 'rewritten'],
  ] as const)('keeps the AI %s as text in the conversation field', async (_name, action, word) => {
    const setContent = vi.fn()
    const setReplyHtml = vi.fn()
    let api!: ReturnType<typeof useAI>
    function Probe() {
      api = useAI([{ id: 1, body: 'q', authorType: 'client' } as never], null, 'S', 'draft', () => {}, setReplyHtml, { current: { setContent, clear: () => {}, focus: () => {} } })
      return null
    }
    await act(async () => { root.render(<Probe />) })
    await act(async () => { await api[action]() })
    expect(setContent).toHaveBeenCalledWith(`${word} &lt;img src=x data-probe=&quot;1&quot;&gt;`)
    expect(setReplyHtml).toHaveBeenCalledWith(`${word} &lt;img src=x data-probe=&quot;1&quot;&gt;`)
  })
})
