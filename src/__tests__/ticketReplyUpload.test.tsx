// @vitest-environment happy-dom
/** A file added to an agent reply travels as an attachment of the message. */
import React, { act, useEffect } from 'react'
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
vi.mock('../components/RichTextEditor', () => ({
  RichTextEditor: React.forwardRef(function Editor(
    { onChange }: { onChange: (html: string, text: string) => void },
    ref: React.Ref<unknown>,
  ) {
    React.useImperativeHandle(ref, () => ({ clear: () => {}, setContent: () => {} }))
    useEffect(() => { onChange('<p>See file</p>', 'See file') }, [])
    return null
  }),
}))

import { TicketDetailClient } from '../views/TicketDetailView/client'

let root: Root
let host: HTMLDivElement
let sent: Array<Record<string, unknown>>
let refuseUploads = false
const uploads: string[] = []

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  sent = []
  uploads.length = 0
  refuseUploads = false
  vi.stubGlobal('alert', vi.fn())
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: unknown }) => {
    let body: unknown = { docs: [] }
    if (url.startsWith('/api/tickets/90')) {
      body = { id: 90, ticketNumber: 'TK-0090', subject: 'S', status: 'open', createdAt: new Date().toISOString() }
    }
    if (url === '/api/support/attachment-target') body = { collection: 'ticket-attachments', field: 'uploads' }
    if (init?.method === 'POST' && (url === '/api/ticket-attachments' || url === '/api/media')) {
      uploads.push(url)
      body = { doc: { id: 7, filename: 'a.txt', url: `${url}/file/a.txt` } }
    }
    if (url === '/api/ticket-messages' && init?.method === 'POST') sent.push(JSON.parse(init.body as string))
    const refused = refuseUploads && uploads.includes(url)
    return { ok: !refused, status: refused ? 400 : 200, json: async () => body }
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

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })

async function replyWithFile() {
    await act(async () => { root.render(<TicketDetailClient />) })
    await flush()

    const input = host.querySelector('input[type="file"]') as HTMLInputElement
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['x'], 'a.txt', { type: 'text/plain' })] })
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => { (host.querySelector('[data-action="send-reply"]') as HTMLButtonElement).click() })
    await flush()
}

describe('agent reply with a file', () => {
  it('sends the uploaded id in `attachments` and leaves the text alone', async () => {
    await replyWithFile()
    expect(uploads).toEqual(['/api/ticket-attachments'])
    expect(sent).toHaveLength(1)
    expect(sent[0].attachments).toEqual([{ uploads: [7] }])
    expect(sent[0].body).toBe('See file')
    expect(sent[0].bodyHtml).toBe('<p>See file</p>')
  })

  it('sends nothing when the file is refused', async () => {
    refuseUploads = true
    await replyWithFile()
    expect(uploads).toHaveLength(1)
    expect(sent).toHaveLength(0)
    expect(alert).toHaveBeenCalledWith('Fichier refusé : a.txt')
  })
})
