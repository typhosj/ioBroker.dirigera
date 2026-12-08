/** Timer functions handed in by the adapter, so helpers use `adapter.setTimeout`. */
export interface Timers {
    /** Schedules `callback` after `ms` and returns a handle for `clear`. */
    set(callback: () => void, ms: number): unknown;
    /** Cancels a timer started by `set`. */
    clear(handle: unknown): void;
}

/**
 * Rejects when `promise` does not settle within `ms`. The library's HTTP client has no timeout;
 * a call past its deadline is abandoned, not aborted (known limit, see DESIGN.md).
 *
 * @param promise Work to wait for.
 * @param ms Deadline in milliseconds.
 * @param what Short description used in the timeout message.
 * @param timers Timer functions of the adapter.
 */
export async function withDeadline<T>(promise: Promise<T>, ms: number, what: string, timers: Timers): Promise<T> {
    // A rejection after the deadline must not become an unhandled rejection.
    promise.catch(() => undefined);
    let handle: unknown;
    const deadline = new Promise<never>((_, reject) => {
        handle = timers.set(() => reject(new Error(`${what} timed out after ${ms / 1000} s`)), ms);
    });
    try {
        return await Promise.race([promise, deadline]);
    } finally {
        timers.clear(handle);
    }
}

export const BACKOFF_MIN_MS = 30_000;
export const BACKOFF_MAX_MS = 300_000;

/**
 * Doubles the previous backoff, starting at 30 s and capped at 5 min. Invalid input restarts at 30 s.
 *
 * @param previousMs Previous backoff in milliseconds, undefined before the first failure.
 */
export function nextBackoff(previousMs: number | undefined): number {
    if (previousMs === undefined || !Number.isFinite(previousMs) || previousMs < BACKOFF_MIN_MS) {
        return BACKOFF_MIN_MS;
    }
    return Math.min(BACKOFF_MAX_MS, previousMs * 2);
}

const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HOSTNAME =
    /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const IPV6_BRACKETED = /^\[[0-9A-Fa-f:]+\]$/;

/**
 * IPv4, host name or bracketed IPv6 (as mDNS discovery returns it); anything else is undefined.
 *
 * @param raw Configured or discovered host value.
 */
export function parseHost(raw: unknown): string | undefined {
    if (typeof raw !== 'string') {
        return undefined;
    }
    const host = raw.trim();
    if (IPV4.test(host) || IPV6_BRACKETED.test(host)) {
        return host;
    }
    if (/^[\d.]+$/.test(host)) {
        return undefined; // looks like an IPv4 address but is not a valid one
    }
    return HOSTNAME.test(host) ? host : undefined;
}

/**
 * True for HTTP 401 and 403 errors thrown by got (`error.response.statusCode`).
 *
 * @param error Error caught from a REST call.
 */
export function isAuthError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null || !('response' in error)) {
        return false;
    }
    const response = error.response;
    if (typeof response !== 'object' || response === null || !('statusCode' in response)) {
        return false;
    }
    const status = response.statusCode;
    return status === 401 || status === 403;
}

/**
 * The hub counts as alive only with a successful REST call and a message within `windowMs`.
 *
 * @param lastMessageAt Time of the last hub message in milliseconds.
 * @param restOk Whether the last REST call succeeded.
 * @param now Current time in milliseconds.
 * @param windowMs Allowed silence in milliseconds.
 */
export function isAlive(lastMessageAt: number, restOk: boolean, now: number, windowMs: number): boolean {
    return restOk && now - lastMessageAt <= windowMs;
}

/**
 * Sends commands one at a time. A new value for the same device and attribute replaces a queued
 * one, so the queue holds at most one entry per writable state.
 */
export class CommandQueue {
    private readonly pending = new Map<string, { id: string; attributes: Record<string, unknown> }>();
    private running: Promise<void> | undefined;
    private stopped = false;

    /**
     * @param send Sends one command to the hub.
     * @param onError Called with the error and device ID when a send fails.
     */
    public constructor(
        private readonly send: (id: string, attributes: Record<string, unknown>) => Promise<void>,
        private readonly onError: (error: unknown, id: string) => void,
    ) {}

    /** Number of queued commands that have not started yet. */
    public get size(): number {
        return this.pending.size;
    }

    /**
     * Queues a command; a command queued earlier for the same device and key is replaced.
     *
     * @param id Device ID.
     * @param key Attribute key, used to find an older queued command.
     * @param attributes Attributes to send.
     */
    public push(id: string, key: string, attributes: Record<string, unknown>): void {
        if (this.stopped) {
            return;
        }
        const slot = `${id}\u0000${key}`;
        this.pending.delete(slot);
        this.pending.set(slot, { id, attributes });
        // run() clears `running` itself in the same tick it finds the queue empty, so a push can
        // never land between "queue empty" and "running cleared" and be left unsent.
        this.running ??= this.run();
    }

    /** Drops all queued commands and refuses new ones. */
    public stop(): void {
        this.stopped = true;
        this.pending.clear();
    }

    /** Resolves once the queue is empty. */
    public async idle(): Promise<void> {
        while (this.running) {
            await this.running;
        }
    }

    private async run(): Promise<void> {
        for (;;) {
            const next = this.pending.entries().next();
            if (this.stopped || next.done) {
                this.running = undefined;
                return;
            }
            const [slot, item] = next.value;
            this.pending.delete(slot);
            try {
                await this.send(item.id, item.attributes);
            } catch (error) {
                if (!this.stopped) {
                    try {
                        this.onError(error, item.id);
                    } catch {
                        // A throwing error callback must not wedge the queue: later commands still go out.
                    }
                }
            }
        }
    }
}
