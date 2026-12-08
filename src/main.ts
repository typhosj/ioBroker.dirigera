import * as utils from '@iobroker/adapter-core';

import { sanitizeHome } from './lib/diagnostics';
import { discoverHub, errorText, loadClient, parseHost, withDeadline, type Timers } from './lib/hub';
import {
    INFO_STATES,
    applyChange,
    displayName,
    infoValues,
    isRecord,
    objectId,
    stateDefs,
    stateValues,
    toCommand,
    type HubDevice,
    type HubHome,
    type Scalar,
} from './lib/mapping';
import { HubSession, type AppliedEvent } from './lib/session';

const DISCOVERY_MS = 10_000;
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
    pairBusy: {
        en: 'Pairing is already running. Press the action button on the underside of the hub.',
        de: 'Die Kopplung läuft bereits. Die Taste an der Unterseite des Hubs drücken.',
    },
    pairFailed: {
        en: 'Pairing failed: {0}. Press the action button on the underside of the hub within 60 seconds after pressing "Pair with hub".',
        de: 'Kopplung fehlgeschlagen: {0}. Nach „Mit Hub koppeln“ innerhalb von 60 Sekunden die Taste an der Unterseite des Hubs drücken.',
    },
    notConnected: { en: 'Not connected to the hub.', de: 'Keine Verbindung zum Hub.' },
    diagWritten: {
        en: 'Written: Files → {0} → diagnostics.json. Download it there and attach it to a GitHub issue. Look through it before posting, and delete it there afterwards.',
        de: 'Geschrieben: Dateien → {0} → diagnostics.json. Dort herunterladen und an ein GitHub-Issue anhängen. Vor dem Posten bitte durchsehen und danach dort löschen.',
    },
} satisfies Record<string, Record<Lang, string>>;

class Dirigera extends utils.Adapter {
    private session: HubSession | undefined;
    /** Object ID → current device. */
    private readonly devices = new Map<string, HubDevice>();
    /** Raw hub ID → object ID. */
    private readonly objectIds = new Map<string, string>();
    /** Object ID → state keys whose objects exist. */
    private readonly created = new Map<string, Set<string>>();
    /** Scene object ID → raw scene ID. */
    private readonly scenes = new Map<string, string>();
    /** State IDs subscribed for commands. */
    private readonly subscribed = new Set<string>();
    /** Set while a pairing runs; a second one is refused. */
    private pairing = false;
    private stopping = false;
    /** Aborts a running mDNS discovery on unload. */
    private discovery: AbortController | undefined;
    private lang: Lang = 'en';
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
            this.log.warn(`Cannot read the system language: ${errorText(error)}. Admin messages are in English.`);
        }
        const host = parseHost(this.config.host);
        const token = typeof this.config.token === 'string' ? this.config.token.trim() : '';
        if (!token) {
            this.log.info(
                'Not paired yet: open the instance settings, find or enter the hub IP and press "Pair with hub".',
            );
            return;
        }
        if (!host) {
            this.log.error(
                'The hub address in the instance settings is not a valid IP address or host name. Correct it and save; the adapter does nothing until then.',
            );
            return;
        }
        // Subscriptions follow the writable states as ensureState creates them.
        this.on('stateChange', this.onStateChange.bind(this));
        this.session = new HubSession(
            {
                timers: this.timers,
                now: () => Date.now(),
                log: this.log,
                sync: home => this.sync(home),
                apply: event => this.apply(event),
                connected: value => this.setConnected(value),
            },
            host,
            () => loadClient(host, token),
        );
        await this.session.start();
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
            .catch(error => reply({ error: errorText(error) }));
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
                if (this.pairing) {
                    return { error: this.text('pairBusy') };
                }
                this.pairing = true;
                try {
                    const client = await loadClient(host);
                    const token = await withDeadline(client.authenticate(), PAIR_DEADLINE_MS, 'Pairing', this.timers);
                    return { native: { token }, result: this.text('paired') };
                } catch (error) {
                    return { error: this.text('pairFailed', errorText(error)) };
                } finally {
                    // Known limit: the library's token loop outlives the deadline (up to 60 s); a new pairing may overlap its end.
                    this.pairing = false;
                }
            }
            case 'diagnostics': {
                if (!this.session?.isUp) {
                    return { error: this.text('notConnected') };
                }
                const raw = await this.session.readHome();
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

    private async setConnected(value: boolean): Promise<void> {
        try {
            await this.setStateChangedAsync('info.connection', value, true);
        } catch (error) {
            this.log.debug(`Cannot write info.connection: ${errorText(error)}`);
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
        const gone = new Set(this.scenes.keys());
        this.scenes.clear();
        for (const scene of home.scenes) {
            const oid = objectId(scene.id);
            const name = scene.name || oid;
            gone.delete(oid);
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
        for (const oid of gone) {
            this.log.info(
                `Scene ${oid} is no longer on the hub. Its objects are kept; delete scenes.${oid} by hand if it is gone for good.`,
            );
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

    // Creates a state object, or corrects type, role, write, unit, range, step and states; never the name.
    // Writable states are subscribed here, so only states that take commands are.
    private async ensureState(id: string, common: ioBroker.StateCommon): Promise<void> {
        if (common.write && !this.subscribed.has(id)) {
            this.subscribed.add(id);
            await this.subscribeStatesAsync(id);
        }
        const existing = await this.getObjectAsync(id);
        if (!existing) {
            await this.setObjectNotExistsAsync(id, { type: 'state', common, native: {} });
            return;
        }
        const old = existing.common as ioBroker.StateCommon;
        const fields = ['type', 'role', 'read', 'write', 'unit', 'min', 'max', 'step', 'states'] as const;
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

    // Runs in the session's serial chain, after every snapshot and event that arrived before it.
    private async apply(event: AppliedEvent): Promise<boolean> {
        if (event.kind === 'press') {
            const oid = this.objectIds.get(event.id);
            if (oid && this.created.get(oid)?.has('lastPress')) {
                await this.setStateAsync(`devices.${oid}.lastPress`, event.pattern, true);
            } else {
                this.log.debug(`Button press from a device without lastPress: ${event.id}`);
            }
            return true;
        }
        const change = event.change;
        const oid = this.objectIds.get(change.id);
        const device = oid ? this.devices.get(oid) : undefined;
        if (!oid || !device) {
            return false;
        }
        const next = applyChange(device, change);
        this.devices.set(oid, next);
        const known = this.created.get(oid);
        if (next.customName !== device.customName || stateDefs(next).some(def => !known?.has(def.key))) {
            await this.ensureDevice(oid, next);
        }
        await this.writeDevice(oid, next, stateValues(next.deviceType, change.attributes));
        return true;
    }

    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (!state || state.ack || this.stopping) {
            return;
        }
        this.handleCommand(id, state.val).catch(error => this.log.warn(`${id}: command failed: ${errorText(error)}`));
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
            if (!raw || !this.session?.isUp) {
                this.log.warn(`${fullId}: scene unknown or hub not connected.`);
                return;
            }
            await this.session.triggerScene(raw, `Scene ${oid}`);
            return;
        }
        if (area !== 'devices') {
            return;
        }
        const device = this.devices.get(oid);
        const session = this.session;
        if (!device || !session?.isUp) {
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
        if (command.unchanged && !session.pending(device.id, key)) {
            const current = stateValues(device.deviceType, { [key]: device.attributes[key] }).get(key);
            if (current !== undefined) {
                await this.setStateAsync(fullId, current, true);
            }
            return;
        }
        session.send(device.id, key, command.attributes);
    }

    private onUnload(callback: () => void): void {
        try {
            this.stopping = true;
            this.session?.stop();
            this.discovery?.abort();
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
