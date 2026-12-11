import { describe, it, expect } from 'vitest'
import { serverReq } from '../utils/transaction'

/** The `req` handed to nested hook writes: same transaction, none of the caller. */
describe('serverReq', () => {
  const caller = (context: Record<string, unknown> = {}) =>
    ({ user: { id: 1, collection: 'support-clients' }, context, query: { depth: 2 }, transactionID: 'tx' }) as any

  it('shares the transaction without the caller identity, and leaks nothing back', () => {
    const req = caller({ custom: true })
    const nested = serverReq(req, { skipAutomation: true })
    expect(nested.transactionID).toBe('tx')
    expect(nested.user).toBeNull()
    expect(nested.context).toEqual({ skipAutomation: true })
    expect(req.context).toEqual({ custom: true })
    expect(req.user.id).toBe(1)
  })

  it('keeps the automation loop guard down a chain of nested writes', () => {
    expect(serverReq(caller({ skipAutomation: true })).context).toEqual({ skipAutomation: true })
  })
})
