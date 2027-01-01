import { createHash } from 'node:crypto';

/** Attributes as the hub sends them; values are untrusted until converted. */
export type Attributes = Record<string, unknown>;

/** A hub device after validation. `id` is the raw hub ID. */
export interface HubDevice {
    /** Raw hub ID. */
    id: string;
    /** Shared by the hub devices that are parts of one physical product, '' when absent. */
    relationId: string;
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
    /**
     * Raw IDs of all devices in the answer, malformed ones included. Undefined when the answer cannot
     * prove that a device is gone: the device list is empty, or an entry has no readable ID.
     */
    listed: ReadonlySet<string> | undefined;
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

/** Longest name taken from the hub; longer ones are cut. */
const NAME_MAX = 100;

/**
 * A name from the hub as it may appear in object names, states and log lines: control characters
 * (line breaks included) replaced by spaces, cut at 100 characters.
 *
 * @param value Untrusted hub value.
 */
export function cleanName(value: unknown): string {
    return str(value)
        .replace(/\p{Cc}/gu, ' ')
        .slice(0, NAME_MAX);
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
        relationId: str(raw.relationId),
        deviceType: raw.deviceType,
        customName: cleanName(attributes.customName),
        isReachable: raw.isReachable === true,
        room: isRecord(raw.room) ? cleanName(raw.room.name) : '',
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
    const listed = new Set<string>();
    let conclusive = raw.devices.length > 0;
    for (const entry of [...(isRecord(raw.hub) ? [raw.hub] : []), ...raw.devices]) {
        if (isRecord(entry) && typeof entry.id === 'string' && entry.id !== '') {
            listed.add(entry.id);
        } else {
            conclusive = false;
        }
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
            scenes.push({ id: entry.id, name: isRecord(entry.info) ? cleanName(entry.info.name) : '' });
        } else {
            skipped++;
        }
    }
    return { devices, scenes, skipped, listed: conclusive ? listed : undefined };
}

/**
 * Object ID segment for a raw hub ID, always lower case. IDs of `a-z`, `0-9`, `_` and `-` (what the
 * hub uses) stay as they are; any other ID is lowered, sanitized and gets a hash of the raw ID
 * appended, so the result is stable and no two results differ only in case.
 *
 * @param raw Raw hub ID.
 */
export function objectId(raw: string): string {
    if (/^[a-z0-9_-]+$/.test(raw)) {
        return raw;
    }
    const hash = createHash('sha1').update(raw).digest('hex').slice(0, 8);
    return `${raw.toLowerCase().replace(/[^a-z0-9_-]/g, '_')}_${hash}`;
}

/**
 * Name shown to users: custom name, then model, then raw ID.
 *
 * @param device Validated device.
 */
export function displayName(device: HubDevice): string {
    return device.customName || cleanName(device.attributes.model) || cleanName(device.id);
}

export type Scalar = boolean | number | string;

/** A state to create: its ID segment and the ioBroker common part. */
export interface StateDef {
    /** Attribute key, or a fixed key such as `unreachable`. */
    key: string;
    /** Object common part. */
    common: ioBroker.StateCommon;
}

/** One hub attribute mapped to a state. */
export interface AttributeSpec {
    /** Hub attribute key. */
    key: string;
    /** Device types that carry the attribute, or `any`. */
    deviceTypes: readonly string[] | 'any';
    /** State type. */
    type: 'boolean' | 'number' | 'string';
    /** Display name of the state. */
    name: string;
    /** Role when the device accepts the attribute; absent means never writable. */
    writeRole?: string;
    /** Role when the device does not accept the attribute. */
    readRole: string;
    /** Unit of the state value. */
    unit?: string;
    /** Lower bound of the state value. */
    min?: number;
    /** Upper bound of the state value. */
    max?: number;
    /** Step of the state value; commands are rounded to it. */
    step?: number;
    /** Enumerated values of the state. */
    states?: Record<string, string>;
    /** Hub value to state value; undefined when the hub value is not representable. */
    toState?: (value: unknown) => Scalar | undefined;
    /** Validated, clamped state value to hub value. */
    toHub?: (value: Scalar) => unknown;
}

export const CONTROLLER_TYPES: readonly string[] = [
    'shortcutController',
    'lightController',
    'soundController',
    'blindsController',
    'genericSwitch',
];

export const FAN_MODES = ['off', 'auto', 'low', 'medium', 'high', 'on'] as const;

const METERED = ['outlet', 'electricalSensor'];
const BATTERY_TYPES = 'any';

function finite(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** The hub sends temperatures with up to eight decimals. */
const roundTemperature = {
    toState: (value: unknown): Scalar | undefined => {
        const n = finite(value);
        return n === undefined ? undefined : Number(n.toFixed(2));
    },
};

const invertPercent = {
    toState: (value: unknown): Scalar | undefined => {
        const n = finite(value);
        return n === undefined ? undefined : 100 - n;
    },
    toHub: (value: Scalar): unknown => 100 - (value as number),
};

export const ATTRIBUTES: readonly AttributeSpec[] = [
    {
        key: 'isOn',
        deviceTypes: ['light'],
        type: 'boolean',
        name: 'On',
        writeRole: 'switch.light',
        readRole: 'sensor.light',
    },
    {
        key: 'isOn',
        deviceTypes: ['outlet'],
        type: 'boolean',
        name: 'On',
        writeRole: 'switch',
        readRole: 'sensor.switch',
    },
    {
        key: 'lightLevel',
        deviceTypes: ['light'],
        type: 'number',
        name: 'Brightness',
        writeRole: 'level.dimmer',
        readRole: 'value.dimmer',
        unit: '%',
        min: 1,
        max: 100,
        step: 1,
    },
    {
        key: 'colorTemperature',
        deviceTypes: ['light'],
        type: 'number',
        name: 'Colour temperature',
        writeRole: 'level.color.temperature',
        readRole: 'value',
        unit: 'K',
        step: 1,
    },
    {
        key: 'colorHue',
        deviceTypes: ['light'],
        type: 'number',
        name: 'Hue',
        writeRole: 'level.color.hue',
        readRole: 'value',
        unit: '°',
        min: 0,
        max: 360,
    },
    {
        key: 'colorSaturation',
        deviceTypes: ['light'],
        type: 'number',
        name: 'Saturation',
        writeRole: 'level.color.saturation',
        readRole: 'value',
        unit: '%',
        min: 0,
        max: 100,
        toState: (value: unknown): Scalar | undefined => {
            const n = finite(value);
            return n === undefined ? undefined : Math.round(n * 100);
        },
        toHub: (value: Scalar): unknown => (value as number) / 100,
    },
    {
        key: 'blindsTargetLevel',
        deviceTypes: ['blinds'],
        type: 'number',
        name: 'Target position (100 = open)',
        writeRole: 'level.blind',
        readRole: 'value.blind',
        unit: '%',
        min: 0,
        max: 100,
        step: 1,
        ...invertPercent,
    },
    {
        key: 'blindsCurrentLevel',
        deviceTypes: ['blinds'],
        type: 'number',
        name: 'Current position (100 = open)',
        readRole: 'value.blind',
        unit: '%',
        min: 0,
        max: 100,
        ...invertPercent,
    },
    {
        key: 'blindsState',
        deviceTypes: ['blinds'],
        type: 'string',
        name: 'Movement',
        readRole: 'text',
        states: { stopped: 'stopped', up: 'up', down: 'down' },
    },
    {
        key: 'currentActivePower',
        deviceTypes: METERED,
        type: 'number',
        name: 'Power',
        readRole: 'value.power',
        unit: 'W',
    },
    {
        key: 'currentVoltage',
        deviceTypes: METERED,
        type: 'number',
        name: 'Voltage',
        readRole: 'value.voltage',
        unit: 'V',
    },
    { key: 'currentAmps', deviceTypes: METERED, type: 'number', name: 'Current', readRole: 'value.current', unit: 'A' },
    {
        key: 'totalEnergyConsumed',
        deviceTypes: METERED,
        type: 'number',
        name: 'Energy',
        readRole: 'value.energy',
        unit: 'kWh',
    },
    {
        key: 'childLock',
        deviceTypes: ['outlet', 'airPurifier'],
        type: 'boolean',
        name: 'Child lock',
        writeRole: 'switch.enable',
        readRole: 'indicator',
    },
    {
        key: 'statusLight',
        deviceTypes: ['outlet', 'airPurifier'],
        type: 'boolean',
        name: 'Status light',
        writeRole: 'switch.enable',
        readRole: 'indicator',
    },
    {
        key: 'fanMode',
        deviceTypes: ['airPurifier'],
        type: 'number',
        name: 'Fan mode',
        writeRole: 'level.mode.fan',
        readRole: 'value',
        min: 0,
        max: FAN_MODES.length - 1,
        states: Object.fromEntries(FAN_MODES.map((mode, index) => [String(index), mode])),
        toState: (value: unknown): Scalar | undefined => {
            const index = typeof value === 'string' ? (FAN_MODES as readonly string[]).indexOf(value) : -1;
            return index < 0 ? undefined : index;
        },
        toHub: (value: Scalar): unknown => FAN_MODES[value as number],
    },
    {
        key: 'currentPM25',
        deviceTypes: ['airPurifier', 'environmentSensor'],
        type: 'number',
        name: 'PM2.5',
        readRole: 'value.pm25',
        unit: 'µg/m³',
    },
    {
        key: 'filterAlarmStatus',
        deviceTypes: ['airPurifier'],
        type: 'boolean',
        name: 'Replace filter',
        readRole: 'indicator.maintenance.filter',
    },
    {
        key: 'filterElapsedTime',
        deviceTypes: ['airPurifier'],
        type: 'number',
        name: 'Filter elapsed time',
        readRole: 'value',
        unit: 'min',
    },
    {
        key: 'filterLifetime',
        deviceTypes: ['airPurifier'],
        type: 'number',
        name: 'Filter lifetime',
        readRole: 'value',
        unit: 'min',
    },
    {
        key: 'currentTemperature',
        deviceTypes: ['environmentSensor'],
        type: 'number',
        name: 'Temperature',
        readRole: 'value.temperature',
        unit: '°C',
        ...roundTemperature,
    },
    {
        key: 'currentRH',
        deviceTypes: ['environmentSensor'],
        type: 'number',
        name: 'Humidity',
        readRole: 'value.humidity',
        unit: '%',
    },
    {
        key: 'currentCO2',
        deviceTypes: ['environmentSensor'],
        type: 'number',
        name: 'CO2',
        readRole: 'value.co2',
        unit: 'ppm',
    },
    {
        key: 'vocIndex',
        deviceTypes: ['environmentSensor'],
        type: 'number',
        name: 'VOC index',
        readRole: 'value',
        min: 1,
        max: 500,
    },
    {
        key: 'illuminance',
        deviceTypes: ['lightSensor'],
        type: 'number',
        name: 'Illuminance',
        readRole: 'value.brightness',
        unit: 'lx',
        // Matter MeasuredValue: 10000 * log10(lux) + 1, 0 = too dark to measure, 65535 = no value.
        toState: (value: unknown): Scalar | undefined => {
            const n = finite(value);
            if (n === undefined || n < 0 || n > 65534) {
                return undefined;
            }
            return n === 0 ? 0 : Number((10 ** ((n - 1) / 10000)).toFixed(1));
        },
    },
    {
        key: 'isOn',
        deviceTypes: ['environmentSensor'],
        type: 'boolean',
        name: 'Display',
        writeRole: 'switch.enable',
        readRole: 'indicator',
    },
    {
        key: 'thermostatLocalTemperature',
        deviceTypes: ['thermostat'],
        type: 'number',
        name: 'Temperature',
        readRole: 'value.temperature',
        unit: '°C',
        ...roundTemperature,
    },
    {
        key: 'thermostatTemperatureSetPoint',
        deviceTypes: ['thermostat'],
        type: 'number',
        name: 'Target temperature',
        writeRole: 'level.temperature',
        readRole: 'value.temperature',
        unit: '°C',
        // The hub reports no range; 5 to 35 in steps of 0.5 is what the LILJEBAGGE accepts.
        min: 5,
        max: 35,
        step: 0.5,
    },
    {
        key: 'thermostatKeypadLockout',
        deviceTypes: ['thermostat'],
        type: 'boolean',
        name: 'Keypad lock',
        writeRole: 'switch.enable',
        readRole: 'indicator',
        // Known limit: the hub has five lock levels; true stands for any of them and is sent as the first.
        toState: (value: unknown): Scalar | undefined =>
            value === 'noLockout'
                ? false
                : typeof value === 'string' && /^lockout[1-5]$/.test(value)
                  ? true
                  : undefined,
        toHub: (value: Scalar): unknown => (value ? 'lockout1' : 'noLockout'),
    },
    {
        key: 'windowOpen',
        deviceTypes: ['thermostat'],
        type: 'boolean',
        name: 'Window open',
        readRole: 'sensor.window',
    },
    {
        key: 'thermostatCalibrationError',
        deviceTypes: ['thermostat'],
        type: 'string',
        name: 'Calibration error',
        readRole: 'text',
        states: { noError: 'noError', mountingError: 'mountingError', needleStuck: 'needleStuck' },
    },
    {
        key: 'isDetected',
        deviceTypes: ['motionSensor', 'occupancySensor'],
        type: 'boolean',
        name: 'Detected',
        readRole: 'sensor.motion',
    },
    { key: 'isOpen', deviceTypes: ['openCloseSensor'], type: 'boolean', name: 'Open', readRole: 'sensor.window' },
    {
        key: 'waterLeakDetected',
        deviceTypes: ['waterSensor'],
        type: 'boolean',
        name: 'Water leak',
        readRole: 'sensor.alarm.flood',
    },
    {
        key: 'batteryPercentage',
        deviceTypes: BATTERY_TYPES,
        type: 'number',
        name: 'Battery',
        readRole: 'value.battery',
        unit: '%',
        min: 0,
        max: 100,
    },
];

function applies(spec: AttributeSpec, deviceType: string): boolean {
    return spec.deviceTypes === 'any' || spec.deviceTypes.includes(deviceType);
}

/**
 * Attribute spec for a hub attribute on a device type.
 *
 * @param key Hub attribute key.
 * @param deviceType Hub device type.
 */
export function specFor(key: string, deviceType: string): AttributeSpec | undefined {
    return ATTRIBUTES.find(spec => spec.key === key && applies(spec, deviceType));
}

/** Colour temperature range for a light that reports none: what any white or colour bulb can show. */
export const COLOR_TEMPERATURE_FALLBACK: readonly [number, number] = [1000, 10000];

/**
 * Range in state units; the colour temperature range comes from the device and is sorted.
 *
 * @param spec Attribute spec.
 * @param device Validated device.
 */
export function rangeOf(spec: AttributeSpec, device: HubDevice): [number, number] | undefined {
    if (spec.key === 'colorTemperature') {
        const a = finite(device.attributes.colorTemperatureMin);
        const b = finite(device.attributes.colorTemperatureMax);
        return a === undefined || b === undefined ? [...COLOR_TEMPERATURE_FALLBACK] : [Math.min(a, b), Math.max(a, b)];
    }
    return spec.min === undefined || spec.max === undefined ? undefined : [spec.min, spec.max];
}

function convertIn(spec: AttributeSpec, raw: unknown): Scalar | undefined {
    if (spec.toState) {
        return spec.toState(raw);
    }
    if (spec.type === 'number') {
        return finite(raw);
    }
    return typeof raw === spec.type ? (raw as Scalar) : undefined;
}

const PRESS_STATES: Record<string, string> = {
    singlePress: 'singlePress',
    doublePress: 'doublePress',
    longPress: 'longPress',
};

/** Key of the stop button of blinds. */
const STOP = 'stop';

function canStop(device: HubDevice): boolean {
    return device.deviceType === 'blinds' && device.canReceive.has('blindsState');
}

/** True when the hub cannot reach the device; the role the type detector looks for on every device type. */
export const UNREACHABLE: StateDef = {
    key: 'unreachable',
    common: { name: 'Unreachable', type: 'boolean', role: 'indicator.maintenance.unreach', read: true, write: false },
};

/**
 * State definitions for a device: reachability first, then every mapped attribute the hub sends,
 * then `lastPress` for button devices.
 *
 * @param device Validated device.
 */
export function stateDefs(device: HubDevice): StateDef[] {
    const defs: StateDef[] = [UNREACHABLE];
    for (const spec of ATTRIBUTES) {
        if (!applies(spec, device.deviceType) || !(spec.key in device.attributes)) {
            continue;
        }
        const writable = spec.writeRole !== undefined && device.canReceive.has(spec.key);
        const common: ioBroker.StateCommon = {
            name: spec.name,
            type: spec.type,
            role: writable && spec.writeRole ? spec.writeRole : spec.readRole,
            read: true,
            write: writable,
        };
        if (spec.unit !== undefined) {
            common.unit = spec.unit;
        }
        const range = rangeOf(spec, device);
        if (range) {
            common.min = range[0];
            common.max = range[1];
        }
        if (spec.step !== undefined) {
            common.step = spec.step;
        }
        if (spec.states !== undefined) {
            common.states = spec.states;
        }
        defs.push({ key: spec.key, common });
    }
    if (canStop(device)) {
        defs.push({
            key: STOP,
            common: { name: 'Stop', type: 'boolean', role: 'button.stop.blind', read: false, write: true },
        });
    }
    if (CONTROLLER_TYPES.includes(device.deviceType)) {
        defs.push({
            key: 'lastPress',
            common: {
                name: 'Last button press',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                states: PRESS_STATES,
            },
        });
    }
    return defs;
}

/**
 * Converts the hub attributes it knows to state values. Invalid values are dropped.
 *
 * @param deviceType Hub device type.
 * @param attributes Hub attributes, full or partial.
 */
export function stateValues(deviceType: string, attributes: Attributes): Map<string, Scalar> {
    const values = new Map<string, Scalar>();
    for (const spec of ATTRIBUTES) {
        if (!applies(spec, deviceType) || !(spec.key in attributes)) {
            continue;
        }
        const value = convertIn(spec, attributes[spec.key]);
        if (value !== undefined) {
            values.set(spec.key, value);
        }
    }
    return values;
}

export const INFO_STATES: readonly StateDef[] = [
    { key: 'model', common: { name: 'Model', type: 'string', role: 'info.model', read: true, write: false } },
    {
        key: 'firmwareVersion',
        common: { name: 'Firmware', type: 'string', role: 'info.firmware', read: true, write: false },
    },
    { key: 'room', common: { name: 'Room', type: 'string', role: 'text', read: true, write: false } },
    { key: 'lastSeen', common: { name: 'Last seen', type: 'string', role: 'date', read: true, write: false } },
    {
        key: 'otaStatus',
        common: { name: 'Firmware update status', type: 'string', role: 'text', read: true, write: false },
    },
    {
        key: 'serialNumber',
        common: { name: 'Serial number', type: 'string', role: 'info.serial', read: true, write: false },
    },
];

/**
 * Information states of a device; `null` where the hub has no value.
 *
 * @param device Validated device.
 */
export function infoValues(device: HubDevice): Record<string, string | null> {
    const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
    return {
        model: text(device.attributes.model),
        firmwareVersion: text(device.attributes.firmwareVersion),
        room: text(device.room),
        lastSeen: text(device.lastSeen),
        otaStatus: text(device.attributes.otaStatus),
        serialNumber: text(cleanName(device.attributes.serialNumber).trim()),
    };
}

/**
 * The value for a warning text, cut at 50 characters: it comes from an untrusted state write.
 *
 * @param value Rejected state value.
 */
function shown(value: unknown): string {
    const text = JSON.stringify(value) ?? String(value);
    return text.length > 50 ? `${text.slice(0, 50)}…` : text;
}

/** Result of a state change: a hub command, or the reason it was refused. */
export type Command =
    { ok: true; attributes: Attributes; unchanged: boolean; warning?: string } | { ok: false; warning: string };

/**
 * Validates a state change and converts it to the hub attribute value. Numbers outside the range are clamped.
 *
 * @param device Validated device.
 * @param key Hub attribute key (state ID segment).
 * @param value Value written to the state; untrusted.
 */
export function toCommand(device: HubDevice, key: string, value: unknown): Command {
    if (key === STOP && canStop(device)) {
        return value === true
            ? { ok: true, attributes: { blindsState: 'stopped' }, unchanged: false }
            : { ok: false, warning: `${key} needs true, got ${shown(value)}` };
    }
    const spec = specFor(key, device.deviceType);
    if (!spec || spec.writeRole === undefined || !device.canReceive.has(key)) {
        return { ok: false, warning: `${key} is not writable on this device` };
    }
    if (spec.type === 'number') {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
            return { ok: false, warning: `${key} needs a number, got ${shown(value)}` };
        }
        if (spec.states !== undefined && (!Number.isInteger(value) || !(String(value) in spec.states))) {
            return { ok: false, warning: `${key} must be one of ${Object.keys(spec.states).join(', ')}` };
        }
    } else if (typeof value !== spec.type) {
        return { ok: false, warning: `${key} needs a ${spec.type}, got ${shown(value)}` };
    }
    let next = value as Scalar;
    let warning: string | undefined;
    const range = rangeOf(spec, device);
    if (typeof next === 'number' && range) {
        const clamped = Math.min(range[1], Math.max(range[0], next));
        if (clamped !== next) {
            warning = `${key} ${next} is outside ${range[0]}–${range[1]}, sending ${clamped}`;
            next = clamped;
        }
    }
    if (typeof next === 'number' && spec.step !== undefined) {
        next = Math.round(next / spec.step) * spec.step;
    }
    const hubValue = spec.toHub ? spec.toHub(next) : next;
    const command: Command = {
        ok: true,
        attributes: { [key]: hubValue },
        unchanged: device.attributes[key] === hubValue,
    };
    if (warning !== undefined) {
        command.warning = warning;
    }
    return command;
}

export type PressPattern = 'singlePress' | 'doublePress' | 'longPress';

const PATTERNS: readonly string[] = ['singlePress', 'doublePress', 'longPress'];

/** A device state change from the hub websocket; carries only the fields the event had. */
export interface DeviceChange {
    /** Raw hub ID of the device. */
    id: string;
    /** Hub attributes that changed; may be partial. */
    attributes: Attributes;
    /** New reachability, when the event carried it. */
    isReachable?: boolean;
    /** New room name, when the event carried a room. */
    room?: string;
    /** New last-seen time, when the event carried it. */
    lastSeen?: string;
}

/** A parsed hub websocket message. */
export type HubEvent =
    | {
          kind: 'device';
          /** Device state change. */
          change: DeviceChange;
      }
    | {
          kind: 'press';
          id: string;
          /** Button press pattern. */
          pattern: PressPattern;
      }
    | {
          kind: 'reload';
          /** Raw ID of the device the hub reported as removed. */
          removed?: string;
      }
    | {
          kind: 'other';
      };

const RELOAD_EVENTS = new Set([
    'deviceAdded',
    'deviceRemoved',
    'deviceConfigurationChanged',
    'sceneCreated',
    'sceneUpdated',
    'sceneDeleted',
    'roomCreated',
    'roomUpdated',
    'roomDeleted',
]);

// Seen on a hub: `data.id`. The library's types say `removedDeviceId.id` instead, so both are read.
function removedId(raw: Record<string, unknown>): string | undefined {
    for (const holder of [raw.data, raw.removedDeviceId]) {
        if (isRecord(holder) && typeof holder.id === 'string' && holder.id !== '') {
            return holder.id;
        }
    }
    return undefined;
}

/**
 * Classifies one hub websocket message. Only device state changes, remote presses and structural
 * changes that need a reload are kept; everything else, including malformed messages, is `other`.
 *
 * @param raw Parsed websocket message; untrusted.
 */
export function parseEvent(raw: unknown): HubEvent {
    if (!isRecord(raw) || typeof raw.type !== 'string') {
        return { kind: 'other' };
    }
    if (RELOAD_EVENTS.has(raw.type)) {
        const removed = raw.type === 'deviceRemoved' ? removedId(raw) : undefined;
        return removed === undefined ? { kind: 'reload' } : { kind: 'reload', removed };
    }
    const data = isRecord(raw.data) ? raw.data : undefined;
    if (!data || typeof data.id !== 'string' || data.id === '') {
        return { kind: 'other' };
    }
    if (raw.type === 'deviceStateChanged') {
        const change: DeviceChange = {
            id: data.id,
            attributes: isRecord(data.attributes) ? { ...data.attributes } : {},
        };
        if (typeof data.isReachable === 'boolean') {
            change.isReachable = data.isReachable;
        }
        if (isRecord(data.room) && typeof data.room.name === 'string') {
            change.room = data.room.name;
        }
        if (typeof data.lastSeen === 'string') {
            change.lastSeen = data.lastSeen;
        }
        return { kind: 'device', change };
    }
    if (
        raw.type === 'remotePressEvent' &&
        typeof data.clickPattern === 'string' &&
        PATTERNS.includes(data.clickPattern)
    ) {
        return { kind: 'press', id: data.id, pattern: data.clickPattern as PressPattern };
    }
    return { kind: 'other' };
}

/** Object as listed by the database; `value` may be missing. */
interface ObjectRow {
    /** Full object ID. */
    id: string;
    /** The object. */
    value: unknown;
}

function isProtected(object: unknown): boolean {
    return isRecord(object) && isRecord(object.common) && object.common.dontDelete === true;
}

/**
 * Plans the deletion of a device: all of its objects, or none when one of them is protected. The
 * device object comes last, so a deletion that failed half-way finds it again and is repeated.
 *
 * @param base Full ID of the device object.
 * @param device The device object.
 * @param children All objects below it.
 */
export function planDeletion(
    base: string,
    device: unknown,
    children: readonly ObjectRow[],
): { ids: string[] } | { protectedId: string } {
    const rows = [...children, { id: base, value: device }];
    const locked = rows.find(row => isProtected(row.value));
    return locked ? { protectedId: locked.id } : { ids: rows.map(row => row.id) };
}

/**
 * Merges a device change into a validated device and returns a new device; the input is not modified.
 * Fields the change does not carry keep their old value.
 *
 * @param device Validated device before the change.
 * @param change Parsed device change.
 */
export function applyChange(device: HubDevice, change: DeviceChange): HubDevice {
    const name = change.attributes.customName;
    return {
        ...device,
        attributes: { ...device.attributes, ...change.attributes },
        customName: typeof name === 'string' ? cleanName(name) : device.customName,
        isReachable: change.isReachable ?? device.isReachable,
        room: change.room === undefined ? device.room : cleanName(change.room),
        lastSeen: change.lastSeen ?? device.lastSeen,
    };
}
