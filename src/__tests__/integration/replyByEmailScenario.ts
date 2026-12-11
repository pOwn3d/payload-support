import type { Payload } from 'payload'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createPendingEmailsProcessEndpoint } from '../../endpoints/pending-emails-process'
import { createSendReminderEndpoint } from '../../endpoints/send-reminder'
import { resolveSlugs } from '../../utils/slugs'
import { buildTestPayload } from './buildTestPayload'

/** An email may only invite a reply by email when the host handles inbound email. */
const PROMISES = /r[ée]pondre directement|r[ée]pondre [àa] ce message|r[ée]pondez simplement [àa] cet e-?mail/i

export function describeReplyPromise(inbound: boolean): void {
  describe(`client emails ${inbound ? 'with' : 'without'} inbound email`, () => {
    const slugs = resolveSlugs()
    const capabilities = inbound ? { inboundEmail: { handle: async () => new Response() } } : undefined
    let payload: Payload
    let admin: any
    let client: any
    let ticket: any

    const staff = () => ({ ...admin, collection: 'users' })

    /** The HTML of the email containing `marker` that `action` sends to the client. */
    const sentBy = async (marker: string, action: () => Promise<unknown>): Promise<string> => {
      const send = vi.spyOn(payload, 'sendEmail').mockResolvedValue(undefined as never)
      await action()
      const find = () => send.mock.calls
        .map(([mail]) => (mail.to === client.email ? String(mail.html) : ''))
        .find((html) => html.includes(marker))
      await vi.waitFor(() => expect(find()).toBeDefined())
      const html = find()!
      send.mockRestore()
      return html
    }

    beforeAll(async () => {
      payload = await buildTestPayload({ capabilities, features: { pendingEmails: true } })
      admin = await payload.create({ collection: 'users', data: { email: 'mail-admin@example.com', password: 'test-pw-12345' } })
      client = await payload.create({
        collection: 'support-clients',
        data: { email: 'mail-client@example.com', password: 'test-pw-12345', firstName: 'M', lastName: 'C', company: 'C' },
        overrideAccess: true,
      })
      ticket = await payload.create({
        collection: 'tickets',
        data: { subject: 'mail', client: client.id, status: 'open', priority: 'normal' } as any,
        overrideAccess: true,
      })
    }, 60_000)

    it('on a reply from the team', async () => {
      const html = await sentBy('apporte une reponse', () => payload.create({
        collection: 'ticket-messages',
        data: { ticket: ticket.id, body: 'answer', authorType: 'admin' } as any,
        overrideAccess: true,
      }))
      expect(PROMISES.test(html)).toBe(inbound)
      expect(html).toContain(`/support/tickets/${ticket.id}`)
    })

    it('on a resolved ticket', async () => {
      const html = await sentBy('rouvrir', () => payload.update({
        collection: 'tickets', id: ticket.id, data: { status: 'resolved' } as any, overrideAccess: true,
      }))
      expect(PROMISES.test(html)).toBe(inbound)
    })

    it('on a reminder', async () => {
      const endpoint = createSendReminderEndpoint(slugs, undefined, capabilities)
      const html = await sentBy('en attente de votre réponse', async () => {
        const response = await endpoint.handler({
          payload, user: staff(), json: async () => ({ ticketId: ticket.id }),
        } as any)
        expect(response.status).toBe(200)
      })
      expect(PROMISES.test(html)).toBe(inbound)
    })

    it('on a ticket opened from a pending email', async () => {
      const pending: any = await payload.create({
        collection: 'pending-emails',
        data: { senderEmail: client.email, subject: 'from mail', body: 'hello', client: client.id, status: 'pending' } as any,
        overrideAccess: true,
      })
      const endpoint = createPendingEmailsProcessEndpoint(slugs, capabilities)
      const html = await sentBy('a été enregistrée', async () => {
        const response = await endpoint.handler({
          payload, user: staff(),
          routeParams: { id: String(pending.id) },
          url: `http://localhost/api/support/pending-emails/${pending.id}/process`,
          json: async () => ({ action: 'create_ticket' }),
        } as any)
        expect(response.status).toBe(200)
      })
      expect(PROMISES.test(html)).toBe(inbound)
    })
  })
}
