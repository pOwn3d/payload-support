import { describe, it, expect, vi } from 'vitest'
import { createTicketActivityLogCollection } from '../collections/TicketActivityLog'
import { resolveSlugs } from '../utils/slugs'

/** Access rules run inside the transaction of a write: their reads have to join it. */
describe('access rules inside a transaction', () => {
  it('reads the accessible tickets of a client in the transaction of the request', async () => {
    const find = vi.fn(async () => ({ docs: [] }))
    const req = { payload: { find }, user: { id: 1, collection: 'support-clients' }, context: {}, query: {}, transactionID: 'tx' }
    const read = createTicketActivityLogCollection(resolveSlugs()).access!.read!
    await read({ req } as never)
    expect(find).toHaveBeenCalled()
    for (const [args] of find.mock.calls as unknown as Array<[{ req?: { transactionID?: string } }]>) {
      expect(args.req?.transactionID).toBe('tx')
    }
  })
})
