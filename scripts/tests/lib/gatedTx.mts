// A fixture transaction under the catalogue gate, as production takes it
// (lib/catalogLock.ts): every helper that links, mints, reports, saves or
// reconciles asserts the gate, so a fixture that calls one directly takes it
// first, like the route it stands in for.
import type { Prisma } from '@prisma/client'
import { takeCatalogGate } from '../../../lib/catalogLock.ts'

type Client = { $transaction: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, opts?: { timeout?: number; maxWait?: number }) => Promise<T> }
export function gatedTx<T>(client: Client, fn: (tx: Prisma.TransactionClient) => Promise<T>, opts?: { timeout?: number; maxWait?: number }): Promise<T> {
  return client.$transaction(async (tx) => { await takeCatalogGate(tx); return fn(tx) }, opts)
}
