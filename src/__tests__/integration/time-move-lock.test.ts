import { commitTransaction, createLocalReq, initTransaction, type Payload } from 'payload'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { buildTestPayload } from './buildTestPayload'

/**
 * Moving a time entry rewrites the total of two tickets: both rows have to be
 * queued on, the one the entry leaves included. SQLite shows which rows are
 * locked; run with `SUPPORT_TEST_POSTGRES_URL` to cover the race itself.
 */
describe('moving a time entry to another ticket', () => {
  let payload: Payload
  let client: any

  beforeAll(async () => {
    payload = await buildTestPayload({}, { transactional: true })
    client = await payload.create({
      collection: 'support-clients',
      data: { email: 'move@example.com', password: 'test-pw-12345', firstName: 'M', lastName: 'V', company: 'C' },
      overrideAccess: true,
    })
  }, 60_000)

  const ticket = (): Promise<any> =>
    payload.create({
      collection: 'tickets',
      data: { subject: 'move', client: client.id, status: 'open', priority: 'normal' },
      overrideAccess: true,
    })
  const entry = (on: number | string, duration: number, req?: any): Promise<any> =>
    payload.create({
      collection: 'time-entries',
      data: { ticket: on, duration, date: new Date().toISOString() } as any,
      overrideAccess: true,
      req,
    })
  const move = (id: number | string, to: number | string) =>
    payload.update({ collection: 'time-entries', id, data: { ticket: to } as any, overrideAccess: true })
  const total = async (id: number | string) =>
    ((await payload.findByID({ collection: 'tickets', id, depth: 0, overrideAccess: true })) as any).totalTimeMinutes

  it('locks the ticket left and the ticket joined, always in the same order', async () => {
    const first = await ticket()
    const second = await ticket()
    // From the higher id to the lower one: two opposite moves must not deadlock.
    const moved = await entry(second.id, 5)
    const updateOne = vi.spyOn(payload.db, 'updateOne')
    try {
      await move(moved.id, first.id)
      const locked = updateOne.mock.calls
        .map(([args]) => args as any)
        .filter((args) => args.collection === 'tickets' && Object.keys(args.data).join() === 'updatedAt')
        .map((args) => args.id)
      expect(locked.slice(0, 2)).toEqual([first.id, second.id])
    } finally {
      updateOne.mockRestore()
    }
    expect([await total(first.id), await total(second.id)]).toEqual([5, 0])
  }, 30_000)

  it('keeps the total of the ticket left while it receives another entry', async () => {
    const left = await ticket()
    const joined = await ticket()
    const moved = await entry(left.id, 5)
    if (process.env.SUPPORT_TEST_POSTGRES_URL) {
      // The new entry is written but not committed while the move runs.
      const req = await createLocalReq({}, payload)
      await initTransaction(req)
      await entry(left.id, 10, req)
      const moving = move(moved.id, joined.id)
      await new Promise((resolve) => setTimeout(resolve, 1000))
      await commitTransaction(req)
      await moving
    } else {
      // SQLite has a single writer: nothing can run beside the move.
      await entry(left.id, 10)
      await move(moved.id, joined.id)
    }
    expect([await total(left.id), await total(joined.id)]).toEqual([10, 5])
  }, 30_000)
})
