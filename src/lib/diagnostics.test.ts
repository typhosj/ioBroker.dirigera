import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { sanitizeHome } from './diagnostics';

const HOME: unknown = JSON.parse(readFileSync(join(__dirname, '../../test/fixtures/home.json'), 'utf8'));

const SECRETS = [
    'Our home hub',
    'Kitchen lamp',
    'Kitchen',
    'Bedroom',
    'Coffee machine',
    'Front door',
    'Movie night',
    'Living room lamps',
    'Alice Example',
    'alice@example.org',
    'Morning mix',
    '34970112332',
    'MT:Y.K9042C00KA0648G00',
    'ABC123',
    'HUBSERIAL123',
    '52.123456',
    '13.654321',
];
const FORBIDDEN_KEYS = [
    'setupCode',
    'qrCode',
    'serialNumber',
    'users',
    'user',
    'email',
    'coordinates',
    'nextSunSet',
    'nextSunRise',
    'music',
];

function keysOf(value: unknown, out = new Set<string>()): Set<string> {
    if (Array.isArray(value)) {
        value.forEach(v => keysOf(v, out));
    } else if (typeof value === 'object' && value !== null) {
        for (const [k, v] of Object.entries(value)) {
            out.add(k);
            keysOf(v, out);
        }
    }
    return out;
}

describe('sanitizeHome', () => {
    const clean = sanitizeHome(HOME);
    const text = JSON.stringify(clean);

    it('leaves no personal text and no secret anywhere', () => {
        for (const secret of SECRETS) {
            expect(text, secret).to.not.include(secret);
        }
    });

    it('drops every forbidden key at every depth', () => {
        const keys = keysOf(clean);
        for (const key of FORBIDDEN_KEYS) {
            expect(keys.has(key), key).to.equal(false);
        }
    });

    it('replaces names with consistent aliases', () => {
        const home = clean as {
            devices: { deviceType: string; attributes: { customName: string }; room?: { name: string } }[];
            rooms: { name: string }[];
            scenes: { info: { name: string } }[];
        };
        expect(home.devices[0].attributes.customName).to.equal('light-1');
        expect(home.devices[1].attributes.customName).to.equal('outlet-1');
        expect(home.devices[0].room?.name).to.equal('room-1');
        expect(home.devices[1].room?.name).to.equal('room-1');
        expect(home.rooms.map(r => r.name)).to.deep.equal(['room-1', 'room-2']);
        expect(home.scenes[0].info.name).to.equal('scene-1');
    });

    it('keeps IDs, models, firmware, attributes and capabilities', () => {
        expect(text).to.include('0b1e8c3a-1111-4c1d-9e2f-000000000001_1');
        expect(text).to.include('TRADFRI bulb E27 CWS 806lm');
        expect(text).to.include('2.3.093');
        expect(text).to.include('"colorTemperatureMin":4000');
        expect(text).to.include('"canReceive"');
    });

    it('does not change its input', () => {
        expect(JSON.stringify(HOME)).to.include('Kitchen lamp');
    });

    it('passes scalars and empty input through', () => {
        expect(sanitizeHome(null)).to.equal(null);
        expect(sanitizeHome(5)).to.equal(5);
        expect(sanitizeHome([])).to.deep.equal([]);
    });
});
