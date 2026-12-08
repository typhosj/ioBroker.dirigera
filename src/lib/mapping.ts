import { createHash } from 'node:crypto';

/** Attributes as the hub sends them; values are untrusted until converted. */
export type Attributes = Record<string, unknown>;

/** A hub device after validation. `id` is the raw hub ID. */
export interface HubDevice {
    /** Raw hub ID. */
    id: string;
    /** Hub device type, e.g. `light`. */
    deviceType: string;
    /** User-given name, '' when unset. */
    customName: string;
    /** Whether the hub can currently reach the device. */
    isReachable: boolean;
    /** Room name, '' when the device has none. */
    room: string;
    /** ISO time, '' when absent. */
    lastSeen: string;
    /** Copy of the hub attributes. */
    attributes: Attributes;
    /** Attribute keys the device accepts writes for. */
    canReceive: ReadonlySet<string>;
}

/** A hub scene after validation. */
export interface HubScene {
    /** Raw hub ID. */
    id: string;
    /** Scene name, '' when unset. */
    name: string;
}

/** A hub answer after validation. */
export interface HubHome {
    /** Hub and devices, deduplicated by raw ID. */
    devices: HubDevice[];
    /** Scenes with a usable ID. */
    scenes: HubScene[];
    /** Entries dropped because they were malformed. */
    skipped: number;
}

/**
 * Type guard for plain objects (not arrays, not null).
 *
 * @param value Any value.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

/**
 * Validates one raw device entry. Returns undefined when it has no usable ID or device type.
 *
 * @param raw Entry from the hub answer.
 */
export function parseDevice(raw: unknown): HubDevice | undefined {
    if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id === '' || typeof raw.deviceType !== 'string') {
        return undefined;
    }
    const attributes = isRecord(raw.attributes) ? { ...raw.attributes } : {};
    const capabilities = isRecord(raw.capabilities) ? raw.capabilities : {};
    const canReceive = Array.isArray(capabilities.canReceive)
        ? capabilities.canReceive.filter((key): key is string => typeof key === 'string')
        : [];
    return {
        id: raw.id,
        deviceType: raw.deviceType,
        customName: str(attributes.customName),
        isReachable: raw.isReachable === true,
        room: isRecord(raw.room) ? str(raw.room.name) : '',
        lastSeen: str(raw.lastSeen),
        attributes,
        canReceive: new Set(canReceive),
    };
}

/**
 * Validates the whole hub answer. Throws when there is no device list; malformed entries are
 * dropped and counted in `skipped`.
 *
 * @param raw Parsed JSON answer of the hub.
 */
export function parseHome(raw: unknown): HubHome {
    if (!isRecord(raw) || !Array.isArray(raw.devices)) {
        throw new Error('Hub answer has no device list');
    }
    let skipped = 0;
    const devices: HubDevice[] = [];
    const seen = new Set<string>();
    for (const entry of [...(isRecord(raw.hub) ? [raw.hub] : []), ...raw.devices]) {
        const device = parseDevice(entry);
        if (!device) {
            skipped++;
            continue;
        }
        if (!seen.has(device.id)) {
            seen.add(device.id);
            devices.push(device);
        }
    }
    const scenes: HubScene[] = [];
    for (const entry of Array.isArray(raw.scenes) ? raw.scenes : []) {
        if (isRecord(entry) && typeof entry.id === 'string' && entry.id !== '') {
            scenes.push({ id: entry.id, name: isRecord(entry.info) ? str(entry.info.name) : '' });
        } else {
            skipped++;
        }
    }
    return { devices, scenes, skipped };
}

/**
 * Object ID segment for a raw hub ID. Valid IDs stay as they are; any other ID is sanitized and
 * gets a hash of the raw ID appended, so the result is stable and collision-free without state.
 *
 * @param raw Raw hub ID.
 */
export function objectId(raw: string): string {
    if (/^[A-Za-z0-9_-]+$/.test(raw)) {
        return raw;
    }
    const hash = createHash('sha1').update(raw).digest('hex').slice(0, 8);
    return `${raw.replace(/[^A-Za-z0-9_-]/g, '_')}_${hash}`;
}

/**
 * Name shown to users: custom name, then model, then raw ID.
 *
 * @param device Validated device.
 */
export function displayName(device: HubDevice): string {
    return device.customName || str(device.attributes.model) || device.id;
}
