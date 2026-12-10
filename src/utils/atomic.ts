import { commitTransaction, initTransaction, killTransaction, type PayloadRequest } from 'payload'

/**
 * Returns a check to run after each write made under the current transaction.
 * A nested operation that fails rolls the transaction back and removes it from
 * `req`; if a hook swallowed that error, everything written next would be
 * committed on its own. The check throws instead.
 */
export async function guardTransaction(req: PayloadRequest): Promise<() => void> {
  const current: unknown = await req.transactionID
  // Only a string or a number is a live transaction. Without transaction support
  // Payload leaves its pending promise there, which can read back as `{}`.
  const transactionID = typeof current === 'string' || typeof current === 'number' ? current : undefined
  return () => {
    if (transactionID && req.transactionID !== transactionID) {
      throw new Error('The transaction was rolled back by a nested operation')
    }
  }
}

/**
 * Runs `work` in one transaction, or in the caller's if there is one. Without
 * transaction support (SQLite without `transactionOptions`) it just runs `work`.
 */
export async function inTransaction<T>(req: PayloadRequest, work: (check: () => void) => Promise<T>): Promise<T> {
  const started = await initTransaction(req)
  try {
    const check = await guardTransaction(req)
    const result = await work(check)
    check()
    if (started) await commitTransaction(req)
    return result
  } catch (error) {
    if (started) await killTransaction(req)
    throw error
  }
}
