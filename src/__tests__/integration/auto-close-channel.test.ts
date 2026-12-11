import type { Payload, PayloadRequest } from 'payload'
import { beforeAll, describe, expect, it } from 'vitest'
import { buildTestPayload } from './buildTestPayload'
import { createAutoCloseEndpoint } from '../../endpoints/auto-close'
import { DEFAULT_SLUGS } from '../../utils/slugs'

/**
 * A WhatsApp or Messenger contact has no mailbox: no reminder reaches them, so
 * their silence means nothing and their ticket must not be closed for it.
 */
describe('auto-close and channel contacts', () => {
  let payload: Payload
  const LONG_AGO = '2020-01-01T00:00:00.000Z'

  beforeAll(async () => {
    payload = await buildTestPayload()
    process.env.CRON_SECRET = 'test-cron-secret'
  }, 60_000)

  const client = (email: string): Promise<any> =>
    payload.create({
      collection: 'support-clients',
      data: { email, password: 'test-pw-12345', firstName: 'A', lastName: 'C', company: 'C' },
      overrideAccess: true,
    })

  /** A ticket waiting on its client since long ago. */
  const waiting = async (owner: { id: number | string }, data: Record<string, unknown> = {}): Promise<any> => {
    const ticket: any = await payload.create({
      collection: 'tickets',
      data: { subject: 'waiting', client: owner.id, status: 'open', priority: 'normal' } as any,
      overrideAccess: true,
    })
    await payload.db.updateOne({
      collection: 'tickets',
      id: ticket.id,
      data: { status: 'waiting_client', updatedAt: LONG_AGO, ...data },
    })
    return ticket
  }

  const run = async () => {
    const req = {
      payload,
      url: 'http://localhost/api/support/auto-close',
      headers: new Headers({ 'x-cron-secret': 'test-cron-secret' }),
    } as unknown as PayloadRequest
    return (await createAutoCloseEndpoint(DEFAULT_SLUGS).handler!(req)).json() as Promise<any>
  }

  const read = (id: number | string): Promise<any> =>
    payload.findByID({ collection: 'tickets', id, depth: 0, overrideAccess: true })

  it('reminds the others, and never a channel contact', async () => {
    const mail = await client('someone@example.com')
    // Created first: the channel tickets below are newer and fill a whole batch.
    const other = await waiting(mail)
    const channel = []
    for (const provider of ['whatsapp', 'messenger']) {
      channel.push(await client(`33600000000@${provider}.channel`))
    }
    const silent: any[] = []
    for (let i = 0; i < 50; i++) silent.push(await waiting(channel[i % 2]))

    expect(await run()).toMatchObject({ reminded: 1, closed: 0, errors: 0 })

    expect((await read(other.id)).autoCloseRemindedAt).toBeTruthy()
    for (const ticket of silent.slice(0, 2)) {
      expect((await read(ticket.id)).autoCloseRemindedAt ?? null).toBeNull()
    }
  }, 120_000)

  it('closes the others, and never a channel contact, whatever was recorded before', async () => {
    const mail = await client('closing@example.com')
    const channel = await client('33611111111@whatsapp.channel')
    const other = await waiting(mail, { autoCloseRemindedAt: LONG_AGO })
    // A reminder noted, or a deadline armed, by an earlier version.
    const reminded = await waiting(channel, { autoCloseRemindedAt: LONG_AGO })
    const scheduled = await waiting(channel, { autoCloseScheduledAt: LONG_AGO })

    const result = await run()

    expect(result.errors).toBe(0)
    expect((await read(other.id)).status).toBe('resolved')
    expect((await read(reminded.id)).status).toBe('waiting_client')
    expect((await read(scheduled.id)).status).toBe('waiting_client')
  }, 60_000)
})
