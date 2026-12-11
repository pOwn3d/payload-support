import { APIError, isolateObjectProperty } from 'payload'
import type { CollectionAfterOperationHook, CollectionBeforeOperationHook, PayloadRequest } from 'payload'

/**
 * `req` for a read or write the plugin makes on its own behalf from a hook: the
 * transaction of the operation that triggered it, and nothing else of the caller.
 *
 * Leaving `req` out opens a second connection, which on a transactional database
 * cannot see the uncommitted rows and waits on their locks. Passing `req` as-is
 * would hand the write the caller's identity: the hooks that restrict what a
 * support-client may change would then discard server-owned fields.
 *
 * The context starts empty, so a flag set here never leaks back to the caller;
 * only the automation loop guard is inherited.
 */
export function serverReq(req: PayloadRequest, context: Record<string, unknown> = {}): PayloadRequest {
  const nested = isolateObjectProperty(req, ['user', 'context', 'query', 'payloadDataLoader'])
  nested.user = null
  nested.context = { ...(req.context?.skipAutomation ? { skipAutomation: true } : {}), ...context }
  nested.query = {}
  delete (nested as Partial<PayloadRequest>).payloadDataLoader
  return nested
}

/**
 * The id of the open transaction, if any. Without transactions, Payload's
 * dataloader leaves `{}` (a serialised Promise) on `req.transactionID`.
 */
async function openTransaction(req: PayloadRequest): Promise<number | string | undefined> {
  const id: unknown = await req.transactionID
  return typeof id === 'string' || typeof id === 'number' ? id : undefined
}

/** The transaction each write operation started in, for the hooks that run in it. */
const startedIn = new WeakMap<PayloadRequest, string>()
/** Ids of the transactions that were rolled back, most recent last. */
const rolledBack = new Set<string>()
const STARTED = Symbol('support.transaction')
const ROLLED_BACK = 'The database transaction was rolled back: the operation failed. See the server logs.'

/**
 * `beforeOperation` and `afterOperation` of every collection whose hooks write or
 * send something. A failed nested operation rolls the whole transaction back
 * while the caller carries on: a bulk update would announce the other documents
 * as saved, so the operation as a whole has to fail.
 */
export const rollbackHooks: {
  beforeOperation: CollectionBeforeOperationHook[]
  afterOperation: CollectionAfterOperationHook[]
} = {
  beforeOperation: [async ({ args, operation, req }) => {
    if (operation !== 'create' && operation !== 'update' && operation !== 'delete') return
    const id = await openTransaction(req)
    if (!id) {
      startedIn.delete(req)
      return
    }
    pendingTasks(req.payload.db)
    startedIn.set(req, String(id))
    // On `args`: a nested operation reusing `req` cannot overwrite it there.
    ;(args as { [STARTED]?: string })[STARTED] = String(id)
  }],
  afterOperation: [({ args, result }) => {
    const id = (args as { [STARTED]?: string })[STARTED]
    if (id && rolledBack.has(id)) throw new APIError(ROLLED_BACK, 500)
    return result
  }],
}

const lostTransaction = (req: PayloadRequest): boolean => rolledBack.has(startedIn.get(req) ?? '')

/**
 * Throws when the transaction the operation started in was rolled back. The
 * best-effort hooks catch the error that did it: carrying on would write and send
 * outside the transaction.
 */
export async function assertTransactionAlive(req: PayloadRequest): Promise<void> {
  if (lostTransaction(req)) throw new APIError(ROLLED_BACK, 500)
}

/** Runs no further hook, and keeps no result, once the transaction is lost. */
export function stopOnRollback<T extends (args: any) => any>(hooks: T[]): T[] {
  return hooks.map((hook) => (async (args: Parameters<T>[0]) => {
    await assertTransactionAlive(args.req)
    const result = await hook(args)
    await assertTransactionAlive(args.req)
    return result
  }) as T)
}

/**
 * For work that leaves the database (emails) or goes through a host adapter,
 * which gets `payload` but not `req`. Inside a transaction it waits for the
 * commit: nothing goes out for a rolled back write, and a second connection
 * cannot hang on the locked rows. Without one it is awaited as before.
 */
export async function onceCommitted(req: PayloadRequest, task: () => Promise<unknown>): Promise<void> {
  if (lostTransaction(req)) return
  if (await openTransaction(req)) afterTransaction(req, task)
  else await task()
}

type Settle = (committed: boolean) => void

const pendingByAdapter = new WeakMap<object, Map<string, Settle[]>>()

/** Wraps the adapter once, so the outcome of each transaction is known. */
function pendingTasks(db: PayloadRequest['payload']['db']): Map<string, Settle[]> {
  const known = pendingByAdapter.get(db)
  if (known) return known
  const pending = new Map<string, Settle[]>()
  pendingByAdapter.set(db, pending)
  for (const [method, committed] of [['commitTransaction', true], ['rollbackTransaction', false]] as const) {
    const original = db[method] as (id: unknown) => Promise<void>
    db[method] = async (incoming: unknown) => {
      const id = String(await incoming)
      // Before the call: hooks running alongside must see it at once.
      if (!committed) {
        rolledBack.add(id)
        if (rolledBack.size > 1000) rolledBack.delete(rolledBack.values().next().value as string)
      }
      await original.call(db, incoming)
      const tasks = pending.get(id)
      pending.delete(id)
      tasks?.forEach((settle) => settle(committed))
    }
  }
  return pending
}

/**
 * Runs detached work once the transaction of `req` is committed, and drops it on
 * rollback. Immediately when there is none. Work that starts earlier opens a
 * second transaction, which cannot see the uncommitted rows and, on SQLite, can
 * make the first commit fail without an error.
 */
export function afterTransaction(req: PayloadRequest, task: () => unknown): void {
  const run = () => {
    Promise.resolve()
      .then(task)
      .catch((err) => console.error('[support] Background task failed:', err))
  }
  if (lostTransaction(req)) return
  const id: unknown = req.transactionID
  if (typeof id !== 'string' && typeof id !== 'number') {
    setImmediate(run)
    return
  }
  const pending = pendingTasks(req.payload.db)
  const key = String(id)
  pending.set(key, [...(pending.get(key) ?? []), (committed) => { if (committed) setImmediate(run) }])
}

/**
 * Locks the ticket row before inserting a child record whose hooks then update
 * the ticket. On Postgres the insert takes a shared lock on that row (foreign
 * key) and the update needs a stronger one: two simultaneous inserts on the same
 * ticket deadlock. Taking the row first makes them queue instead.
 */
export async function lockTicketRow(req: PayloadRequest, ticketSlug: string, ticket: unknown): Promise<void> {
  const id = ticket && typeof ticket === 'object' ? (ticket as { id?: unknown }).id : ticket
  if (!(await openTransaction(req))) return
  // Validation runs later: a non-numeric id here would be a query error.
  if (req.payload.db.defaultIDType === 'number' && !/^\d+$/.test(String(id))) return
  await req.payload.db.updateOne({
    collection: ticketSlug as never,
    id: id as number | string,
    data: { updatedAt: new Date().toISOString() },
    returning: false,
    req,
  })
}
