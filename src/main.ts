import * as utils from '@iobroker/adapter-core';

import { sanitizeHome } from './lib/diagnostics';
import {
    BACKOFF_MIN_MS,
    CommandQueue,
    discoverHub,
    httpStatus,
    isAlive,
    isAuthError,
    loadClient,
    nextBackoff,
    parseHost,
    withDeadline,
    type Client,
    type Timers,
} from './lib/hub';
import {
    INFO_STATES,
    applyChange,
    displayName,
    infoValues,
    isRecord,
    objectId,
    parseEvent,
    parseHome,
    stateDefs,
    stateValues,
    toCommand,
    type DeviceChange,
    type HubDevice,
    type HubHome,
    type Scalar,
} from './lib/mapping';

const DEADLINE_MS = 10_000;
const ALIVE_WINDOW_MS = 75_000;
const ALIVE_CHECK_MS = 15_000;
const RELOAD_DEBOUNCE_MS = 2_000;
const DISCOVERY_MS = 10_000;
/** The library pings every 30 s and the hub answers; a longer silence means a missed pong, i.e. a possible silent reconnect that lost events. */
const EVENT_GAP_MS = 35_000;
/** The library retries the token request for 60 s; give it a little more. */
const PAIR_DEADLINE_MS = 70_000;

type Lang = 'en' | 'de';
const TEXTS = {
    found: {
        en: 'Hub found at {0}. Now press "Pair with hub".',
        de: 'Hub gefunden unter {0}. Jetzt „Mit Hub koppeln“ drücken.',
    },
    notFound: {
        en: 'No hub found. Enter its IP address by hand (your router lists it).',
        de: 'Kein Hub gefunden. IP-Adresse von Hand eintragen (der Router zeigt sie an).',
    },
    badHost: {
        en: 'Enter a valid IP address or host name first.',
        de: 'Zuerst eine gültige IP-Adresse oder einen Hostnamen eintragen.',
    },
    paired: { en: 'Paired. Save the settings to connect.', de: 'Gekoppelt. Einstellungen speichern, um zu verbinden.' },
    pairFailed: {
        en: 'Pairing failed: {0}. Press the action button on the underside of the hub within 60 seconds after pressing "Pair with hub".',
        de: 'Kopplung fehlgeschlagen: {0}. Nach „Mit Hub koppeln“ innerhalb von 60 Sekunden die Taste an der Unterseite des Hubs drücken.',
    },
    notConnected: { en: 'Not connected to the hub.', de: 'Keine Verbindung zum Hub.' },
    diagWritten: {
        en: 'Written: Files → {0} → diagnostics.json. Download it there and attach it to a GitHub issue. Look through it before posting.',
        de: 'Geschrieben: Dateien → {0} → diagnostics.json. Dort herunterladen und an ein GitHub-Issue anhängen. Vor dem Posten bitte durchsehen.',
    },
} satisfies Record<string, Record<Lang, string>>;

function errText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

class Dirigera extends utils.Adapter {
    private client: Client | undefined;
    private queue: CommandQueue | undefined;
    /** Object ID → current device. */
    private readonly devices = new Map<string, HubDevice>();
    /** Raw hub ID → object ID. */
    private readonly objectIds = new Map<string, string>();
    /** Object ID → state keys whose objects exist. */
    private readonly created = new Map<string, Set<string>>();
    /** Scene object ID → raw scene ID. */
    private readonly scenes = new Map<string, string>();
    private hubHost = '';
    private token = '';
    private lastMessageAt = 0;
    private restOk = false;
    private hubUp = false;
    private backoffMs: number | undefined;
    private retryTimer: ioBroker.Timeout | undefined;
    private reloadTimer: ioBroker.Timeout | undefined;
    private aliveTimer: ioBroker.Interval | undefined;
    private stopping = false;
    /** Aborts a running mDNS discovery on unload. */
    private discovery: AbortController | undefined;
    private lang: Lang = 'en';
    /** Set when the hub rejected the token; nothing reconnects until the next start. */
    private halted = false;
    private readonly timers: Timers = {
        set: (callback, ms) => this.setTimeout(callback, ms),
        clear: handle => this.clearTimeout(handle as ioBroker.Timeout | undefined),
    };

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'dirigera' });
        this.on('ready', this.onReady.bind(this));
        this.on('unload', this.onUnload.bind(this));
        this.on('message', this.onMessage.bind(this));
    }

    private async onReady(): Promise<void> {
        await this.setStateAsync('info.connection', false, true);
        try {
            const systemConfig = await this.getForeignObjectAsync('system.config');
            this.lang = systemConfig?.common?.language === 'de' ? 'de' : 'en';
        } catch (error) {
            this.log.warn(`Cannot read the system language: ${errText(error)}. Admin messages are in English.`);
        }
        const host = parseHost(this.config.host);
        const token = typeof this.config.token === 'string' ? this.config.token.trim() : '';
        if (!host || !token) {
            this.log.info(
                'Not paired yet: open the instance settings, find or enter the hub IP and press "Pair with hub".',
            );
            return;
        }
        this.hubHost = host;
        this.token = token;
        this.on('stateChange', this.onStateChange.bind(this));
        await this.subscribeStatesAsync('devices.*');
        await this.subscribeStatesAsync('scenes.*');
        this.aliveTimer = this.setInterval(() => void this.checkAlive(), ALIVE_CHECK_MS);
        await this.connect();
    }

    private async connect(): Promise<void> {
        if (this.stopping || this.halted) {
            return;
        }
        try {
            this.client ??= await loadClient(this.hubHost, this.token);
            const client = this.client;
            await this.sync(parseHome(await withDeadline(client.home(), DEADLINE_MS, 'Reading the hub', this.timers)));
            this.restOk = true;
            this.lastMessageAt = Date.now();
            this.queue ??= new CommandQueue(
                (id, attributes) =>
                    withDeadline(client.setAttributes(id, attributes), DEADLINE_MS, 'Sending a command', this.timers),
                (error, id) => void this.commandFailed(error, `Command for device ${id}`),
            );
            if (this.stopping) {
                return; // unload began while the hub answered: attach no listener
            }
            client.listen(event => this.onHubEvent(event));
            this.backoffMs = undefined;
            await this.setConnected(true);
        } catch (error) {
            await this.handleFailure(error);
        }
    }

    private text(key: keyof typeof TEXTS, ...args: string[]): string {
        return args.reduce((out, arg, index) => out.replace(`{${index}}`, () => arg), TEXTS[key][this.lang]);
    }

    private onMessage(obj: ioBroker.Message): void {
        if (!obj?.callback || typeof obj.command !== 'string') {
            return;
        }
        const reply = (answer: Record<string, unknown>): void => {
            if (!this.stopping) {
                this.sendTo(obj.from, obj.command, answer, obj.callback);
            }
        };
        this.answer(obj.command, isRecord(obj.message) ? obj.message : {})
            .then(reply)
            .catch(error => reply({ error: errText(error) }));
    }

    // The pairing token only goes back to the admin page in the answer; it is never logged.
    private async answer(command: string, message: Record<string, unknown>): Promise<Record<string, unknown>> {
        switch (command) {
            case 'discover': {
                this.discovery?.abort();
                const controller = new AbortController();
                this.discovery = controller;
                try {
                    const host = await discoverHub(DISCOVERY_MS, this.timers, controller.signal);
                    return { native: { host }, result: this.text('found', host) };
                } catch {
                    return { error: this.text('notFound') };
                } finally {
                    if (this.discovery === controller) {
                        this.discovery = undefined;
                    }
                }
            }
            case 'pair': {
                const host = parseHost(message.host);
                if (!host) {
                    return { error: this.text('badHost') };
                }
                try {
                    const client = await loadClient(host);
                    const token = await withDeadline(client.authenticate(), PAIR_DEADLINE_MS, 'Pairing', this.timers);
                    return { native: { token }, result: this.text('paired') };
                } catch (error) {
                    return { error: this.text('pairFailed', errText(error)) };
                }
            }
            case 'diagnostics': {
                if (!this.client || !this.hubUp) {
                    return { error: this.text('notConnected') };
                }
                const raw = await withDeadline(this.client.home(), DEADLINE_MS, 'Reading the hub', this.timers);
                await this.setForeignObjectNotExistsAsync(this.namespace, {
                    type: 'meta',
                    common: { name: 'DIRIGERA files', type: 'meta.user' },
                    native: {},
                });
                await this.writeFileAsync(
                    this.namespace,
                    'diagnostics.json',
                    JSON.stringify(sanitizeHome(raw), null, 2),
                );
                return { result: this.text('diagWritten', this.namespace) };
            }
            default:
                return { error: `Unknown command ${command}` };
        }
    }

    // Never rejects: it is the catch path of connect, reload and the alive check.
    private async handleFailure(error: unknown): Promise<void> {
        this.restOk = false;
        try {
            this.client?.stop();
        } catch {
            // socket already closed
        }
        await this.setConnected(false);
        if (this.stopping || this.halted || this.retryTimer) {
            return;
        }
        if (isAuthError(error)) {
            this.halted = true;
            this.log.error(
                'The hub rejected the access token. Pair the hub again in the instance settings; the adapter does nothing until then.',
            );
            return;
        }
        this.backoffMs = nextBackoff(this.backoffMs);
        const text = `Hub ${this.hubHost} not reachable: ${errText(error)}. Retrying in ${this.backoffMs / 1000} s.`;
        if (this.backoffMs === BACKOFF_MIN_MS) {
            this.log.error(text);
        } else {
            this.log.debug(text);
        }
        this.retryTimer = this.setTimeout(() => {
            this.retryTimer = undefined;
            void this.connect();
        }, this.backoffMs);
    }

    // An HTTP answer other than 401/403 means the hub is reachable: warn only. Anything else is connection loss.
    private async commandFailed(error: unknown, what: string): Promise<void> {
        const status = httpStatus(error);
        if (status !== undefined && !isAuthError(error)) {
            this.log.warn(`${what} failed: ${errText(error)}. The state stays unconfirmed.`);
            return;
        }
        this.log.warn(`${what} failed: ${errText(error)}.`);
        await this.handleFailure(error);
    }

    private async setConnected(value: boolean): Promise<void> {
        if (value && this.stopping) {
            return; // a connect that finished during unload must not leave info.connection true
        }
        if (value && !this.hubUp) {
            this.log.info(`Connected to the DIRIGERA hub at ${this.hubHost}.`);
        }
        this.hubUp = value;
        try {
            await this.setStateChangedAsync('info.connection', value, true);
        } catch (error) {
            this.log.debug(`Cannot write info.connection: ${errText(error)}`);
        }
    }

    private async checkAlive(): Promise<void> {
        if (this.hubUp && !isAlive(this.lastMessageAt, this.restOk, Date.now(), ALIVE_WINDOW_MS)) {
            this.log.warn(`No message from the hub for ${ALIVE_WINDOW_MS / 1000} s. Reconnecting.`);
            await this.handleFailure(new Error('hub silent'));
        }
    }

    private async sync(home: HubHome): Promise<void> {
        if (home.skipped > 0) {
            this.log.debug(`Skipped ${home.skipped} malformed entries in the hub answer.`);
        }
        await this.setObjectNotExistsAsync('devices', { type: 'folder', common: { name: 'Devices' }, native: {} });
        await this.setObjectNotExistsAsync('scenes', { type: 'folder', common: { name: 'Scenes' }, native: {} });
        const present = new Set<string>();
        for (const device of home.devices) {
            const oid = objectId(device.id);
            present.add(oid);
            this.objectIds.set(device.id, oid);
            this.devices.set(oid, device);
            await this.ensureDevice(oid, device);
            await this.writeDevice(oid, device, stateValues(device.deviceType, device.attributes));
        }
        await this.markMissing(present);
        for (const scene of home.scenes) {
            const oid = objectId(scene.id);
            const name = scene.name || oid;
            this.scenes.set(oid, scene.id);
            await this.setObjectNotExistsAsync(`scenes.${oid}`, {
                type: 'channel',
                common: { name },
                native: { id: scene.id },
            });
            await this.updateName(`scenes.${oid}`, name);
            await this.ensureState(`scenes.${oid}.trigger`, {
                name: 'Trigger scene',
                type: 'boolean',
                role: 'button',
                read: false,
                write: true,
            });
        }
    }

    // Devices this instance knows (in memory or as objects) but the hub no longer lists: unreachable, never deleted.
    private async markMissing(present: Set<string>): Promise<void> {
        const prefix = `${this.namespace}.devices.`;
        const known = new Set(this.devices.keys());
        const view = await this.getObjectViewAsync('system', 'device', { startkey: prefix, endkey: `${prefix}香` });
        for (const row of view.rows) {
            const oid = row.id.slice(prefix.length);
            if (oid && !oid.includes('.')) {
                known.add(oid);
            }
        }
        for (const oid of known) {
            if (present.has(oid)) {
                continue;
            }
            const state = await this.getStateAsync(`devices.${oid}.isReachable`);
            if (!state || state.val === false) {
                continue;
            }
            const device = this.devices.get(oid);
            this.log.info(
                `Device "${device ? displayName(device) : oid}" is no longer on the hub. Its objects are kept; delete devices.${oid} by hand if it is gone for good.`,
            );
            if (device) {
                this.devices.set(oid, { ...device, isReachable: false });
            }
            await this.setStateChangedAsync(`devices.${oid}.isReachable`, false, true);
        }
    }

    private async ensureDevice(oid: string, device: HubDevice): Promise<void> {
        const base = `devices.${oid}`;
        const name = displayName(device);
        await this.setObjectNotExistsAsync(base, {
            type: 'device',
            common: { name, statusStates: { onlineId: `${this.namespace}.${base}.isReachable` } },
            native: { id: device.id, deviceType: device.deviceType },
        });
        await this.updateName(base, name);
        await this.setObjectNotExistsAsync(`${base}.info`, {
            type: 'channel',
            common: { name: 'Information' },
            native: {},
        });
        for (const def of INFO_STATES) {
            await this.ensureState(`${base}.info.${def.key}`, def.common);
        }
        const keys = this.created.get(oid) ?? new Set<string>();
        for (const def of stateDefs(device)) {
            await this.ensureState(`${base}.${def.key}`, def.common);
            keys.add(def.key);
        }
        this.created.set(oid, keys);
    }

    // Creates a state object, or corrects type, role, write, unit, range and states; never the name.
    private async ensureState(id: string, common: ioBroker.StateCommon): Promise<void> {
        const existing = await this.getObjectAsync(id);
        if (!existing) {
            await this.setObjectNotExistsAsync(id, { type: 'state', common, native: {} });
            return;
        }
        const old = existing.common as ioBroker.StateCommon;
        const fields = ['type', 'role', 'write', 'unit', 'min', 'max', 'states'] as const;
        const changed: Partial<ioBroker.StateCommon> = {};
        for (const field of fields) {
            if (JSON.stringify(old[field]) !== JSON.stringify(common[field]) && common[field] !== undefined) {
                Object.assign(changed, { [field]: common[field] });
            }
        }
        if (Object.keys(changed).length > 0) {
            await this.extendObjectAsync(id, { common: changed });
        }
    }

    private async updateName(id: string, name: string): Promise<void> {
        const existing = await this.getObjectAsync(id);
        if (existing && existing.common.name !== name) {
            await this.extendObjectAsync(id, { common: { name } });
        }
    }

    private async writeDevice(oid: string, device: HubDevice, values: Map<string, Scalar>): Promise<void> {
        const base = `devices.${oid}`;
        await this.setStateChangedAsync(`${base}.isReachable`, device.isReachable, true);
        for (const [key, value] of Object.entries(infoValues(device))) {
            await this.setStateChangedAsync(`${base}.info.${key}`, value, true);
        }
        for (const [key, value] of values) {
            await this.setStateChangedAsync(`${base}.${key}`, value, true);
        }
    }

    private onHubEvent(raw: unknown): void {
        if (this.stopping) {
            return;
        }
        const now = Date.now();
        if (this.lastMessageAt > 0 && now - this.lastMessageAt > EVENT_GAP_MS) {
            this.scheduleReload();
        }
        this.lastMessageAt = now;
        const event = parseEvent(raw);
        if (event.kind === 'reload') {
            this.scheduleReload();
        } else if (event.kind === 'device') {
            this.applyDeviceChange(event.change).catch(error =>
                this.log.warn(`Could not apply a hub event: ${errText(error)}`),
            );
        } else if (event.kind === 'press') {
            const oid = this.objectIds.get(event.id);
            if (oid && this.created.get(oid)?.has('lastPress')) {
                this.setStateAsync(`devices.${oid}.lastPress`, event.pattern, true).catch(error =>
                    this.log.warn(`Could not write a button press: ${errText(error)}`),
                );
            } else {
                this.log.debug(`Button press from a device without lastPress: ${event.id}`);
            }
        }
    }

    private async applyDeviceChange(change: DeviceChange): Promise<void> {
        const oid = this.objectIds.get(change.id);
        const device = oid ? this.devices.get(oid) : undefined;
        if (!oid || !device) {
            this.scheduleReload();
            return;
        }
        const next = applyChange(device, change);
        this.devices.set(oid, next);
        const known = this.created.get(oid);
        if (next.customName !== device.customName || stateDefs(next).some(def => !known?.has(def.key))) {
            await this.ensureDevice(oid, next);
        }
        await this.writeDevice(oid, next, stateValues(next.deviceType, change.attributes));
    }

    private scheduleReload(): void {
        if (this.reloadTimer || this.stopping) {
            return;
        }
        this.reloadTimer = this.setTimeout(() => {
            this.reloadTimer = undefined;
            void this.reload();
        }, RELOAD_DEBOUNCE_MS);
    }

    private async reload(): Promise<void> {
        const client = this.client;
        if (!client || this.stopping || this.halted) {
            return;
        }
        try {
            await this.sync(parseHome(await withDeadline(client.home(), DEADLINE_MS, 'Reading the hub', this.timers)));
            this.restOk = true;
        } catch (error) {
            await this.handleFailure(error);
        }
    }

    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (!state || state.ack || this.stopping) {
            return;
        }
        this.handleCommand(id, state.val).catch(error => this.log.warn(`${id}: command failed: ${errText(error)}`));
    }

    private async handleCommand(fullId: string, value: ioBroker.StateValue): Promise<void> {
        const parts = fullId.slice(this.namespace.length + 1).split('.');
        if (parts.length !== 3) {
            return;
        }
        const [area, oid, key] = parts;
        if (area === 'scenes' && key === 'trigger') {
            const raw = this.scenes.get(oid);
            if (value !== true) {
                return;
            }
            if (!raw || !this.client || !this.hubUp) {
                this.log.warn(`${fullId}: scene unknown or hub not connected.`);
                return;
            }
            try {
                await withDeadline(this.client.triggerScene(raw), DEADLINE_MS, 'Triggering a scene', this.timers);
            } catch (error) {
                await this.commandFailed(error, `Scene ${oid}`);
            }
            return;
        }
        if (area !== 'devices') {
            return;
        }
        const device = this.devices.get(oid);
        if (!device || !this.queue || !this.hubUp) {
            this.log.warn(`${fullId}: device unknown or hub not connected.`);
            return;
        }
        const command = toCommand(device, key, value);
        if (command.warning) {
            this.log.warn(`${fullId}: ${command.warning}`);
        }
        if (!command.ok) {
            return;
        }
        if (command.unchanged && !this.queue.has(device.id, key)) {
            const current = stateValues(device.deviceType, { [key]: device.attributes[key] }).get(key);
            if (current !== undefined) {
                await this.setStateAsync(fullId, current, true);
            }
            return;
        }
        this.queue.push(device.id, key, command.attributes);
    }

    private onUnload(callback: () => void): void {
        try {
            this.stopping = true;
            this.client?.stop();
            this.queue?.stop();
            this.discovery?.abort();
            if (this.retryTimer) {
                this.clearTimeout(this.retryTimer);
            }
            if (this.reloadTimer) {
                this.clearTimeout(this.reloadTimer);
            }
            if (this.aliveTimer) {
                this.clearInterval(this.aliveTimer);
            }
            this.setState('info.connection', false, true).catch(() => undefined);
        } catch {
            // nothing left to clean up
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Dirigera(options);
} else {
    // otherwise start the instance directly
    (() => new Dirigera())();
}
