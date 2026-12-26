import * as utils from '@iobroker/adapter-core';

import { sanitizeHome } from './lib/diagnostics';
import { groupDevices, groupInfo, groupName, groupReachable, groupValues, layout, type DeviceGroup } from './lib/group';
import { discoverHub, errorText, loadClient, parseHost, withDeadline, type Timers } from './lib/hub';
import {
    INFO_STATES,
    UNREACHABLE,
    applyChange,
    isRecord,
    objectId,
    planDeletion,
    stateValues,
    toCommand,
    type HubHome,
    type Scalar,
} from './lib/mapping';
import { HubSession, type AppliedEvent } from './lib/session';
import { languageOf, text, type Lang, type TextKey } from './lib/texts';

const DISCOVERY_MS = 10_000;
/** The library retries the token request for 60 s; give it a little more. */
const PAIR_DEADLINE_MS = 70_000;

class Dirigera extends utils.Adapter {
    private session: HubSession | undefined;
    /** Object ID → current device with all its parts. */
    private readonly devices = new Map<string, DeviceGroup>();
    /** Raw hub ID → object ID. */
    private readonly objectIds = new Map<string, string>();
    /** Object ID → state paths whose objects exist. */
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
            this.lang = languageOf(systemConfig?.common?.language);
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
                sync: (home, removed) => this.sync(home, removed),
                apply: event => this.apply(event),
                connected: value => this.setConnected(value),
            },
            host,
            () => loadClient(host, token),
        );
        await this.session.start();
    }

    private text(key: TextKey, ...args: string[]): string {
        return text(this.lang, key, ...args);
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

    private async sync(home: HubHome, removed: ReadonlySet<string>): Promise<void> {
        if (home.skipped > 0) {
            this.log.debug(`Skipped ${home.skipped} malformed entries in the hub answer.`);
        }
        await this.setObjectNotExistsAsync('devices', { type: 'folder', common: { name: 'Devices' }, native: {} });
        await this.setObjectNotExistsAsync('scenes', { type: 'folder', common: { name: 'Scenes' }, native: {} });
        const present = new Set<string>();
        for (const group of groupDevices(home.devices)) {
            const oid = objectId(group.id);
            present.add(oid);
            this.devices.set(oid, group);
            for (const member of group.members) {
                this.objectIds.set(member.id, oid);
            }
            await this.ensureDevice(oid, group);
            await this.writeDevice(oid, group, groupValues(group));
            for (const member of group.members) {
                const old = objectId(member.id);
                if (old !== oid && (await this.deleteReplaced(old, member.id, oid))) {
                    present.add(old);
                }
            }
        }
        await this.deleteRemoved(home, removed, present);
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

    // Opt-in. Deletes a device only when the hub reported it as removed and the snapshot read afterwards
    // does not list it: a missing entry alone may be an incomplete answer.
    // Known limit: a device removed while the adapter was not connected is not reported, so it is kept.
    private async deleteRemoved(
        home: HubHome,
        removed: ReadonlySet<string>,
        present: ReadonlySet<string>,
    ): Promise<void> {
        if (this.config.removeDeletedDevices !== true || !home.listed) {
            return;
        }
        for (const id of removed) {
            const oid = this.objectIds.get(id) ?? objectId(id);
            const group = this.devices.get(oid);
            // A product stays as long as the hub lists any of its parts.
            if (home.listed.has(id) || present.has(oid) || group?.members.some(part => home.listed?.has(part.id))) {
                continue;
            }
            const base = `devices.${oid}`;
            const object = await this.getObjectAsync(base);
            if (object?.type !== 'device' || object.native?.id !== (group?.id ?? id)) {
                continue;
            }
            const protectedId = await this.deleteTree(oid, object);
            if (protectedId) {
                this.log.warn(`${base} was not deleted: ${protectedId} is protected (dontDelete).`);
                continue;
            }
            this.log.info(`Device "${group ? groupName(group) : oid}" was removed from the hub. Deleted ${base}.`);
        }
    }

    // Up to 0.2.0 every part of a product was a device of its own. Its states are now below the product.
    // Returns true when the old device is protected and stays.
    private async deleteReplaced(old: string, rawId: string, oid: string): Promise<boolean> {
        const object = await this.getObjectAsync(`devices.${old}`);
        if (object?.type !== 'device' || object.native?.id !== rawId) {
            return false;
        }
        const protectedId = await this.deleteTree(old, object);
        if (protectedId) {
            this.log.debug(`devices.${old} is replaced by devices.${oid} but kept: ${protectedId} is protected.`);
            return true;
        }
        this.log.info(`devices.${old} is now part of devices.${oid}. Deleted devices.${old}.`);
        return false;
    }

    // Deletes a device with everything below it, or nothing: then returns the ID of the protected object.
    // Not the recursive delete of js-controller: it takes the device object first and deletes around
    // objects marked dontDelete.
    private async deleteTree(oid: string, object: ioBroker.Object): Promise<string | undefined> {
        const base = `devices.${oid}`;
        const fullId = `${this.namespace}.${base}`;
        const children = await this.getObjectListAsync({ startkey: `${fullId}.`, endkey: `${fullId}.\u9999` });
        const plan = planDeletion(fullId, object, children.rows);
        if ('protectedId' in plan) {
            return plan.protectedId;
        }
        for (const target of plan.ids) {
            await this.delObjectAsync(target);
        }
        for (const stateId of [...this.subscribed].filter(s => s.startsWith(`${base}.`))) {
            await this.unsubscribe(stateId);
        }
        for (const [raw, target] of this.objectIds) {
            if (target === oid) {
                this.objectIds.delete(raw);
            }
        }
        this.devices.delete(oid);
        this.created.delete(oid);
        return undefined;
    }

    private async unsubscribe(stateId: string): Promise<void> {
        if (this.subscribed.delete(stateId)) {
            await this.unsubscribeStatesAsync(stateId);
        }
    }

    // Devices this instance knows (in memory or as objects) but the hub no longer lists: unreachable, not deleted here.
    private async markMissing(present: Set<string>): Promise<void> {
        const prefix = `${this.namespace}.devices.`;
        const known = new Set(this.devices.keys());
        const view = await this.getObjectViewAsync('system', 'device', { startkey: prefix, endkey: `${prefix}\u9999` });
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
            const base = `devices.${oid}`;
            const unreachable = `${base}.${UNREACHABLE.key}`;
            await this.migrateDevice(base);
            const state = await this.getStateAsync(unreachable);
            if (state?.val === true) {
                continue;
            }
            const group = this.devices.get(oid);
            this.log.info(
                `Device "${group ? groupName(group) : oid}" is no longer on the hub. Its objects are kept; delete ${base} by hand if it is gone for good.`,
            );
            if (group) {
                const members = group.members.map(member => ({ ...member, isReachable: false }));
                this.devices.set(oid, { ...group, members });
            }
            // Objects of a device that left the hub before 0.1.2 have no unreachable state yet.
            await this.ensureState(unreachable, UNREACHABLE.common);
            await this.setStateChangedAsync(unreachable, true, true);
        }
    }

    // Up to 0.1.1 a device had isReachable, with statusStates.onlineId pointing at it; unreachable replaces both.
    private async migrateDevice(base: string): Promise<void> {
        const offlineId = `${this.namespace}.${base}.${UNREACHABLE.key}`;
        const device = await this.getObjectAsync(base);
        const common = device?.common as ioBroker.DeviceCommon | undefined;
        if (device && common && JSON.stringify(common.statusStates) !== JSON.stringify({ offlineId })) {
            common.statusStates = { offlineId };
            await this.setObjectAsync(base, device);
        }
        if (await this.getObjectAsync(`${base}.isReachable`)) {
            await this.delObjectAsync(`${base}.isReachable`);
        }
    }

    private async ensureDevice(oid: string, group: DeviceGroup): Promise<void> {
        const base = `devices.${oid}`;
        const name = groupName(group);
        await this.setObjectNotExistsAsync(base, {
            type: 'device',
            common: { name, statusStates: { offlineId: `${this.namespace}.${base}.${UNREACHABLE.key}` } },
            native: { id: group.id, deviceType: group.members[0].deviceType },
        });
        await this.migrateDevice(base);
        await this.updateName(base, name);
        await this.setObjectNotExistsAsync(`${base}.info`, {
            type: 'channel',
            common: { name: 'Information' },
            native: {},
        });
        for (const def of INFO_STATES) {
            await this.ensureState(`${base}.info.${def.key}`, def.common);
        }
        await this.ensureState(`${base}.${UNREACHABLE.key}`, UNREACHABLE.common);
        const { slots, parts, split } = layout(group);
        for (const [part, partName] of parts) {
            await this.setObjectNotExistsAsync(`${base}.${part}`, {
                type: 'channel',
                common: { name: partName },
                native: {},
            });
            await this.updateName(`${base}.${part}`, partName);
        }
        for (const slot of slots) {
            await this.ensureState(`${base}.${slot.path}`, slot.common);
        }
        // A state that moved into the channels of the parts because a second part has it now.
        for (const key of split) {
            const moved = await this.getObjectAsync(`${base}.${key}`);
            if (moved && !moved.common.dontDelete) {
                await this.delObjectAsync(`${base}.${key}`);
                await this.unsubscribe(`${base}.${key}`);
            }
        }
        this.created.set(oid, new Set(slots.map(slot => slot.path)));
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

    private async writeDevice(oid: string, group: DeviceGroup, values: Map<string, Scalar>): Promise<void> {
        const base = `devices.${oid}`;
        await this.setStateChangedAsync(`${base}.${UNREACHABLE.key}`, !groupReachable(group), true);
        for (const [key, value] of Object.entries(groupInfo(group))) {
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
            const group = oid ? this.devices.get(oid) : undefined;
            const slot = group && layout(group).slots.find(s => s.key === 'lastPress' && s.member.id === event.id);
            if (oid && slot && this.created.get(oid)?.has(slot.path)) {
                await this.setStateAsync(`devices.${oid}.${slot.path}`, event.pattern, true);
            } else {
                this.log.debug(`Button press from a device without lastPress: ${event.id}`);
            }
            return true;
        }
        const change = event.change;
        const oid = this.objectIds.get(change.id);
        const group = oid ? this.devices.get(oid) : undefined;
        if (!oid || !group?.members.some(member => member.id === change.id)) {
            return false;
        }
        const members = group.members.map(member => (member.id === change.id ? applyChange(member, change) : member));
        const next = { ...group, members };
        this.devices.set(oid, next);
        const known = this.created.get(oid);
        if (groupName(next) !== groupName(group) || layout(next).slots.some(slot => !known?.has(slot.path))) {
            await this.ensureDevice(oid, next);
        }
        await this.writeDevice(oid, next, groupValues(next, change));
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
        const [area, oid, ...rest] = parts;
        const path = rest.join('.');
        if (area === 'scenes' && path === 'trigger') {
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
        const group = this.devices.get(oid);
        const slot = group && layout(group).slots.find(s => s.path === path);
        const session = this.session;
        if (!slot || !session?.isUp) {
            this.log.warn(`${fullId}: device unknown or hub not connected.`);
            return;
        }
        const { key, member: device } = slot;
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
