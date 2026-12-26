import {
    UNREACHABLE,
    cleanName,
    displayName,
    infoValues,
    objectId,
    stateDefs,
    stateValues,
    type Attributes,
    type HubDevice,
    type Scalar,
} from './mapping';

/** One physical product: all hub devices that share a relation ID, or a single hub device without one. */
export interface DeviceGroup {
    /** Relation ID, or the raw hub ID of a device without one. */
    id: string;
    /** At least one hub device, ordered by the number at the end of the ID. */
    members: HubDevice[];
}

/** A state of a group and the hub device it belongs to. */
export interface Slot {
    /** ID below the device object: `isOn`, or `part2.isOn` when several parts have the state. */
    path: string;
    /** Hub attribute key, or a fixed key such as `lastPress`. */
    key: string;
    /** Hub device that reports the value and takes the command. */
    member: HubDevice;
    /** Object common part. */
    common: ioBroker.StateCommon;
}

/** The states of a group. */
export interface Layout {
    /** All states except `unreachable` and `info`. */
    slots: Slot[];
    /** Channels for the parts, only those that hold a state: ID segment to name. */
    parts: Map<string, string>;
    /** Keys that several parts have; there is no state with this ID directly below the device. */
    split: Set<string>;
}

/** Several parts report it, but the product has only one. */
const SHARED: ReadonlySet<string> = new Set(['batteryPercentage']);

/**
 * Groups the hub devices by physical product. Always by relation ID when there is one, also for a
 * single part: the object ID must not depend on how many parts the hub lists at the moment.
 *
 * @param devices Validated devices.
 */
export function groupDevices(devices: readonly HubDevice[]): DeviceGroup[] {
    const groups = new Map<string, DeviceGroup>();
    for (const device of devices) {
        const id = device.relationId || device.id;
        const group = groups.get(id);
        if (group) {
            group.members.push(device);
        } else {
            groups.set(id, { id, members: [device] });
        }
    }
    for (const group of groups.values()) {
        group.members.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
    }
    return [...groups.values()];
}

// The hub numbers the parts `<relation ID>_<n>`, not always from 1 and not without gaps.
function suffix(group: DeviceGroup, member: HubDevice): string {
    const prefix = `${group.id}_`;
    return objectId(member.id.startsWith(prefix) ? member.id.slice(prefix.length) : member.id);
}

/**
 * Places the states of all parts: directly below the device, or in a channel per part when several
 * parts have the same state (the buttons of a remote, the outlets of a double relay).
 * Known limit: when the hub stops listing all but one of those parts, the state of the last one is
 * created directly below the device and the channels stay behind.
 *
 * @param group Device group.
 */
export function layout(group: DeviceGroup): Layout {
    const slots: Slot[] = [];
    const count = new Map<string, number>();
    for (const member of group.members) {
        for (const { key, common } of stateDefs(member)) {
            const seen = count.get(key) ?? 0;
            if (key === UNREACHABLE.key || (seen > 0 && SHARED.has(key))) {
                continue;
            }
            count.set(key, seen + 1);
            slots.push({ path: key, key, member, common });
        }
    }
    const split = new Set([...count].filter(([, n]) => n > 1).map(([key]) => key));
    const parts = new Map<string, string>();
    for (const slot of slots) {
        if (split.has(slot.key)) {
            const n = suffix(group, slot.member);
            const { switchLabel } = slot.member.attributes;
            parts.set(`part${n}`, cleanName(switchLabel) || slot.member.customName || `Part ${n}`);
            slot.path = `part${n}.${slot.key}`;
        }
    }
    return { slots, parts, split };
}

/**
 * Name of the product: usually only one part carries the name given in the IKEA app.
 *
 * @param group Device group.
 */
export function groupName(group: DeviceGroup): string {
    return displayName(group.members.find(member => member.customName) ?? group.members[0]);
}

/**
 * False only when the hub reaches none of the parts.
 *
 * @param group Device group.
 */
export function groupReachable(group: DeviceGroup): boolean {
    return group.members.some(member => member.isReachable);
}

/**
 * Information states of the product: the first part that has a value, and the latest `lastSeen`.
 *
 * @param group Device group.
 */
export function groupInfo(group: DeviceGroup): Record<string, string | null> {
    const infos = group.members.map(infoValues);
    const merged = { ...infos[0] };
    for (const info of infos.slice(1)) {
        for (const [key, value] of Object.entries(info)) {
            const old = merged[key];
            // ISO times in UTC compare as text.
            if (value !== null && (old === null || (key === 'lastSeen' && value > old))) {
                merged[key] = value;
            }
        }
    }
    return merged;
}

/**
 * State values by path.
 *
 * @param group Device group.
 * @param change Only these attributes of one hub device; all values when absent.
 * @param change.id Raw hub ID.
 * @param change.attributes Hub attributes, may be partial.
 */
export function groupValues(group: DeviceGroup, change?: { id: string; attributes: Attributes }): Map<string, Scalar> {
    const values = new Map<string, Scalar>();
    for (const { path, key, member } of layout(group).slots) {
        if (change && change.id !== member.id) {
            continue;
        }
        const value = stateValues(member.deviceType, change?.attributes ?? member.attributes).get(key);
        if (value !== undefined) {
            values.set(path, value);
        }
    }
    return values;
}
