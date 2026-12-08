import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { displayName, objectId, parseDevice, parseHome } from './mapping';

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
