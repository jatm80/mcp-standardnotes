import { AsyncLocalStorage } from "node:async_hooks";

/**
 * In-process async mutex (FIFO). Serialises the SN client's shared mutable
 * state: syncs, writes and session persistence.
 *
 * Re-entrant per async context: code already running inside `run` (e.g. a
 * write path that forces a full sync) passes straight through instead of
 * queueing behind itself and deadlocking. Callers outside the section still
 * wait their turn.
 */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();
  private readonly holder = new AsyncLocalStorage<Mutex>();

  run<R>(fn: () => Promise<R>): Promise<R> {
    if (this.holder.getStore() === this) return fn();
    const result = this.tail.then(() => this.holder.run(this, fn));
    // The next waiter starts once this one settles, whether it failed or not.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/**
 * Collapses concurrent calls into one: while a call is in flight, later
 * callers get the same promise. Used for session refresh, where a second
 * request with the same (rotating) refresh token would fail and lose the
 * session.
 */
export class SingleFlight<T> {
  private inFlight: Promise<T> | null = null;

  do(fn: () => Promise<T>): Promise<T> {
    if (!this.inFlight) {
      this.inFlight = fn().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }
}
