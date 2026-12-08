import { expect } from 'chai';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseHost } from './hub';

describe('jsonConfig host validator', () => {
    const config = JSON.parse(fs.readFileSync(path.join(__dirname, '../../admin/jsonConfig.json'), 'utf8'));
    // Admin uses a validator that contains "return" as is.
    const validator = new Function('data', config.items.host.validator as string) as (data: {
        host: string;
    }) => boolean;

    it('agrees with parseHost on valid and invalid hosts', () => {
        for (const host of [
            '192.168.1.50',
            ' 10.0.0.1 ',
            'gw2-abc.local',
            'dirigera',
            '[fd00::1]',
            '[::1]',
            '[fe80::1]',
            '',
            '   ',
            '256.1.1.1',
            '999.1.1.1',
            '1.2.3',
            'http://1.2.3.4',
            'http://x',
            'a b',
            'a/b',
            'host:8443',
            '-bad.local',
            'x'.repeat(254),
        ]) {
            expect(validator({ host }), JSON.stringify(host)).to.equal(parseHost(host) !== undefined);
        }
    });
});
