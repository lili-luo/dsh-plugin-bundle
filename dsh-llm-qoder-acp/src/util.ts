/**
 * Small async primitives shared by the adapter: deferred values, an
 * unbounded event queue with abortable waits, and a keyed mutex.
 * @module dsh-llm-codebuddy-acp/util
 */

import { createHash } from 'node:crypto'

/** A promise with externally exposed settlement. */
export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: Error): void
  settled: boolean
}

/**
 * Create a deferred value.
 * @returns the deferred handle.
 */
export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  // A rejection nobody awaits is expected when a parked call is abandoned.
  promise.catch(() => undefined)
  const handle: Deferred<T> = {
    promise,
    settled: false,
    resolve: (value) => { if (!handle.settled) { handle.settled = true; resolve(value) } },
    reject: (error) => { if (!handle.settled) { handle.settled = true; reject(error) } },
  }
  return handle
}

/** Unbounded FIFO with one consumer that can wait with a deadline or abort signal. */
export class AsyncQueue<T> {
  private readonly items: T[] = []
  private waiter: (() => void) | undefined

  /**
   * Append one item.
   * @param item - the queued value.
   */
  push(item: T): void {
    this.items.push(item)
    const waiter = this.waiter
    this.waiter = undefined
    waiter?.()
  }

  /** Number of queued items. */
  get size(): number {
    return this.items.length
  }

  /**
   * Inspect the head without removing it.
   * @returns the head item.
   */
  peek(): T | undefined {
    return this.items[0]
  }

  /**
   * Remove the head item.
   * @returns the head item.
   */
  shift(): T | undefined {
    return this.items.shift()
  }

  /**
   * Wait until an item is available.
   * @param signal - aborts the wait.
   * @param timeoutMs - resolve false after this delay.
   * @returns whether an item is available.
   */
  async wait(signal?: AbortSignal, timeoutMs?: number): Promise<boolean> {
    if (this.items.length > 0) return true
    if (signal?.aborted === true) return false
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: boolean): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (this.waiter === wake) this.waiter = undefined
        resolve(value)
      }
      const wake = (): void => finish(true)
      const onAbort = (): void => finish(false)
      this.waiter = wake
      signal?.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs !== undefined) timer = setTimeout(() => finish(this.items.length > 0), timeoutMs)
    })
  }
}

/** Serializes async sections per key through an explicit FIFO wait chain. */
export class KeyedMutex {
  private readonly tails = new Map<string, LockWaiter>()

  /**
   * Acquire the lock for one key within a bounded, abortable wait.
   *
   * A waiter that times out or aborts only marks itself abandoned: its queue
   * node stays in the chain until the current holder's release reaches it.
   * The tail pointer is never removed because of a timeout, so a later request
   * still queues behind the real holder instead of entering its critical
   * section.
   * @param key - lock key.
   * @param timeoutMs - maximum wait for the previous holder.
   * @param signal - aborts the wait.
   * @returns the release function.
   */
  async acquire(key: string, timeoutMs: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted === true) throw new Error('CodeBuddy conversation lock wait was aborted')
    let resolveReady!: () => void
    const waiter: LockWaiter = {
      ready: new Promise<void>((resolve) => { resolveReady = resolve }),
      resolveReady: () => {
        waiter.granted = true
        resolveReady()
      },
      previous: undefined,
      next: undefined,
      granted: false,
      abandoned: false,
      consumed: false,
    }
    let previous = this.tails.get(key)
    while (previous !== undefined && previous.abandoned) previous = previous.previous
    waiter.previous = previous
    this.tails.set(key, waiter)
    if (previous === undefined) waiter.resolveReady()
    else previous.next = waiter

    const outcome = await waitForGrant(waiter, timeoutMs, signal)
    if (outcome !== 'acquired') {
      waiter.abandoned = true
      if (waiter.granted) this.advance(key, waiter)
      throw new Error(outcome === 'aborted'
        ? 'CodeBuddy conversation lock wait was aborted'
        : `CodeBuddy conversation lock wait exceeded ${timeoutMs}ms`)
    }
    return () => this.advance(key, waiter)
  }

  private advance(key: string, waiter: LockWaiter): void {
    if (waiter.consumed) return
    waiter.consumed = true
    let next = waiter.next
    while (next !== undefined && next.abandoned) {
      next.consumed = true
      if (this.tails.get(key) === next) this.tails.delete(key)
      next = next.next
    }
    if (next === undefined) {
      if (this.tails.get(key) === waiter) this.tails.delete(key)
      return
    }
    next.resolveReady()
  }
}

interface LockWaiter {
  ready: Promise<void>
  resolveReady(): void
  previous: LockWaiter | undefined
  next: LockWaiter | undefined
  granted: boolean
  abandoned: boolean
  consumed: boolean
}

function waitForGrant(
  waiter: LockWaiter,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<'acquired' | 'timeout' | 'aborted'> {
  if (waiter.granted) return Promise.resolve('acquired')
  return new Promise<'acquired' | 'timeout' | 'aborted'>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (outcome: 'acquired' | 'timeout' | 'aborted'): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    const onAbort = (): void => finish('aborted')
    timer = setTimeout(() => finish('timeout'), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    waiter.ready.then(() => finish('acquired'))
  })
}

/** FIFO counting semaphore with bounded, abortable admission. */
export class Semaphore {
  private active = 0
  private readonly waiters: { settle(value: boolean): void }[] = []
  private disposed = false

  /** @param limit - maximum concurrent permits. */
  constructor(private readonly limit: number) {}

  /** Permits currently held. */
  get inUse(): number {
    return this.active
  }

  /**
   * Acquire one permit.
   * @param timeoutMs - maximum wait for a free permit.
   * @param signal - aborts the wait.
   * @returns true when acquired; false on timeout, abort, or disposal.
   */
  async acquire(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (this.disposed || signal?.aborted === true) return false
    if (this.active < this.limit) {
      this.active++
      return true
    }
    return new Promise<boolean>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const waiter = {
        settle: (value: boolean): void => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          const index = this.waiters.indexOf(waiter)
          if (index >= 0) this.waiters.splice(index, 1)
          resolve(value)
        },
      }
      const onAbort = (): void => waiter.settle(false)
      this.waiters.push(waiter)
      timer = setTimeout(() => waiter.settle(false), timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** Release one permit, handing it directly to the oldest waiter. */
  release(): void {
    if (this.disposed) {
      this.active = Math.max(0, this.active - 1)
      return
    }
    const waiter = this.waiters.shift()
    if (waiter !== undefined) {
      waiter.settle(true)
      return
    }
    this.active = Math.max(0, this.active - 1)
  }

  /** Fail every pending waiter and refuse further acquisition. */
  dispose(): void {
    this.disposed = true
    for (const waiter of this.waiters.splice(0)) waiter.settle(false)
  }
}

/**
 * Serialize a JSON value with object keys sorted at every depth, so equal
 * structures always produce equal text.
 * @param value - JSON-serializable value.
 * @returns stable JSON text.
 */
export function stableJson(value: unknown): string {
  return JSON.stringify(sortValue(value))
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value === null || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) sorted[key] = sortValue(record[key])
  return sorted
}

/**
 * Stable short digest of a JSON-serializable value.
 * @param value - hashed value.
 * @returns hex digest prefix.
 */
export function digest(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex').slice(0, 24)
}

/**
 * Sleep for a duration.
 * @param ms - delay.
 * @returns a promise resolved after the delay.
 */
export function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
