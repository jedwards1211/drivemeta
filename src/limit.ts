export interface Limiter {
  /** runs `fn` once fewer than `concurrency` other calls are running */
  <T>(fn: () => Promise<T>): Promise<T>
  /** number of calls running or waiting to run */
  readonly pending: number
  /** resolves once {@link pending} is at most `max` */
  waitForPendingAtMost(max: number): Promise<void>
}

/** Limits how many async calls run at once. */
export function createLimiter(concurrency: number): Limiter {
  let active = 0
  let pending = 0
  const queue: (() => void)[] = []
  const pendingWaiters: { max: number; resolve: () => void }[] = []

  function notifyPendingWaiters() {
    for (let i = pendingWaiters.length - 1; i >= 0; i--) {
      if (pending <= pendingWaiters[i].max) {
        pendingWaiters[i].resolve()
        pendingWaiters.splice(i, 1)
      }
    }
  }

  async function limit<T>(fn: () => Promise<T>): Promise<T> {
    pending++
    if (active < concurrency) active++
    // the slot is handed to us directly by the call that finishes
    else await new Promise<void>((resolve) => queue.push(resolve))
    try {
      return await fn()
    } finally {
      pending--
      const next = queue.shift()
      if (next) next()
      else active--
      notifyPendingWaiters()
    }
  }

  function waitForPendingAtMost(max: number): Promise<void> {
    if (pending <= max) return Promise.resolve()
    return new Promise<void>((resolve) => pendingWaiters.push({ max, resolve }))
  }

  // (not Object.assign, which would copy the value of the getter, not the getter)
  return Object.defineProperty(
    Object.assign(limit, { waitForPendingAtMost }),
    'pending',
    { get: () => pending, enumerable: true }
  ) as Limiter
}
