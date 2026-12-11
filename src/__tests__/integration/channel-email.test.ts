import { describe, it, expect } from 'vitest'
import { buildConfig, getPayload, type CollectionConfig } from 'payload'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { supportPlugin } from '../../plugin'
import { createChannelsWebhookEndpoint } from '../../endpoints/channels'
import { resolveSlugs } from '../../utils/slugs'

const Users: CollectionConfig = { slug: 'users', auth: true, fields: [] }
const Media: CollectionConfig = { slug: 'media', upload: { staticDir: '/tmp/payload-support-test-media' }, fields: [] }

/**
 * A channel contact only has a made-up address. `.channel` is a real top-level
 * domain, so mail sent there would leave for whoever owns it.
 */
describe('no email leaves for a channel contact', () => {
  it('drops the reply and the reply-to, and still mails everyone else', async () => {
    process.env.CONTACT_EMAIL = 'team@example.com'
    process.env.CHANNELS_WEBHOOK_SECRET = 'test-channel-secret'
    process.env.CRON_SECRET = 'test-cron-secret'
    const sent: Array<Record<string, unknown>> = []
    const config = await buildConfig({
      secret: 'test-secret-channel-email',
      db: sqliteAdapter({ client: { url: ':memory:' } }),
      editor: lexicalEditor(),
      collections: [Users, Media],
      email: () => ({
        name: 'recorder', defaultFromAddress: 'support@example.com', defaultFromName: 'Support',
        sendEmail: async (message) => { sent.push(message as Record<string, unknown>) },
      }),
      plugins: [supportPlugin({ features: { chat: false, pendingEmails: false }, skipViews: true })],
      telemetry: false,
      typescript: { autoGenerate: false },
    })
    const payload = await getPayload({ config })
    const agent = await payload.create({ collection: 'users', data: { email: 'agent@example.com', password: 'test-pw-12345' }, overrideAccess: true })

    const replies: Array<number | string> = []
    const tickets: number[] = []

    for (const provider of ['whatsapp', 'messenger']) {
      const res = await (createChannelsWebhookEndpoint(resolveSlugs({ users: 'users' })).handler as (r: unknown) => Promise<Response>)({
        payload,
        headers: new Headers({ 'x-channel-secret': 'test-channel-secret' }),
        json: async () => ({ provider, from: '33612345678', name: 'Jean', text: 'Bonjour' }),
      })
      const { ticketId } = (await res.json()) as { ticketId: number }
      tickets.push(ticketId)
      replies.push((await payload.create({
        collection: 'ticket-messages',
        data: { ticket: ticketId, body: 'Our answer', authorType: 'admin', authorAdmin: agent.id },
        overrideAccess: true,
      })).id)
      // Written earlier, due now: the scheduled sender must not record a delivery either.
      replies.push((await payload.create({
        collection: 'ticket-messages',
        data: { ticket: ticketId, body: 'Later answer', authorType: 'admin', authorAdmin: agent.id, scheduledAt: new Date(Date.now() - 1000).toISOString() },
        overrideAccess: true,
      })).id)
      await payload.update({ collection: 'tickets', id: ticketId, data: { status: 'resolved' }, overrideAccess: true })
    }
    await payload.sendEmail({ to: ['33612345678@whatsapp.channel', 'real@example.com'], subject: 'mixed', html: 'x' })
    const as = (path: string, body: object = {}) => {
      const endpoint = payload.config.endpoints.find((e) => e.path === path && e.method === 'post')!
      return (endpoint.handler as (r: unknown) => Promise<Response>)({
        payload, user: { ...agent, collection: 'users' }, headers: new Headers({ 'x-cron-secret': 'test-cron-secret' }), json: async () => body, url: `http://localhost/api${path}`,
      })
    }
    expect((await as('/support/process-scheduled')).status).toBe(200)
    const resent = await as('/support/resend-notification', { messageId: replies[0] })
    // A manual reminder would also arm the automatic closure of a contact it never reached.
    await payload.update({ collection: 'tickets', id: tickets[0]!, data: { status: 'waiting_client' }, overrideAccess: true })
    const notes = () => payload.count({ collection: 'ticket-messages', where: { ticket: { equals: tickets[0] } }, overrideAccess: true })
    const before = (await notes()).totalDocs
    expect((await as('/support/send-reminder', { ticketId: tickets[0] })).status).toBe(422)
    expect((await notes()).totalDocs).toBe(before)
    expect((await payload.findByID({ collection: 'tickets', id: tickets[0]!, overrideAccess: true })).autoCloseScheduledAt).toBeFalsy()
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(resent.status).toBe(422)
    expect(((await resent.json()) as { error: string }).error).toContain('Non envoyé')
    // Nothing left, so nothing may claim it did.
    const { docs } = await payload.find({ collection: 'ticket-messages', where: { id: { in: replies } }, overrideAccess: true })
    expect(docs).toHaveLength(4)
    expect(docs.filter((m) => m.emailSentAt || m.emailSentTo)).toEqual([])
    expect(docs.filter((m) => m.scheduledAt).map((m) => m.scheduledSent)).toEqual([true, true])

    const addresses = sent.flatMap((m) => [m.to, m.cc, m.bcc, m.replyTo].flat().filter(Boolean).map(String))
    expect(addresses.filter((a) => a.includes('.channel'))).toEqual([])
    // The team is still told about the incoming message, and the real recipient is kept.
    expect(addresses).toContain('team@example.com')
    expect(sent.find((m) => m.subject === 'mixed')?.to).toEqual(['real@example.com'])
  }, 60_000)
})
