import { describe, it, expect, vi } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildTestPayload } from './buildTestPayload'

const session = vi.hoisted(() => ({ cookie: '' }))
vi.mock('next/headers', () => ({ headers: async () => new Headers({ cookie: session.cookie }) }))
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('not found') },
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
}))
vi.mock('next/link', () => ({ default: (props: { children?: ReactNode }) => createElement('a', props) }))

import TicketDetailPage from '../../portal/auth/tickets/detail/page'

const PW = 'test-pw-12345'

/** The portal ticket page, rendered on the server against a real database. */
describe('portal ticket page', () => {
  it('shows every message, and opening it clears the unread badge without touching updatedAt', async () => {
    const payload = await buildTestPayload()
    const client = await payload.create({
      collection: 'support-clients',
      data: { email: 'thread@example.com', password: PW, firstName: 'T', lastName: 'H', company: 'Co' },
      overrideAccess: true,
    })
    const created = await payload.create({
      collection: 'tickets', data: { subject: 'Long thread', client: client.id, tags: ['seo'] }, overrideAccess: true,
    })
    for (let i = 1; i <= 101; i++) {
      await payload.create({
        collection: 'ticket-messages',
        data: { ticket: created.id, body: `message number ${i}.`, authorType: 'client', authorClient: client.id, skipNotification: true },
        overrideAccess: true,
      })
    }
    const { token } = await payload.login({ collection: 'support-clients', data: { email: 'thread@example.com', password: PW } })
    session.cookie = `payload-token=${token}`
    // Hooks of the last message may still be writing on the ticket.
    await new Promise((resolve) => setTimeout(resolve, 500))
    const before = await payload.findByID({ collection: 'tickets', id: created.id, depth: 0, overrideAccess: true })

    const html = renderToStaticMarkup(await TicketDetailPage({ params: Promise.resolve({ id: String(created.id) }) }))
    await new Promise((resolve) => setTimeout(resolve, 500))
    const after = await payload.findByID({ collection: 'tickets', id: created.id, depth: 0, overrideAccess: true })

    expect(html).toContain('101 messages')
    expect(html).toContain('message number 101.')
    expect(after.updatedAt).toBe(before.updatedAt)
    // The badge rule of `SupportHeader`.
    expect(new Date(after.lastClientReadAt as string) >= new Date(after.updatedAt)).toBe(true)
    expect(after).toMatchObject({ subject: 'Long thread', tags: ['seo'], client: client.id })

    // A failing read marker is reported, and the page still renders.
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(payload.db, 'updateOne').mockRejectedValueOnce(new Error('database down'))
    const again = renderToStaticMarkup(await TicketDetailPage({ params: Promise.resolve({ id: String(created.id) }) }))
    expect(again).toContain('101 messages')
    expect(warned).toHaveBeenCalledWith('[support] Could not mark the ticket as read:', expect.any(Error))
    vi.restoreAllMocks()
  }, 120_000)
})
