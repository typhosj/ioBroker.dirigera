import {
    CommandQueue,
    errorText,
    httpStatus,
    isAuthError,
    nextBackoff,
    withDeadline,
    type Client,
    type Timers,
} from './hub';
import { isRecord, parseEvent, parseHome, type HubEvent, type HubHome } from './mapping';

export const DEADLINE_MS = 10_000;
/** Allowed silence on the event stream; the library pings every 30 s and the hub answers with `pong`. */
export const ALIVE_WINDOW_MS = 75_000;
export const ALIVE_CHECK_MS = 15_000;
export const RELOAD_DEBOUNCE_MS = 2_000;
/** The hub is re-read at least this often, in case it never sent an event. */
export const RESYNC_MS = 300_000;
/** Hub reads that check a reported removal in a row while the answers do not confirm it. */
export const REMOVAL_CHECKS = 3;
/** A longer pause between two messages means at least one missed pong: events may have been lost. */
export const EVENT_GAP_MS = 45_000;

/** Events the adapter applies; reloads and unknown messages are handled here. */
export type AppliedEvent = Exclude<
    HubEvent,
    {
        /** Kinds the session handles itself. */
        kind: 'reload' | 'other';
    }
>;

/** What the session needs from the adapter. */
export interface SessionHost {
    /** Adapter-owned timers. */
    readonly timers: Timers;
    /** Current time in milliseconds. */
    now(): number;
    /** Adapter log. */
    readonly log: Pick<ioBroker.Logger, 'debug' | 'info' | 'warn' | 'error'>;
    /**
     * Writes a validated hub snapshot to objects and states. `removed` holds the raw IDs of devices
     * the hub reported as removed before this snapshot was read. Resolves true when the hub must be
     * read again to decide about a device; the host limits how often.
     */
    sync(home: HubHome, removed: ReadonlySet<string>): Promise<boolean>;
    /** Applies one hub event; resolves false when the device is unknown and the hub must be re-read. */
    apply(event: AppliedEvent): Promise<boolean>;
    /** Mirrors the connection state into `info.connection`; must not reject. */
    connected(value: boolean): Promise<void>;
}

/**
 * Connection to one hub: snapshot reads, the event stream, commands, liveness and reconnects.
 *
 * Every snapshot write and every event goes through one serial chain in arrival order, and the
 * event stream is opened before the snapshot is read. An event that arrives while a snapshot is
 * read is therefore applied after it, never overwritten by it.
 *
 * Only a failed snapshot read is connection loss. A failed command or a silent event stream
 * triggers a re-read, and the re-read decides: 401/403 halts until the next start, no answer
 * reconnects with backoff.
 */
export class HubSession {
    private client: Client | undefined;
    private queue: CommandQueue | undefined;
    private work: Promise<void> = Promise.resolve();
    /** Bumped whenever the event stream is (re)opened or closed; messages of older streams are ignored. */
    private stream = 0;
    private lastMessageAt = 0;
    private lastReadAt = 0;
    /** Devices the hub reported as removed → checks left to confirm it; see `settleRemovals`. */
    private readonly removed = new Map<string, number>();
    private up = false;
    private upSince = 0;
    private backoffMs: number | undefined;
    /** An outage was logged as error; the next connect is logged as info. */
    private reported = true;
    private silenceWarned = false;
    private retryTimer: unknown;
    private reloadTimer: unknown;
    private aliveTimer: unknown;
    private stopped = false;
    private halted = false;

    /**
     * @param host Adapter callbacks.
     * @param hubHost Hub address, used in log lines.
     * @param createClient Creates the library client.
     */
    public constructor(
        private readonly host: SessionHost,
        private readonly hubHost: string,
        private readonly createClient: () => Promise<Client>,
    ) {}

    /** True after a successful snapshot read, until the next failed one. */
    public get isUp(): boolean {
        return this.up;
    }

    /** Connects and starts the liveness check. */
    public start(): Promise<void> {
        this.armAliveCheck();
        return this.connect();
    }

    /** Stops everything; nothing reconnects afterwards. */
    public stop(): void {
        this.stopped = true;
        this.stream++;
        try {
            this.client?.stop();
        } catch {
            // socket already closed
        }
        this.queue?.stop();
        for (const handle of [this.retryTimer, this.reloadTimer, this.aliveTimer]) {
            if (handle !== undefined) {
                this.host.timers.clear(handle);
            }
        }
        this.retryTimer = this.reloadTimer = this.aliveTimer = undefined;
    }

    /**
     * Queues a validated command; a queued one for the same device and key is replaced.
     *
     * @param id Raw device ID.
     * @param key Attribute key.
     * @param attributes Hub attributes to send.
     */
    public send(id: string, key: string, attributes: Record<string, unknown>): void {
        this.queue?.push(id, key, attributes);
    }

    /**
     * True while a command for this device and key is queued or being sent.
     *
     * @param id Raw device ID.
     * @param key Attribute key.
     */
    public pending(id: string, key: string): boolean {
        return this.queue?.has(id, key) ?? false;
    }

    /**
     * Triggers a scene; a failure is logged and handled like a failed command.
     *
     * @param id Raw scene ID.
     * @param what Name for log lines.
     */
    public async triggerScene(id: string, what: string): Promise<void> {
        const client = this.client;
        if (!client) {
            return;
        }
        try {
            await withDeadline(client.triggerScene(id), DEADLINE_MS, 'Triggering a scene', this.host.timers);
        } catch (error) {
            this.commandFailed(error, what);
        }
    }

    /** Raw hub answer, for the diagnostics file. */
    public async readHome(): Promise<unknown> {
        if (!this.client) {
            throw new Error('Not connected to the hub');
        }
        return withDeadline(this.client.home(), DEADLINE_MS, 'Reading the hub', this.host.timers);
    }

    private async connect(): Promise<void> {
        if (this.stopped || this.halted) {
            return;
        }
        try {
            this.client ??= await this.createClient();
            if (this.stopped) {
                return; // unload began while the client was created
            }
            const client = this.client;
            this.queue ??= new CommandQueue(
                (id, attributes) =>
                    withDeadline(
                        client.setAttributes(id, attributes),
                        DEADLINE_MS,
                        'Sending a command',
                        this.host.timers,
                    ),
                (error, id) => this.commandFailed(error, `Command for device ${id}`),
            );
            this.listen(client);
            await this.serial(() => this.read(client));
            await this.setUp(true);
        } catch (error) {
            await this.fail(error);
        }
    }

    /**
     * Opens the event stream; messages of an earlier stream are ignored from now on.
     *
     * @param client Library client.
     */
    private listen(client: Client): void {
        const stream = ++this.stream;
        this.lastMessageAt = this.host.now();
        client.listen(raw => this.onMessage(raw, stream));
    }

    private async read(client: Client): Promise<void> {
        this.lastReadAt = this.host.now();
        // Taken before the read: a report that arrives during it is checked against the next snapshot.
        const removed = new Set(this.removed.keys());
        const raw = await withDeadline(client.home(), DEADLINE_MS, 'Reading the hub', this.host.timers);
        if (this.stopped) {
            return;
        }
        const home = parseHome(raw);
        if (await this.host.sync(home, removed)) {
            this.scheduleReload();
        }
        this.settleRemovals(home, removed);
    }

    /**
     * Drops the reports a written snapshot settled; the others trigger a limited number of re-reads.
     * A device still listed after those stays: its report is dropped, or it could delete the device
     * much later. An inconclusive answer never drops a report.
     *
     * @param home Snapshot that was written.
     * @param checked Reports passed along with it.
     */
    private settleRemovals(home: HubHome, checked: ReadonlySet<string>): void {
        for (const id of checked) {
            const left = (this.removed.get(id) ?? 0) - 1;
            if (home.listed && (left <= 0 || !home.listed.has(id))) {
                this.removed.delete(id);
                continue;
            }
            this.removed.set(id, left);
            if (left > 0) {
                this.scheduleReload();
            }
        }
    }

    /**
     * Runs `job` after everything queued before it. The returned promise carries the job's result
     * or error; the chain itself never rejects.
     *
     * @param job Work that writes objects or states.
     */
    private serial<T>(job: () => Promise<T>): Promise<T> {
        const run = this.work.then(job);
        this.work = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    private onMessage(raw: unknown, stream: number): void {
        if (this.stopped || stream !== this.stream) {
            return;
        }
        const now = this.host.now();
        if (now - this.lastMessageAt > EVENT_GAP_MS) {
            this.scheduleReload();
        }
        this.lastMessageAt = now;
        if (isRecord(raw) && raw.type === 'remotePressEvent') {
            // Full payload, so a tester's debug log shows what a remote sends beyond id and clickPattern.
            this.host.log.debug(`Button event from the hub: ${String(JSON.stringify(raw.data)).slice(0, 500)}`);
        }
        const event = parseEvent(raw);
        if (event.kind === 'reload') {
            if (event.removed !== undefined) {
                this.removed.set(event.removed, REMOVAL_CHECKS);
            }
            this.scheduleReload();
        } else if (event.kind !== 'other') {
            this.serial(async () => this.stopped || this.host.apply(event)).then(
                known => {
                    if (!known) {
                        this.scheduleReload();
                    }
                },
                error => this.host.log.warn(`Could not apply a hub event: ${errorText(error)}`),
            );
        }
    }

    private scheduleReload(): void {
        if (this.reloadTimer !== undefined || this.stopped || this.halted) {
            return;
        }
        this.reloadTimer = this.host.timers.set(() => {
            this.reloadTimer = undefined;
            void this.reload();
        }, RELOAD_DEBOUNCE_MS);
    }

    // Never rejects. While down, the pending reconnect reads the hub anyway.
    private async reload(): Promise<void> {
        const client = this.client;
        if (!client || !this.up || this.stopped || this.halted) {
            return;
        }
        try {
            await this.serial(() => this.read(client));
        } catch (error) {
            await this.fail(error);
        }
    }

    // An HTTP answer other than 401/403 means the hub is reachable and refused this one command.
    private commandFailed(error: unknown, what: string): void {
        if (httpStatus(error) !== undefined && !isAuthError(error)) {
            this.host.log.warn(`${what} failed: ${errorText(error)}. The state stays unconfirmed.`);
            return;
        }
        this.host.log.warn(`${what} failed: ${errorText(error)}. Checking the connection.`);
        this.scheduleReload();
    }

    private armAliveCheck(): void {
        if (this.stopped || this.halted) {
            return;
        }
        this.aliveTimer = this.host.timers.set(() => {
            this.aliveTimer = undefined;
            this.checkAlive();
            this.armAliveCheck();
        }, ALIVE_CHECK_MS);
    }

    // A silent stream may have lost events: re-open it and re-read the hub. Only a failed read is connection loss.
    // On a live stream the hub is still re-read every RESYNC_MS: it may never have sent an event.
    private checkAlive(): void {
        const client = this.client;
        if (!client || !this.up) {
            return;
        }
        if (this.host.now() - this.lastMessageAt <= ALIVE_WINDOW_MS) {
            if (this.host.now() - this.lastReadAt >= RESYNC_MS) {
                void this.reload();
            }
            return;
        }
        const text = `No message from the hub for ${ALIVE_WINDOW_MS / 1000} s. Re-opening the event stream and re-reading the hub.`;
        if (this.silenceWarned) {
            this.host.log.debug(text);
        } else {
            this.silenceWarned = true;
            this.host.log.warn(text);
        }
        this.listen(client);
        void this.reload();
    }

    private async setUp(value: boolean): Promise<void> {
        if (value && this.stopped) {
            return; // a connect that finished during unload must not leave info.connection true
        }
        if (value && !this.up) {
            this.upSince = this.host.now();
            this.silenceWarned = false;
            const text = `Connected to the DIRIGERA hub at ${this.hubHost}.`;
            if (this.reported) {
                this.reported = false;
                this.host.log.info(text);
            } else {
                this.host.log.debug(text);
            }
        }
        this.up = value;
        await this.host.connected(value);
    }

    // Never rejects: it is the catch path of connect and reload.
    private async fail(error: unknown): Promise<void> {
        const heldLong = this.up && this.host.now() - this.upSince >= ALIVE_WINDOW_MS;
        this.stream++;
        try {
            this.client?.stop();
        } catch {
            // socket already closed
        }
        await this.setUp(false);
        if (this.stopped || this.halted || this.retryTimer !== undefined) {
            return;
        }
        if (isAuthError(error)) {
            this.halted = true;
            this.host.log.error(
                'The hub rejected the access token. Pair the hub again in the instance settings; the adapter does nothing until then.',
            );
            return;
        }
        // A connection that held for a while starts a new outage: short backoff, logged as error.
        // One that drops again soon after connecting continues the old outage: longer backoff, debug only.
        if (heldLong) {
            this.backoffMs = undefined;
        }
        const firstOfOutage = this.backoffMs === undefined;
        this.backoffMs = nextBackoff(this.backoffMs);
        const text = `Hub ${this.hubHost} not reachable: ${errorText(error)}. Retrying in ${this.backoffMs / 1000} s.`;
        if (firstOfOutage) {
            this.reported = true;
            this.host.log.error(text);
        } else {
            this.host.log.debug(text);
        }
        this.retryTimer = this.host.timers.set(() => {
            this.retryTimer = undefined;
            void this.connect();
        }, this.backoffMs);
    }
}
