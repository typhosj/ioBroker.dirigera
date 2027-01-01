import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
    applyChange,
    cleanName,
    COLOR_TEMPERATURE_FALLBACK,
    CONTROLLER_TYPES,
    displayName,
    infoValues,
    objectId,
    parseDevice,
    parseEvent,
    parseHome,
    planDeletion,
    stateDefs,
    stateValues,
    toCommand,
    type HubDevice,
} from './mapping';

export const HOME: unknown = JSON.parse(readFileSync(join(__dirname, '../../test/fixtures/home.json'), 'utf8'));
export const ID = {
    hub: 'f1e2d3c4-0000-4000-8000-00000000000a_1',
    light: '0b1e8c3a-1111-4c1d-9e2f-000000000001_1',
    outlet: '0b1e8c3a-1111-4c1d-9e2f-000000000002_1',
    blinds: '0b1e8c3a-1111-4c1d-9e2f-000000000003_1',
    purifier: '0b1e8c3a-1111-4c1d-9e2f-000000000004_1',
    environment: '0b1e8c3a-1111-4c1d-9e2f-000000000005_1',
    motion: '0b1e8c3a-1111-4c1d-9e2f-000000000006_1',
    openClose: '0b1e8c3a-1111-4c1d-9e2f-000000000007_1',
    water: '0b1e8c3a-1111-4c1d-9e2f-000000000008_1',
    lightSensor: '0b1e8c3a-1111-4c1d-9e2f-000000000009_1',
    occupancy: '0b1e8c3a-1111-4c1d-9e2f-00000000000a_1',
    electrical: '0b1e8c3a-1111-4c1d-9e2f-00000000000b_1',
    controller: '0b1e8c3a-1111-4c1d-9e2f-00000000000c_1',
    repeater: '0b1e8c3a-1111-4c1d-9e2f-00000000000d_1',
    thermostat: '0b1e8c3a-1111-4c1d-9e2f-00000000000e_1',
} as const;

describe('parseHome', () => {
    it('returns the hub and all devices with normalized fields', () => {
        const home = parseHome(HOME);
        expect(home.devices.map(d => d.id)).to.deep.equal(Object.values(ID));
        expect(home.skipped).to.equal(0);
        const light = home.devices[1];
        expect(light.deviceType).to.equal('light');
        expect(light.customName).to.equal('Kitchen lamp');
        expect(light.room).to.equal('Kitchen');
        expect(light.isReachable).to.equal(true);
        expect(light.lastSeen).to.equal('2026-12-08T08:42:15.000Z');
        expect([...light.canReceive]).to.include('lightLevel');
        const water = home.devices.find(d => d.id === ID.water);
        expect(water?.isReachable).to.equal(false);
        expect(water?.room).to.equal('');
    });

    it('returns scenes with their names', () => {
        expect(parseHome(HOME).scenes).to.deep.equal([{ id: 'scene-0001', name: 'Movie night' }]);
    });

    it('skips malformed devices and scenes and counts them', () => {
        const home = parseHome({
            devices: [null, 42, { id: '', deviceType: 'light' }, { id: 'x' }, { id: 'ok_1', deviceType: 'light' }],
            scenes: [{ id: 's1', info: { name: 'A' } }, { info: {} }, 'nope'],
        });
        expect(home.devices.map(d => d.id)).to.deep.equal(['ok_1']);
        expect(home.scenes).to.deep.equal([{ id: 's1', name: 'A' }]);
        expect(home.skipped).to.equal(6);
    });

    it('lists a hub that also appears among the devices once', () => {
        const hub = { id: 'h_1', deviceType: 'gateway', attributes: {} };
        expect(parseHome({ hub, devices: [hub] }).devices).to.have.length(1);
    });

    it('lists the IDs of malformed devices too, so they do not count as gone', () => {
        const home = parseHome({
            hub: { id: 'h_1' },
            devices: [{ id: 'broken_1' }, { id: 'ok_1', deviceType: 'light' }],
        });
        expect([...(home.listed ?? [])]).to.deep.equal(['h_1', 'broken_1', 'ok_1']);
    });

    it('lists nothing when the answer cannot prove that a device is gone', () => {
        const ok = { id: 'ok_1', deviceType: 'light' };
        for (const devices of [[], [ok, null], [ok, { id: '' }], [ok, { id: 7 }], [ok, { deviceType: 'light' }]]) {
            expect(parseHome({ hub: { id: 'h_1' }, devices }).listed, JSON.stringify(devices)).to.equal(undefined);
        }
    });

    it('rejects an answer without a device list', () => {
        expect(() => parseHome({})).to.throw('Hub answer has no device list');
        expect(() => parseHome(null)).to.throw('Hub answer has no device list');
        expect(() => parseHome({ devices: {} })).to.throw('Hub answer has no device list');
    });
});

describe('parseDevice', () => {
    it('tolerates missing optional parts', () => {
        const device = parseDevice({ id: 'a_1', deviceType: 'outlet' });
        expect(device).to.deep.include({ customName: '', room: '', lastSeen: '', isReachable: false });
        expect(device?.canReceive.size).to.equal(0);
        expect(device?.attributes).to.deep.equal({});
    });

    it('ignores non-string capability entries', () => {
        const device = parseDevice({ id: 'a_1', deviceType: 'light', capabilities: { canReceive: ['isOn', 3, null] } });
        expect([...(device?.canReceive ?? [])]).to.deep.equal(['isOn']);
    });

    it('copies attributes instead of sharing them', () => {
        const raw = { id: 'a_1', deviceType: 'light', attributes: { isOn: true } };
        const device = parseDevice(raw);
        raw.attributes.isOn = false;
        expect(device?.attributes.isOn).to.equal(true);
    });
});

describe('objectId', () => {
    it('keeps valid hub IDs unchanged', () => {
        expect(objectId(ID.light)).to.equal(ID.light);
        expect(objectId('scene-0001')).to.equal('scene-0001');
    });

    it('replaces invalid characters and appends a stable hash', () => {
        const id = objectId('a.b c/ä');
        expect(id).to.match(/^a_b_c___[0-9a-f]{8}$/);
        expect(objectId('a.b c/ä')).to.equal(id);
    });

    it('keeps two raw IDs apart that sanitize to the same text', () => {
        expect(objectId('a.b')).to.not.equal(objectId('a b'));
        expect(objectId('a.b')).to.not.equal('a_b');
    });

    it('handles the empty string', () => {
        expect(objectId('')).to.match(/^_[0-9a-f]{8}$/);
    });

    it('never returns two IDs that differ only in case', () => {
        const raws = ['abc_1', 'ABC_1', 'Abc_1', 'aBc_1', 'İ', 'i', 'ẞ', 'ß'];
        const ids = raws.map(objectId);
        expect(new Set(ids.map(id => id.toLowerCase())).size).to.equal(raws.length);
        for (const id of ids) {
            expect(id).to.match(/^[a-z0-9_-]+$/);
        }
        expect(objectId('abc_1')).to.equal('abc_1');
        expect(objectId('ABC_1')).to.match(/^abc_1_[0-9a-f]{8}$/);
        expect(objectId('ABC_1')).to.equal(objectId('ABC_1'));
    });
});

describe('displayName', () => {
    it('prefers the custom name, then the model, then the ID', () => {
        const home = parseHome(HOME);
        expect(displayName(home.devices[1])).to.equal('Kitchen lamp');
        const unnamed = parseDevice({ id: 'u_1', deviceType: 'light', attributes: { model: 'TRADFRI bulb' } });
        expect(unnamed && displayName(unnamed)).to.equal('TRADFRI bulb');
        const bare = parseDevice({ id: 'u_2', deviceType: 'light' });
        expect(bare && displayName(bare)).to.equal('u_2');
    });
});

function device(id: string): HubDevice {
    const found = parseHome(HOME).devices.find(d => d.id === id);
    if (!found) {
        throw new Error(`fixture device ${id} missing`);
    }
    return found;
}

function defsByKey(id: string): Record<string, ioBroker.StateCommon> {
    return Object.fromEntries(stateDefs(device(id)).map(def => [def.key, def.common]));
}

describe('stateDefs', () => {
    it('creates writable light states with per-device colour temperature range', () => {
        const defs = defsByKey(ID.light);
        expect(Object.keys(defs)).to.deep.equal([
            'unreachable',
            'isOn',
            'lightLevel',
            'colorTemperature',
            'colorHue',
            'colorSaturation',
        ]);
        expect(defs.unreachable).to.deep.include({
            type: 'boolean',
            role: 'indicator.maintenance.unreach',
            write: false,
        });
        expect(defs.isOn).to.deep.include({ type: 'boolean', role: 'switch.light', read: true, write: true });
        expect(defs.lightLevel).to.deep.include({ role: 'level.dimmer', unit: '%', min: 1, max: 100, write: true });
        expect(defs.colorTemperature).to.deep.include({
            role: 'level.color.temperature',
            unit: 'K',
            min: 2202,
            max: 4000,
        });
        expect(defs.colorHue).to.deep.include({ role: 'level.color.hue', unit: '°', min: 0, max: 360 });
        expect(defs.colorSaturation).to.deep.include({ role: 'level.color.saturation', unit: '%', min: 0, max: 100 });
    });

    it('uses the read-only role when the device does not accept the attribute', () => {
        const raw = parseDevice({
            id: 'l_1',
            deviceType: 'light',
            attributes: { isOn: true, lightLevel: 10, colorHue: 5 },
            capabilities: { canReceive: [] },
        });
        const defs = Object.fromEntries(stateDefs(raw as HubDevice).map(d => [d.key, d.common]));
        expect(defs.isOn).to.deep.include({ role: 'sensor.light', write: false });
        expect(defs.lightLevel).to.deep.include({ role: 'value.dimmer', write: false });
        expect(defs.colorHue).to.deep.include({ role: 'value', write: false });
    });

    it('never makes a read-only attribute writable even if the hub accepts it', () => {
        const defs = defsByKey(ID.blinds);
        expect(defs.blindsCurrentLevel).to.deep.include({ role: 'value.blind', write: false });
        expect(defs.blindsState).to.deep.include({ type: 'string', role: 'text', write: false });
        expect(defs.blindsTargetLevel).to.deep.include({ role: 'level.blind', write: true, min: 0, max: 100 });
        expect(defs.batteryPercentage).to.deep.include({ role: 'value.battery', unit: '%' });
    });

    it('maps outlet switching, metering and settings', () => {
        const defs = defsByKey(ID.outlet);
        expect(defs.isOn).to.deep.include({ role: 'switch', write: true });
        expect(defs.lightLevel).to.equal(undefined);
        expect(defs.currentActivePower).to.deep.include({ role: 'value.power', unit: 'W' });
        expect(defs.currentVoltage).to.deep.include({ role: 'value.voltage', unit: 'V' });
        expect(defs.currentAmps).to.deep.include({ role: 'value.current', unit: 'A' });
        expect(defs.totalEnergyConsumed).to.deep.include({ role: 'value.energy', unit: 'kWh' });
        expect(defs.childLock).to.deep.include({ role: 'switch.enable', write: true });
        expect(defs.statusLight).to.deep.include({ role: 'switch.enable', write: true });
    });

    it('maps the air purifier fan mode as a number with states', () => {
        const defs = defsByKey(ID.purifier);
        expect(defs.fanMode).to.deep.include({ type: 'number', role: 'level.mode.fan', write: true, min: 0, max: 5 });
        expect(defs.fanMode.states).to.deep.equal({ 0: 'off', 1: 'auto', 2: 'low', 3: 'medium', 4: 'high', 5: 'on' });
        expect(defs.filterAlarmStatus).to.deep.include({ role: 'indicator.maintenance.filter' });
        expect(defs.filterLifetime).to.deep.include({ role: 'value', unit: 'min' });
        expect(defs.currentPM25).to.deep.include({ role: 'value.pm25', unit: 'µg/m³' });
        expect(defs.motorState).to.equal(undefined);
    });

    it('rounds the temperature to two decimals', () => {
        const read = (value: unknown): unknown =>
            stateValues('environmentSensor', { currentTemperature: value }).get('currentTemperature');
        const cases = [
            [21.48999977, 21.49],
            [21.5, 21.5],
            [21, 21],
            [0, 0],
            [-3.14159265, -3.14],
            [1e300, 1e300],
        ];
        for (const [raw, rounded] of cases) {
            expect(read(raw), String(raw)).to.equal(rounded);
        }
        for (const raw of [NaN, Infinity, null, undefined, '21.5', {}]) {
            expect(read(raw), `${typeof raw} ${JSON.stringify(raw)}`).to.equal(undefined);
        }
    });

    it('converts the illuminance from the logarithmic hub value to lux', () => {
        const read = (value: unknown): unknown => stateValues('lightSensor', { illuminance: value }).get('illuminance');
        const cases = [
            [0, 0], // too dark to measure
            [1, 1],
            [10001, 10],
            [21790, 151],
            [40001, 10000],
            [65534, 3575204],
        ];
        for (const [raw, lux] of cases) {
            expect(Math.round(read(raw) as number), String(raw)).to.be.closeTo(lux, lux / 1000);
        }
        for (const raw of [-1, 65535, 1e300, NaN, Infinity, null, undefined, '21790', {}]) {
            expect(read(raw), `${typeof raw} ${JSON.stringify(raw)}`).to.equal(undefined);
        }
    });

    it('maps the radiator thermostat', () => {
        const defs = defsByKey(ID.thermostat);
        expect(defs.thermostatLocalTemperature).to.deep.include({
            role: 'value.temperature',
            unit: '°C',
            write: false,
        });
        expect(defs.thermostatTemperatureSetPoint).to.deep.include({
            role: 'level.temperature',
            unit: '°C',
            write: true,
            min: 5,
            max: 35,
            step: 0.5,
        });
        expect(defs.thermostatKeypadLockout).to.deep.include({ type: 'boolean', role: 'switch.enable', write: true });
        expect(defs.windowOpen).to.deep.include({ type: 'boolean', role: 'sensor.window', write: false });
        expect(defs.thermostatCalibrationError).to.deep.include({ type: 'string', role: 'text', write: false });
        expect(defs.batteryPercentage).to.deep.include({ role: 'value.battery' });
        const thermostat = device(ID.thermostat);
        expect(Object.fromEntries(stateValues(thermostat.deviceType, thermostat.attributes))).to.deep.equal({
            thermostatLocalTemperature: 18.6,
            thermostatTemperatureSetPoint: 15,
            thermostatKeypadLockout: false,
            windowOpen: false,
            thermostatCalibrationError: 'noError',
            batteryPercentage: 50,
        });
    });

    it('reads every known keypad lockout and drops unknown ones', () => {
        const read = (value: unknown): unknown =>
            stateValues('thermostat', { thermostatKeypadLockout: value }).get('thermostatKeypadLockout');
        expect(read('noLockout')).to.equal(false);
        for (const level of [1, 2, 3, 4, 5]) {
            expect(read(`lockout${level}`)).to.equal(true);
        }
        for (const raw of ['lockout0', 'lockout6', '', 'xlockout1', null, undefined, true, 1, {}]) {
            expect(read(raw), JSON.stringify(raw)).to.equal(undefined);
        }
    });

    it('makes the display of an environment sensor switchable only when the hub accepts it', () => {
        const defs = (canReceive: string[], attributes: object): Record<string, ioBroker.StateCommon> => {
            const sensor = parseDevice({
                id: 'a_1',
                deviceType: 'environmentSensor',
                attributes,
                capabilities: { canReceive },
            }) as HubDevice;
            return Object.fromEntries(stateDefs(sensor).map(d => [d.key, d.common]));
        };
        expect(defs(['isOn'], { isOn: true }).isOn).to.deep.include({ role: 'switch.enable', write: true });
        expect(defs([], { isOn: true }).isOn).to.deep.include({ role: 'indicator', write: false });
        expect(defs(['isOn'], {}).isOn).to.equal(undefined);
    });

    it('maps sensors and never the Matter pairing secrets', () => {
        const env = defsByKey(ID.environment);
        expect(env.currentTemperature).to.deep.include({ role: 'value.temperature', unit: '°C' });
        expect(env.currentRH).to.deep.include({ role: 'value.humidity', unit: '%' });
        expect(env.currentCO2).to.deep.include({ role: 'value.co2', unit: 'ppm' });
        expect(env.vocIndex).to.deep.include({ role: 'value' });
        expect(env.setupCode).to.equal(undefined);
        expect(env.qrCode).to.equal(undefined);
        expect(defsByKey(ID.motion).isDetected).to.deep.include({ role: 'sensor.motion' });
        expect(defsByKey(ID.motion).isOn).to.equal(undefined);
        expect(defsByKey(ID.occupancy).isDetected).to.deep.include({ role: 'sensor.motion' });
        expect(defsByKey(ID.openClose).isOpen).to.deep.include({ role: 'sensor.window' });
        expect(defsByKey(ID.water).waterLeakDetected).to.deep.include({ role: 'sensor.alarm.flood' });
        expect(defsByKey(ID.lightSensor).illuminance).to.deep.include({ role: 'value.brightness', unit: 'lx' });
        expect(defsByKey(ID.electrical).currentActivePower).to.deep.include({ role: 'value.power' });
    });

    it('gives controllers battery and lastPress, the repeater only reachability', () => {
        const ctl = defsByKey(ID.controller);
        expect(Object.keys(ctl)).to.deep.equal(['unreachable', 'batteryPercentage', 'lastPress']);
        expect(ctl.lastPress).to.deep.include({ type: 'string', role: 'text', write: false });
        expect(CONTROLLER_TYPES).to.include('shortcutController');
        expect(Object.keys(defsByKey(ID.repeater))).to.deep.equal(['unreachable']);
        expect(Object.keys(defsByKey(ID.hub))).to.deep.equal(['unreachable']);
    });

    it('sets no undefined keys in common (they break the object check after JSON)', () => {
        for (const d of parseHome(HOME).devices) {
            for (const def of stateDefs(d)) {
                for (const [k, v] of Object.entries(def.common)) {
                    expect(v, `${d.id}.${def.key}.${k}`).to.not.equal(undefined);
                }
            }
        }
    });
});

describe('stateValues', () => {
    it('converts hub values to state values', () => {
        const light = device(ID.light);
        const values = stateValues(light.deviceType, light.attributes);
        expect(Object.fromEntries(values)).to.deep.equal({
            isOn: true,
            lightLevel: 80,
            colorTemperature: 2710,
            colorHue: 30,
            colorSaturation: 50,
        });
    });

    it('inverts blind levels and codes the fan mode', () => {
        const blinds = device(ID.blinds);
        const values = stateValues(blinds.deviceType, blinds.attributes);
        expect(values.get('blindsTargetLevel')).to.equal(85);
        expect(values.get('blindsCurrentLevel')).to.equal(10);
        expect(values.get('blindsState')).to.equal('down');
        expect(stateValues('airPurifier', { fanMode: 'high' }).get('fanMode')).to.equal(4);
    });

    it('drops values of the wrong type or unknown codes', () => {
        const values = stateValues('light', {
            isOn: 'yes',
            lightLevel: Number.NaN,
            colorHue: Infinity,
            colorSaturation: '0.5',
            colorTemperature: null,
        });
        expect(values.size).to.equal(0);
        expect(stateValues('airPurifier', { fanMode: 'turbo' }).size).to.equal(0);
        expect(stateValues('airPurifier', { fanMode: 3 }).size).to.equal(0);
    });

    it('converts only the attributes it is given (partial events)', () => {
        expect(Object.fromEntries(stateValues('outlet', { currentActivePower: 7 }))).to.deep.equal({
            currentActivePower: 7,
        });
    });

    it('ignores attributes of other device types and unknown attributes', () => {
        expect(stateValues('motionSensor', { isOn: true, lightLevel: 3, foo: 1 }).size).to.equal(0);
    });
});

describe('infoValues', () => {
    it('collects model, firmware, room, lastSeen, OTA status and uses null for missing', () => {
        expect(infoValues(device(ID.light))).to.deep.equal({
            model: 'TRADFRI bulb E27 CWS 806lm',
            firmwareVersion: '2.3.093',
            room: 'Kitchen',
            lastSeen: '2026-12-08T08:42:15.000Z',
            otaStatus: 'upToDate',
            serialNumber: 'ABC123',
        });
        expect(infoValues(device(ID.motion))).to.deep.include({ room: null, otaStatus: null });
        for (const serialNumber of [undefined, null, '', '  ', 7, {}]) {
            const parsed = { ...device(ID.motion), attributes: { serialNumber } };
            expect(infoValues(parsed).serialNumber, JSON.stringify(serialNumber)).to.equal(null);
        }
    });
});

describe('toCommand', () => {
    it('sends booleans and numbers within range unchanged', () => {
        expect(toCommand(device(ID.light), 'isOn', false)).to.deep.equal({
            ok: true,
            attributes: { isOn: false },
            unchanged: false,
        });
        expect(toCommand(device(ID.light), 'lightLevel', 40)).to.deep.equal({
            ok: true,
            attributes: { lightLevel: 40 },
            unchanged: false,
        });
        expect(toCommand(device(ID.light), 'lightLevel', 1).ok).to.equal(true);
        expect(toCommand(device(ID.light), 'lightLevel', 100).ok).to.equal(true);
    });

    it('bounds the rejected value in the warning', () => {
        const long = 'x'.repeat(200);
        const wrongType = toCommand(device(ID.light), 'lightLevel', long);
        const wrongBool = toCommand(device(ID.light), 'isOn', long);
        for (const result of [wrongType, wrongBool]) {
            expect(result.ok).to.equal(false);
            expect(result.warning!.length).to.be.lessThan(100);
            expect(result.warning).to.include('…');
        }
        expect(wrongType.warning).to.include('lightLevel');
        expect(wrongBool.warning).to.include('isOn');
        expect(toCommand(device(ID.light), 'lightLevel', 'abc').warning).to.equal(
            'lightLevel needs a number, got "abc"',
        );
    });

    it('clamps numbers outside the range and warns', () => {
        const low = toCommand(device(ID.light), 'lightLevel', 0);
        expect(low).to.deep.include({ ok: true, attributes: { lightLevel: 1 } });
        expect(low.warning).to.match(/outside 1–100/);
        expect(toCommand(device(ID.light), 'lightLevel', 101)).to.deep.include({ attributes: { lightLevel: 100 } });
        expect(toCommand(device(ID.light), 'lightLevel', -1)).to.deep.include({ attributes: { lightLevel: 1 } });
        expect(toCommand(device(ID.light), 'colorTemperature', 6500)).to.deep.include({
            attributes: { colorTemperature: 4000 },
        });
        expect(toCommand(device(ID.light), 'colorTemperature', 1000)).to.deep.include({
            attributes: { colorTemperature: 2202 },
        });
    });

    it('rejects wrong types without coercion', () => {
        const values: unknown[] = ['50', null, undefined, Number.NaN, Infinity, true, {}];
        for (const value of values) {
            const command = toCommand(device(ID.light), 'lightLevel', value);
            expect(command.ok, String(value)).to.equal(false);
        }
        expect(toCommand(device(ID.light), 'isOn', 1).ok).to.equal(false);
        expect(toCommand(device(ID.light), 'isOn', 'true').ok).to.equal(false);
    });

    it('converts saturation, blind direction and fan mode to hub values', () => {
        expect(toCommand(device(ID.light), 'colorSaturation', 25)).to.deep.include({
            attributes: { colorSaturation: 0.25 },
        });
        expect(toCommand(device(ID.blinds), 'blindsTargetLevel', 100)).to.deep.include({
            attributes: { blindsTargetLevel: 0 },
        });
        expect(toCommand(device(ID.blinds), 'blindsTargetLevel', 0)).to.deep.include({
            attributes: { blindsTargetLevel: 100 },
        });
        expect(toCommand(device(ID.purifier), 'fanMode', 4)).to.deep.include({ attributes: { fanMode: 'high' } });
    });

    it('sends thermostat commands within 5 to 35 °C in steps of 0.5', () => {
        const send = (value: unknown): unknown =>
            toCommand(device(ID.thermostat), 'thermostatTemperatureSetPoint', value);
        const cases = [
            [5, 5],
            [35, 35],
            [21.3, 21.5],
            [21.2, 21],
            [4.9, 5],
            [-1, 5],
            [35.1, 35],
        ];
        for (const [value, sent] of cases) {
            expect(send(value), String(value)).to.deep.include({
                ok: true,
                attributes: { thermostatTemperatureSetPoint: sent },
            });
        }
        for (const value of ['21', null, undefined, NaN, Infinity, true]) {
            expect(send(value), String(value)).to.deep.include({ ok: false });
        }
        expect(send(15)).to.deep.include({ unchanged: true });
        expect(toCommand(device(ID.thermostat), 'windowOpen', true)).to.deep.include({ ok: false });
    });

    it('locks and unlocks the thermostat keypad', () => {
        const send = (value: unknown): unknown => toCommand(device(ID.thermostat), 'thermostatKeypadLockout', value);
        expect(send(true)).to.deep.include({ attributes: { thermostatKeypadLockout: 'lockout1' }, unchanged: false });
        expect(send(false)).to.deep.include({ attributes: { thermostatKeypadLockout: 'noLockout' }, unchanged: true });
        expect(send('lockout1')).to.deep.include({ ok: false });
    });

    it('accepts only defined integer fan codes', () => {
        expect(toCommand(device(ID.purifier), 'fanMode', 2.5).ok).to.equal(false);
        expect(toCommand(device(ID.purifier), 'fanMode', 6).ok).to.equal(false);
        expect(toCommand(device(ID.purifier), 'fanMode', -1).ok).to.equal(false);
    });

    it('refuses attributes the device does not accept or that are read-only', () => {
        expect(toCommand(device(ID.environment), 'currentCO2', 400)).to.deep.include({ ok: false });
        expect(toCommand(device(ID.blinds), 'blindsCurrentLevel', 50)).to.deep.include({ ok: false });
        expect(toCommand(device(ID.motion), 'isOn', true)).to.deep.include({ ok: false });
        expect(toCommand(device(ID.light), 'nonsense', 1)).to.deep.include({ ok: false });
    });

    it('marks a command that matches the last hub value as unchanged', () => {
        expect(toCommand(device(ID.light), 'lightLevel', 80)).to.deep.include({ unchanged: true });
        expect(toCommand(device(ID.light), 'isOn', true)).to.deep.include({ unchanged: true });
        expect(toCommand(device(ID.blinds), 'blindsTargetLevel', 85)).to.deep.include({ unchanged: true });
        expect(toCommand(device(ID.purifier), 'fanMode', 1)).to.deep.include({ unchanged: true });
    });
});

const envelope = {
    id: 'e1',
    time: '2026-12-08T09:00:00.000Z',
    specversion: '1.1.0',
    source: 'urn:com:ikea:homesmart:iotc:zigbee',
};

describe('planDeletion', () => {
    const base = 'dirigera.0.devices.x_1';
    const child = { id: `${base}.isOn`, value: { common: {} } };

    it('deletes the device object last, so an aborted deletion can be repeated', () => {
        const rows = [{ id: `${base}.info`, value: null }, child];
        expect(planDeletion(base, { common: {} }, rows)).to.deep.equal({ ids: [`${base}.info`, `${base}.isOn`, base] });
        expect(planDeletion(base, {}, [])).to.deep.equal({ ids: [base] });
    });

    it('deletes nothing when the device or one of its objects is protected', () => {
        const locked = { common: { dontDelete: true } };
        expect(planDeletion(base, locked, [child])).to.deep.equal({ protectedId: base });
        expect(planDeletion(base, { common: {} }, [child, { id: `${base}.info`, value: locked }])).to.deep.equal({
            protectedId: `${base}.info`,
        });
    });
});

describe('parseEvent', () => {
    it('reads a device state change with partial attributes', () => {
        const event = parseEvent({
            ...envelope,
            type: 'deviceStateChanged',
            data: {
                id: ID.light,
                type: 'light',
                deviceType: 'light',
                lastSeen: '2026-12-08T09:00:00.000Z',
                isReachable: true,
                attributes: { lightLevel: 40 },
            },
        });
        expect(event).to.deep.equal({
            kind: 'device',
            change: {
                id: ID.light,
                attributes: { lightLevel: 40 },
                isReachable: true,
                lastSeen: '2026-12-08T09:00:00.000Z',
            },
        });
    });

    it('reads a room change inside a device event', () => {
        const event = parseEvent({
            ...envelope,
            type: 'deviceStateChanged',
            data: { id: ID.light, room: { id: 'r', name: 'Office' } },
        });
        expect(event).to.deep.equal({ kind: 'device', change: { id: ID.light, attributes: {}, room: 'Office' } });
    });

    it('reads remote presses and rejects unknown patterns', () => {
        expect(
            parseEvent({
                ...envelope,
                type: 'remotePressEvent',
                data: { id: ID.controller, clickPattern: 'doublePress' },
            }),
        ).to.deep.equal({
            kind: 'press',
            id: ID.controller,
            pattern: 'doublePress',
        });
        expect(
            parseEvent({
                ...envelope,
                type: 'remotePressEvent',
                data: { id: ID.controller, clickPattern: 'triplePress' },
            }),
        ).to.deep.equal({ kind: 'other' });
    });

    it('asks for a reload on structural changes', () => {
        for (const type of [
            'deviceAdded',
            'deviceConfigurationChanged',
            'sceneCreated',
            'sceneUpdated',
            'sceneDeleted',
            'roomCreated',
            'roomUpdated',
            'roomDeleted',
        ]) {
            expect(parseEvent({ ...envelope, type, data: { id: 'x' } }), type).to.deep.equal({ kind: 'reload' });
        }
    });

    it('names the removed device in either known format, and only a usable ID', () => {
        const type = 'deviceRemoved';
        for (const raw of [{ data: { id: 'x_1' } }, { removedDeviceId: { id: 'x_1', type: 'light' } }]) {
            expect(parseEvent({ ...envelope, type, ...raw })).to.deep.equal({ kind: 'reload', removed: 'x_1' });
        }
        for (const raw of [{}, { data: null }, { data: 'x_1' }, { data: { id: '' } }, { removedDeviceId: { id: 7 } }]) {
            expect(parseEvent({ ...envelope, type, ...raw }), JSON.stringify(raw)).to.deep.equal({ kind: 'reload' });
        }
    });

    it('treats pong, unknown and malformed messages as other', () => {
        for (const raw of [
            { ...envelope, type: 'pong', data: null },
            { ...envelope, type: 'musicUpdated', data: {} },
            { type: 'deviceStateChanged', data: { attributes: {} } },
            { type: 42 },
            'text',
            null,
        ]) {
            expect(parseEvent(raw)).to.deep.equal({ kind: 'other' });
        }
    });
});

describe('applyChange', () => {
    it('merges attributes and updates name, reachability, room and lastSeen', () => {
        const before = device(ID.light);
        const after = applyChange(before, {
            id: ID.light,
            attributes: { lightLevel: 10, customName: 'Desk lamp' },
            isReachable: false,
            room: 'Office',
            lastSeen: '2026-12-08T10:00:00.000Z',
        });
        expect(after.attributes.lightLevel).to.equal(10);
        expect(after.attributes.isOn).to.equal(true);
        expect(after).to.deep.include({
            customName: 'Desk lamp',
            isReachable: false,
            room: 'Office',
            lastSeen: '2026-12-08T10:00:00.000Z',
        });
        expect(before.attributes.lightLevel).to.equal(80);
    });

    it('keeps fields the change does not carry', () => {
        const before = device(ID.light);
        const after = applyChange(before, { id: ID.light, attributes: {} });
        expect(after).to.deep.include({ customName: 'Kitchen lamp', isReachable: true, room: 'Kitchen' });
    });
});

describe('blinds stop button', () => {
    it('exists only when the blinds accept blindsState', () => {
        expect(defsByKey(ID.blinds).stop).to.deep.equal({
            name: 'Stop',
            type: 'boolean',
            role: 'button.stop.blind',
            read: false,
            write: true,
        });
        const blinds = device(ID.blinds);
        const noStop: HubDevice = { ...blinds, canReceive: new Set(['blindsTargetLevel']) };
        expect(stateDefs(noStop).map(def => def.key)).to.not.include('stop');
        expect(defsByKey(ID.light).stop).to.equal(undefined);
    });

    it('sends blindsState stopped for true and refuses anything else', () => {
        const blinds = device(ID.blinds);
        expect(toCommand(blinds, 'stop', true)).to.deep.equal({
            ok: true,
            attributes: { blindsState: 'stopped' },
            unchanged: false,
        });
        for (const value of [false, 1, 'true', null]) {
            expect(toCommand(blinds, 'stop', value).ok, String(value)).to.equal(false);
        }
        expect(toCommand({ ...blinds, canReceive: new Set() }, 'stop', true).ok).to.equal(false);
        expect(toCommand(device(ID.light), 'stop', true).ok).to.equal(false);
    });

    it('still refuses writing the movement state itself', () => {
        expect(toCommand(device(ID.blinds), 'blindsState', 'up').ok).to.equal(false);
    });
});

describe('integer steps and ranges', () => {
    it('declares step 1 for brightness, colour temperature and blind position', () => {
        expect(defsByKey(ID.light).lightLevel.step).to.equal(1);
        expect(defsByKey(ID.light).colorTemperature.step).to.equal(1);
        expect(defsByKey(ID.blinds).blindsTargetLevel.step).to.equal(1);
        expect(defsByKey(ID.light).colorHue.step).to.equal(undefined);
    });

    it('rounds fractions and still respects the range', () => {
        const light = device(ID.light);
        expect(toCommand(light, 'lightLevel', 40.5)).to.deep.include({ attributes: { lightLevel: 41 } });
        expect(toCommand(light, 'lightLevel', 40.4)).to.deep.include({ attributes: { lightLevel: 40 } });
        expect(toCommand(light, 'lightLevel', 0.6)).to.deep.include({ attributes: { lightLevel: 1 } });
        expect(toCommand(light, 'lightLevel', 100.4)).to.deep.include({ attributes: { lightLevel: 100 } });
        expect(toCommand(light, 'colorTemperature', 2202.4)).to.deep.include({
            attributes: { colorTemperature: 2202 },
        });
        expect(toCommand(device(ID.blinds), 'blindsTargetLevel', 49.6)).to.deep.include({
            attributes: { blindsTargetLevel: 50 },
        });
    });

    it('clamps colour temperature to a fallback range when the light reports none', () => {
        const light = device(ID.light);
        const bare: HubDevice = {
            ...light,
            attributes: { ...light.attributes, colorTemperatureMin: undefined, colorTemperatureMax: 'x' },
        };
        const [min, max] = COLOR_TEMPERATURE_FALLBACK;
        expect(toCommand(bare, 'colorTemperature', -5)).to.deep.include({ attributes: { colorTemperature: min } });
        expect(toCommand(bare, 'colorTemperature', 1e9)).to.deep.include({ attributes: { colorTemperature: max } });
        expect(toCommand(bare, 'colorTemperature', 3000)).to.deep.include({ attributes: { colorTemperature: 3000 } });
        expect(Object.fromEntries(stateDefs(bare).map(d => [d.key, d.common])).colorTemperature).to.deep.include({
            min,
            max,
        });
    });
});

describe('names from the hub', () => {
    it('replaces control characters and cuts long names', () => {
        expect(cleanName('Kitchen\nlamp\u0000')).to.equal('Kitchen lamp ');
        expect(cleanName('x'.repeat(500))).to.have.length(100);
        expect(cleanName(42)).to.equal('');
    });

    it('cleans device, room and scene names and names from events', () => {
        const home = parseHome({
            devices: [
                {
                    id: 'd_1',
                    deviceType: 'light',
                    attributes: { customName: 'Lamp\r\nINFO: fake line' },
                    room: { name: 'Room\n' },
                },
            ],
            scenes: [{ id: 's_1', info: { name: 'Scene\u001b[31m' } }],
        });
        expect(home.devices[0].customName).to.equal('Lamp  INFO: fake line');
        expect(home.devices[0].room).to.equal('Room ');
        expect(home.scenes[0].name).to.equal('Scene [31m');
        const changed = applyChange(home.devices[0], {
            id: 'd_1',
            attributes: { customName: 'New\nname' },
            room: 'R\t',
        });
        expect(changed.customName).to.equal('New name');
        expect(changed.room).to.equal('R ');
        expect(displayName({ ...home.devices[0], customName: '', attributes: { model: 'M\n' } })).to.equal('M ');
    });
});
