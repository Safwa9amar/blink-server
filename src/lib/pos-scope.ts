// Store scope for POS tokens that reach the shared merchant endpoints
// (/merchant/orders*). `auth` runs the request inside `runInPosStore`, and
// ownedStores()/ownedStore() (routes/merchant/shared.ts) then only see that store.
import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage<string>();

export const runInPosStore = <T>(storeId: string, fn: () => T): T => scope.run(storeId, fn);
/** The store a POS token limits this request to, or undefined for ordinary (app) requests. */
export const posScopedStoreId = (): string | undefined => scope.getStore();
