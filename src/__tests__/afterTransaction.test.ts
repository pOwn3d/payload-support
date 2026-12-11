import { describe, it, expect, vi } from 'vitest'
import { afterTransaction, onceCommitted, rollbackHooks, stopOnRollback } from '../utils/transaction'
import { createTicketsCollection } from '../collections/Tickets'
import { resolveSlugs } from '../utils/slugs'

/** Detached work waits for the commit, and is dropped on rollback. */
describe('afterTransaction', () => {
  // Real adapters never reuse a transaction id.
  let last = 0
  const setup = () => {
    const id = `tx-${++last}`
    const db = { commitTransaction: vi.fn(async () => {}), rollbackTransaction: vi.fn(async () => {}) }
    return { db, id, req: { transactionID: id, payload: { db } } as never }
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 200))

  it('runs the task once the transaction is committed, not before', async () => {
    const { db, id, req } = setup()
    const task = vi.fn()
    afterTransaction(req, task)
    await tick()
    expect(task).not.toHaveBeenCalled()
    await (db.commitTransaction as (id: string) => Promise<void>)(id)
    await tick()
    expect(task).toHaveBeenCalledTimes(1)
  })

  it('drops the task when the transaction is rolled back', async () => {
    const { db, id, req } = setup()
    const task = vi.fn()
    afterTransaction(req, task)
    await (db.rollbackTransaction as (id: string) => Promise<void>)(id)
    await tick()
    expect(task).not.toHaveBeenCalled()
  })

  it.each([
    ['afterTransaction', async (req: never, task: () => Promise<unknown>) => afterTransaction(req, task)],
    ['onceCommitted', onceCommitted],
  ])('drops what %s is given once the operation has lost its transaction', async (_name, defer) => {
    const { db, id, req } = setup()
    const task = vi.fn(async () => {})
    await rollbackHooks.beforeOperation[0]!({ args: {}, operation: 'create', req } as never)
    // What Payload does when a nested operation fails.
    await (db.rollbackTransaction as (id: string) => Promise<void>)(id)
    delete (req as { transactionID?: string }).transactionID
    await defer(req, task)
    await tick()
    expect(task).not.toHaveBeenCalled()
  })

  it('runs the task at once without a transaction', async () => {
    const task = vi.fn()
    afterTransaction({ payload: { db: {} } } as never, task)
    await tick()
    expect(task).toHaveBeenCalledTimes(1)
  })

  // The other documents of a bulk operation reach their hooks after the rollback.
  it('starts no hook once the operation has lost its transaction', async () => {
    const { db, id, req } = setup()
    const hook = vi.fn()
    await rollbackHooks.beforeOperation[0]!({ args: {}, operation: 'update', req } as never)
    await (db.rollbackTransaction as (id: string) => Promise<void>)(id)
    await expect(stopOnRollback([hook])[0]!({ req })).rejects.toThrow('rolled back')
    expect(hook).not.toHaveBeenCalled()
  })

  it('stops the cascade of a ticket delete as soon as the transaction is lost', async () => {
    const slugs = resolveSlugs()
    const { db, id, req } = setup()
    const remove = vi.fn(async () => (db.rollbackTransaction as (id: string) => Promise<void>)(id))
    Object.assign((req as { payload: object }).payload, {
      delete: remove,
      collections: { [slugs.ticketMessages]: {}, [slugs.ticketActivityLog]: {}, [slugs.timeEntries]: {} },
    })
    await rollbackHooks.beforeOperation[0]!({ args: {}, operation: 'delete', req } as never)
    const cascade = createTicketsCollection(slugs).hooks!.beforeDelete![0]!
    await expect(Promise.resolve(cascade({ id: 1, req } as never))).rejects.toThrow('rolled back')
    expect(remove).toHaveBeenCalledTimes(1)
  })
})
