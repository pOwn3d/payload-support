import { describe, it, expect } from 'vitest'
import { buildTestPayload } from './buildTestPayload'

const PW = 'test-pw-12345'

/**
 * `tickets.totalTimeMinutes` is a rollup maintained by the TimeEntries hooks, and
 * it is what staff views and exports show. It only had an afterChange hook, so a
 * deleted entry stayed counted forever.
 */
describe('time entries → ticket rollup', () => {
  it('recomputes totalTimeMinutes on create AND on delete', async () => {
    const payload = await buildTestPayload()

    const client = await payload.create({ collection: 'support-clients', data: { email: 'time@example.com', password: PW, firstName: 'T', lastName: 'E', company: 'T' }, overrideAccess: true })
    const ticket = await payload.create({ collection: 'tickets', data: { subject: 'time rollup', client: client.id, status: 'open', priority: 'normal' }, overrideAccess: true })

    const first = await payload.create({ collection: 'time-entries', data: { ticket: ticket.id, duration: 30, date: new Date().toISOString() }, overrideAccess: true })
    await payload.create({ collection: 'time-entries', data: { ticket: ticket.id, duration: 20, date: new Date().toISOString() }, overrideAccess: true })

    const afterCreate = await payload.findByID({ collection: 'tickets', id: ticket.id, depth: 0, overrideAccess: true })
    expect((afterCreate as { totalTimeMinutes?: number }).totalTimeMinutes).toBe(50)

    await payload.delete({ collection: 'time-entries', id: first.id, overrideAccess: true })

    const afterDelete = await payload.findByID({ collection: 'tickets', id: ticket.id, depth: 0, overrideAccess: true })
    expect((afterDelete as { totalTimeMinutes?: number }).totalTimeMinutes).toBe(20)
  }, 60_000)

  const ticketWithEntries = async (name: string, tags: string[], entries: number) => {
    const payload = await buildTestPayload()
    const client = await payload.create({ collection: 'support-clients', data: { email: `${name}@example.com`, password: PW, firstName: 'T', lastName: 'E', company: 'T' }, overrideAccess: true })
    const ticket = await payload.create({ collection: 'tickets', data: { subject: name, client: client.id, status: 'open', priority: 'normal', tags } as never, overrideAccess: true })
    for (let n = 0; n < entries; n++) await payload.create({ collection: 'time-entries', data: { ticket: ticket.id, duration: 10, date: new Date().toISOString() } as never, overrideAccess: true })
    return ticket.id
  }

  /** The ticket keeps each of its tags once, the right total, and can still be edited. */
  const expectWhole = async (id: number | string, tags: string[], total: number) => {
    const payload = await buildTestPayload()
    const read = async () => (await payload.findByID({ collection: 'tickets', id, depth: 0, overrideAccess: true })) as unknown as { tags?: string[]; totalTimeMinutes: number; status: string }
    const after = await read()
    expect([...(after.tags ?? [])].sort()).toEqual(tags)
    expect(after.totalTimeMinutes).toBe(total)
    await payload.update({ collection: 'tickets', id, data: { status: 'resolved' } as never, overrideAccess: true })
    expect((await read()).status).toBe('resolved')
  }

  it('keeps the tags once when the duration of several entries is edited together', async () => {
    const payload = await buildTestPayload()
    const id = await ticketWithEntries('bulk-edit', ['design', 'seo'], 8)

    const result = await payload.update({ collection: 'time-entries', where: { ticket: { equals: id } }, data: { duration: 15 } as never, overrideAccess: true })
    expect(result.errors).toEqual([])
    await expectWhole(id, ['design', 'seo'], 120)
  }, 30_000)

  it('keeps the tags of both tickets when several entries are moved together', async () => {
    const payload = await buildTestPayload()
    const from = await ticketWithEntries('bulk-move-from', ['design', 'seo'], 8)
    const to = await ticketWithEntries('bulk-move-to', ['design', 'seo'], 1)

    const result = await payload.update({ collection: 'time-entries', where: { ticket: { equals: from } }, data: { ticket: to } as never, overrideAccess: true })
    expect(result.errors).toEqual([])
    await expectWhole(from, ['design', 'seo'], 0)
    await expectWhole(to, ['design', 'seo'], 90)
  }, 30_000)

  it('leaves a ticket without tags without any', async () => {
    const payload = await buildTestPayload()
    const id = await ticketWithEntries('bulk-untagged', [], 1)

    await payload.update({ collection: 'time-entries', where: { ticket: { equals: id } }, data: { duration: 25 } as never, overrideAccess: true })
    await expectWhole(id, [], 25)
  }, 30_000)
})
