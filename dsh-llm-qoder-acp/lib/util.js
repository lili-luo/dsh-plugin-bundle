/**
 * Small async primitives shared by the adapter: deferred values, an
 * unbounded event queue with abortable waits, and a keyed mutex.
 * @module dsh-llm-codebuddy-acp/util
 */
import { createHash } from 'node:crypto';
/**
 * Create a deferred value.
 * @returns the deferred handle.
 */
export function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    // A rejection nobody awaits is expected when a parked call is abandoned.
    promise.catch(() => undefined);
    const handle = {
        promise,
        settled: false,
        resolve: (value) => { if (!handle.settled) {
            handle.settled = true;
            resolve(value);
        } },
        reject: (error) => { if (!handle.settled) {
            handle.settled = true;
            reject(error);
        } },
    };
    return handle;
}
/** Unbounded FIFO with one consumer that can wait with a deadline or abort signal. */
export class AsyncQueue {
    items = [];
    waiter;
    /**
     * Append one item.
     * @param item - the queued value.
     */
    push(item) {
        this.items.push(item);
        const waiter = this.waiter;
        this.waiter = undefined;
        waiter?.();
    }
    /** Number of queued items. */
    get size() {
        return this.items.length;
    }
    /**
     * Inspect the head without removing it.
     * @returns the head item.
     */
    peek() {
        return this.items[0];
    }
    /**
     * Remove the head item.
     * @returns the head item.
     */
    shift() {
        return this.items.shift();
    }
    /**
     * Wait until an item is available.
     * @param signal - aborts the wait.
     * @param timeoutMs - resolve false after this delay.
     * @returns whether an item is available.
     */
    async wait(signal, timeoutMs) {
        if (this.items.length > 0)
            return true;
        if (signal?.aborted === true)
            return false;
        return new Promise((resolve) => {
            let timer;
            const finish = (value) => {
                if (timer !== undefined)
                    clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                if (this.waiter === wake)
                    this.waiter = undefined;
                resolve(value);
            };
            const wake = () => finish(true);
            const onAbort = () => finish(false);
            this.waiter = wake;
            signal?.addEventListener('abort', onAbort, { once: true });
            if (timeoutMs !== undefined)
                timer = setTimeout(() => finish(this.items.length > 0), timeoutMs);
        });
    }
}
/** Serializes async sections per key through an explicit FIFO wait chain. */
export class KeyedMutex {
    tails = new Map();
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
    async acquire(key, timeoutMs, signal) {
        if (signal?.aborted === true)
            throw new Error('CodeBuddy conversation lock wait was aborted');
        let resolveReady;
        const waiter = {
            ready: new Promise((resolve) => { resolveReady = resolve; }),
            resolveReady: () => {
                waiter.granted = true;
                resolveReady();
            },
            previous: undefined,
            next: undefined,
            granted: false,
            abandoned: false,
            consumed: false,
        };
        let previous = this.tails.get(key);
        while (previous !== undefined && previous.abandoned)
            previous = previous.previous;
        waiter.previous = previous;
        this.tails.set(key, waiter);
        if (previous === undefined)
            waiter.resolveReady();
        else
            previous.next = waiter;
        const outcome = await waitForGrant(waiter, timeoutMs, signal);
        if (outcome !== 'acquired') {
            waiter.abandoned = true;
            if (waiter.granted)
                this.advance(key, waiter);
            throw new Error(outcome === 'aborted'
                ? 'CodeBuddy conversation lock wait was aborted'
                : `CodeBuddy conversation lock wait exceeded ${timeoutMs}ms`);
        }
        return () => this.advance(key, waiter);
    }
    advance(key, waiter) {
        if (waiter.consumed)
            return;
        waiter.consumed = true;
        let next = waiter.next;
        while (next !== undefined && next.abandoned) {
            next.consumed = true;
            if (this.tails.get(key) === next)
                this.tails.delete(key);
            next = next.next;
        }
        if (next === undefined) {
            if (this.tails.get(key) === waiter)
                this.tails.delete(key);
            return;
        }
        next.resolveReady();
    }
}
function waitForGrant(waiter, timeoutMs, signal) {
    if (waiter.granted)
        return Promise.resolve('acquired');
    return new Promise((resolve) => {
        let settled = false;
        let timer;
        const finish = (outcome) => {
            if (settled)
                return;
            settled = true;
            if (timer !== undefined)
                clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve(outcome);
        };
        const onAbort = () => finish('aborted');
        timer = setTimeout(() => finish('timeout'), timeoutMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        waiter.ready.then(() => finish('acquired'));
    });
}
/** FIFO counting semaphore with bounded, abortable admission. */
export class Semaphore {
    limit;
    active = 0;
    waiters = [];
    disposed = false;
    /** @param limit - maximum concurrent permits. */
    constructor(limit) {
        this.limit = limit;
    }
    /** Permits currently held. */
    get inUse() {
        return this.active;
    }
    /**
     * Acquire one permit.
     * @param timeoutMs - maximum wait for a free permit.
     * @param signal - aborts the wait.
     * @returns true when acquired; false on timeout, abort, or disposal.
     */
    async acquire(timeoutMs, signal) {
        if (this.disposed || signal?.aborted === true)
            return false;
        if (this.active < this.limit) {
            this.active++;
            return true;
        }
        return new Promise((resolve) => {
            let settled = false;
            let timer;
            const waiter = {
                settle: (value) => {
                    if (settled)
                        return;
                    settled = true;
                    if (timer !== undefined)
                        clearTimeout(timer);
                    signal?.removeEventListener('abort', onAbort);
                    const index = this.waiters.indexOf(waiter);
                    if (index >= 0)
                        this.waiters.splice(index, 1);
                    resolve(value);
                },
            };
            const onAbort = () => waiter.settle(false);
            this.waiters.push(waiter);
            timer = setTimeout(() => waiter.settle(false), timeoutMs);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }
    /** Release one permit, handing it directly to the oldest waiter. */
    release() {
        if (this.disposed) {
            this.active = Math.max(0, this.active - 1);
            return;
        }
        const waiter = this.waiters.shift();
        if (waiter !== undefined) {
            waiter.settle(true);
            return;
        }
        this.active = Math.max(0, this.active - 1);
    }
    /** Fail every pending waiter and refuse further acquisition. */
    dispose() {
        this.disposed = true;
        for (const waiter of this.waiters.splice(0))
            waiter.settle(false);
    }
}
/**
 * Serialize a JSON value with object keys sorted at every depth, so equal
 * structures always produce equal text.
 * @param value - JSON-serializable value.
 * @returns stable JSON text.
 */
export function stableJson(value) {
    return JSON.stringify(sortValue(value));
}
function sortValue(value) {
    if (Array.isArray(value))
        return value.map(sortValue);
    if (value === null || typeof value !== 'object')
        return value;
    const record = value;
    const sorted = {};
    for (const key of Object.keys(record).sort())
        sorted[key] = sortValue(record[key]);
    return sorted;
}
/**
 * Stable short digest of a JSON-serializable value.
 * @param value - hashed value.
 * @returns hex digest prefix.
 */
export function digest(value) {
    return createHash('sha256').update(stableJson(value)).digest('hex').slice(0, 24);
}
/**
 * Sleep for a duration.
 * @param ms - delay.
 * @returns a promise resolved after the delay.
 */
export function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
