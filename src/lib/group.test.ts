import { expect } from 'chai';

import { groupDevices, groupInfo, groupName, groupReachable, groupValues, layout, type DeviceGroup } from './group';
import { parseDevice, type HubDevice } from './mapping';

function device(id: string, deviceType: string, attributes: Record<string, unknown>, more = {}): HubDevice {
    const parsed = parseDevice({ id, deviceType, isReachable: true, attributes, ...more });
    if (!parsed) {
        throw new Error('bad test device');
    }
    return parsed;
}

function one(...devices: HubDevice[]): DeviceGroup {
    const groups = groupDevices(devices);
    expect(groups).to.have.length(1);
    return groups[0];
}

const paths = (group: DeviceGroup): string[] => layout(group).slots.map(slot => slot.path);
const rel = { relationId: 'rel' };
const plug = (): DeviceGroup =>
    one(
        device(
            'rel_2',
            'electricalSensor',
            { model: 'GRILLPLATS', currentActivePower: 5, totalEnergyConsumed: 1 },
            rel,
        ),
        device('rel_1', 'outlet', { model: 'GRILLPLATS', customName: 'Washer', isOn: true }, rel),
    );
const remote = (): DeviceGroup =>
    one(
        device(
            'rel_1',
            'shortcutController',
            { customName: 'Remote', switchLabel: 'Shortcut 1', batteryPercentage: 80 },
            rel,
        ),
        device('rel_2', 'shortcutController', { batteryPercentage: 70 }, rel),
    );

describe('groupDevices', () => {
    it('joins devices by relation ID and orders the parts by number', () => {
        const group = one(
            device('rel_10', 'light', {}, rel),
            device('rel_9', 'light', {}, rel),
            device('rel_3', 'light', {}, rel),
        );
        expect(group.id).to.equal('rel');
        expect(group.members.map(m => m.id)).to.deep.equal(['rel_3', 'rel_9', 'rel_10']);
    });

    it('uses the relation ID for a single part too, and the own ID without a usable one', () => {
        expect(one(device('rel_1', 'light', {}, rel)).id).to.equal('rel');
        for (const relationId of [undefined, null, '', 7, {}]) {
            expect(one(device('a_1', 'light', {}, { relationId })).id, JSON.stringify(relationId)).to.equal('a_1');
        }
    });

    it('keeps devices without a relation ID apart, also when their IDs look related', () => {
        expect(groupDevices([device('a_1', 'light', {}), device('a_2', 'light', {})])).to.have.length(2);
        expect(groupDevices([])).to.deep.equal([]);
    });
});

describe('layout', () => {
    it('puts the states of an outlet and its energy meter directly below the device', () => {
        const { slots, parts } = layout(plug());
        expect(slots.map(s => [s.path, s.member.id])).to.deep.equal([
            ['isOn', 'rel_1'],
            ['currentActivePower', 'rel_2'],
            ['totalEnergyConsumed', 'rel_2'],
        ]);
        expect(parts.size).to.equal(0);
    });

    it('joins two parts of the same device type with different values', () => {
        const group = one(
            device('rel_1', 'environmentSensor', { currentTemperature: 21 }, rel),
            device('rel_2', 'environmentSensor', { currentRH: 40 }, rel),
        );
        expect(paths(group)).to.deep.equal(['currentTemperature', 'currentRH']);
    });

    it('separates a state that several parts have, but keeps one battery', () => {
        const { slots, parts, split } = layout(remote());
        expect(slots.map(s => s.path)).to.deep.equal(['batteryPercentage', 'part1.lastPress', 'part2.lastPress']);
        expect([...parts]).to.deep.equal([
            ['part1', 'Shortcut 1'],
            ['part2', 'Part 2'],
        ]);
        expect([...split]).to.deep.equal(['lastPress']);
    });

    it('makes a valid ID segment from any part ID', () => {
        const group = one(
            device('rel_3', 'genericSwitch', {}, rel),
            device('rel_A.b', 'genericSwitch', {}, rel),
            device('other', 'genericSwitch', {}, rel),
        );
        const got = paths(group);
        expect(new Set(got).size).to.equal(3);
        expect(got).to.include.members(['part3.lastPress', 'partother.lastPress']);
        for (const path of got) {
            expect(path).to.match(/^part[a-z0-9_-]+\.lastPress$/);
        }
    });
});

describe('group values', () => {
    it('takes the name from the part that has one, then the model, then the ID', () => {
        expect(groupName(plug())).to.equal('Washer');
        expect(groupName(one(device('rel_1', 'light', { model: 'Bulb' }, rel)))).to.equal('Bulb');
        expect(groupName(one(device('rel_1', 'light', {}, rel)))).to.equal('rel_1');
    });

    it('is unreachable only when the hub reaches no part', () => {
        const off = { ...rel, isReachable: false };
        expect(groupReachable(one(device('rel_1', 'light', {}, off), device('rel_2', 'light', {}, rel)))).to.equal(
            true,
        );
        expect(groupReachable(one(device('rel_1', 'light', {}, off), device('rel_2', 'light', {}, off)))).to.equal(
            false,
        );
    });

    it('fills missing information from the other parts and takes the latest time', () => {
        const group = one(
            device('rel_1', 'light', { model: 'A' }, { ...rel, lastSeen: '2026-12-01T00:00:00.000Z' }),
            device(
                'rel_2',
                'light',
                { model: 'B' },
                { ...rel, lastSeen: '2026-12-02T00:00:00.000Z', room: { name: 'Hall' } },
            ),
        );
        expect(groupInfo(group)).to.deep.equal({
            model: 'A',
            firmwareVersion: null,
            room: 'Hall',
            lastSeen: '2026-12-02T00:00:00.000Z',
            otaStatus: null,
        });
    });

    it('returns all values, or only those of an event', () => {
        expect(Object.fromEntries(groupValues(plug()))).to.deep.equal({
            isOn: true,
            currentActivePower: 5,
            totalEnergyConsumed: 1,
        });
        const event = { id: 'rel_2', attributes: { currentActivePower: 9, totalEnergyConsumed: 'x', isOn: false } };
        expect(Object.fromEntries(groupValues(plug(), event))).to.deep.equal({ currentActivePower: 9 });
        expect(groupValues(plug(), { id: 'nope', attributes: { isOn: false } }).size).to.equal(0);
    });

    it('ignores the battery value of the other parts', () => {
        expect(groupValues(remote()).get('batteryPercentage')).to.equal(80);
        expect(groupValues(remote(), { id: 'rel_2', attributes: { batteryPercentage: 5 } }).size).to.equal(0);
    });
});
