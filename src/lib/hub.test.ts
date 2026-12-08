import 'chai-as-promised';
import { expect } from 'chai';
import * as https from 'node:https';
import { generate } from 'selfsigned';
import * as sinon from 'sinon';

import {
    BACKOFF_MAX_MS,
    BACKOFF_MIN_MS,
    CommandQueue,
    httpStatus,
    ipFromMdnsResponse,
    isAuthError,
    loadClient,
    nextBackoff,
    parseHost,
    withDeadline,
    type Timers,
} from './hub';

describe('withDeadline', () => {
    let clock: sinon.SinonFakeTimers;
    let timers: Timers;
    beforeEach(() => {
        clock = sinon.useFakeTimers();
        timers = { set: (fn, ms) => clock.setTimeout(fn, ms), clear: handle => clock.clearTimeout(handle as number) };
    });
    afterEach(() => clock.restore());

    it('returns the result in time', async () => {
        expect(await withDeadline(Promise.resolve(7), 1000, 'x', timers)).to.equal(7);
        expect(clock.countTimers()).to.equal(0);
    });

    it('rejects with a message after the deadline', async () => {
        const pending = withDeadline(new Promise(() => undefined), 10_000, 'Reading the hub', timers);
        const check = expect(pending).to.be.rejectedWith('Reading the hub timed out after 10 s');
        await clock.tickAsync(10_000);
        await check;
    });

    it('swallows a rejection that arrives after the deadline', async () => {
        let fail: (e: Error) => void = () => undefined;
        const late = new Promise<never>((_, reject) => {
            fail = reject;
        });
        const pending = withDeadline(late, 100, 'x', timers);
        const check = expect(pending).to.be.rejectedWith('x timed out');
        await clock.tickAsync(100);
        await check;
        fail(new Error('late'));
        await clock.tickAsync(0);
        // mocha.setup.js turns an unhandled rejection into a failure; reaching here is the assertion.
    });

    it('passes the original error through', async () => {
        await expect(withDeadline(Promise.reject(new Error('boom')), 100, 'x', timers)).to.be.rejectedWith('boom');
    });
});

describe('nextBackoff', () => {
    it('starts at 30 s, doubles and caps at 5 min', () => {
        expect(nextBackoff(undefined)).to.equal(BACKOFF_MIN_MS);
        expect(nextBackoff(30_000)).to.equal(60_000);
        expect(nextBackoff(120_000)).to.equal(240_000);
        expect(nextBackoff(240_000)).to.equal(BACKOFF_MAX_MS);
        expect(nextBackoff(BACKOFF_MAX_MS)).to.equal(BACKOFF_MAX_MS);
    });

    it('recovers from nonsense input', () => {
        expect(nextBackoff(Number.NaN)).to.equal(BACKOFF_MIN_MS);
        expect(nextBackoff(-5)).to.equal(BACKOFF_MIN_MS);
        expect(nextBackoff(Infinity)).to.equal(BACKOFF_MIN_MS);
    });
});

describe('parseHost', () => {
    it('accepts IPv4 addresses and host names, trimmed', () => {
        expect(parseHost('192.168.1.50')).to.equal('192.168.1.50');
        expect(parseHost(' 10.0.0.1 ')).to.equal('10.0.0.1');
        expect(parseHost('gw2-abc.local')).to.equal('gw2-abc.local');
        expect(parseHost('dirigera')).to.equal('dirigera');
        expect(parseHost('[fd00::1]')).to.equal('[fd00::1]');
    });

    it('rejects everything else', () => {
        for (const raw of [
            '',
            '   ',
            '256.1.1.1',
            '1.2.3',
            'http://1.2.3.4',
            'a b',
            'host:8443',
            '-bad.local',
            'x'.repeat(254),
            42,
            null,
            undefined,
            {},
        ]) {
            expect(parseHost(raw), JSON.stringify(raw)).to.equal(undefined);
        }
    });
});

describe('isAuthError', () => {
    it('recognizes HTTP 401 and 403 from got', () => {
        expect(isAuthError({ response: { statusCode: 401 } })).to.equal(true);
        expect(isAuthError({ response: { statusCode: 403 } })).to.equal(true);
    });

    it('treats everything else as not an auth error', () => {
        for (const error of [
            { response: { statusCode: 500 } },
            { response: {} },
            new Error('ECONNREFUSED'),
            null,
            'x',
        ]) {
            expect(isAuthError(error)).to.equal(false);
        }
    });
});

describe('httpStatus', () => {
    it('reads the status code of an HTTP answer', () => {
        expect(httpStatus({ response: { statusCode: 400 } })).to.equal(400);
        expect(httpStatus({ response: { statusCode: 401 } })).to.equal(401);
        expect(httpStatus({ response: { statusCode: 503 } })).to.equal(503);
    });

    it('is undefined without an HTTP answer', () => {
        for (const error of [
            { response: {} },
            { response: { statusCode: '400' } },
            new Error('ECONNREFUSED'),
            null,
            'x',
            7,
        ]) {
            expect(httpStatus(error)).to.equal(undefined);
        }
    });
});

describe('CommandQueue', () => {
    function deferred(): { promise: Promise<void>; resolve: () => void } {
        let resolve: () => void = () => undefined;
        const promise = new Promise<void>(r => {
            resolve = r;
        });
        return { promise, resolve };
    }

    it('sends one at a time and replaces a queued value for the same attribute', async () => {
        const sent: unknown[] = [];
        const gate = deferred();
        const queue = new CommandQueue(
            async (id, attributes) => {
                sent.push([id, attributes]);
                if (sent.length === 1) {
                    await gate.promise;
                }
            },
            () => undefined,
        );
        queue.push('d1', 'lightLevel', { lightLevel: 10 });
        queue.push('d1', 'lightLevel', { lightLevel: 20 });
        queue.push('d1', 'lightLevel', { lightLevel: 30 });
        queue.push('d1', 'isOn', { isOn: true });
        expect(queue.size).to.equal(2);
        gate.resolve();
        await queue.idle();
        expect(sent).to.deep.equal([
            ['d1', { lightLevel: 10 }],
            ['d1', { lightLevel: 30 }],
            ['d1', { isOn: true }],
        ]);
    });

    it('reports a failed send and goes on', async () => {
        const errors: string[] = [];
        const sent: string[] = [];
        const queue = new CommandQueue(
            id => {
                if (id === 'bad') {
                    return Promise.reject(new Error('nope'));
                }
                sent.push(id);
                return Promise.resolve();
            },
            (error, id) => errors.push(`${id}:${(error as Error).message}`),
        );
        queue.push('bad', 'isOn', { isOn: true });
        queue.push('good', 'isOn', { isOn: true });
        await queue.idle();
        expect(errors).to.deep.equal(['bad:nope']);
        expect(sent).to.deep.equal(['good']);
    });

    it('keeps sending after the error callback throws', async () => {
        const sent: string[] = [];
        const queue = new CommandQueue(
            id => {
                if (id === 'bad') {
                    return Promise.reject(new Error('nope'));
                }
                sent.push(id);
                return Promise.resolve();
            },
            () => {
                throw new Error('callback');
            },
        );
        queue.push('bad', 'isOn', { isOn: true });
        await queue.idle();
        queue.push('good', 'isOn', { isOn: true });
        await queue.idle();
        expect(sent).to.deep.equal(['good']);
    });

    it('has() is true while pending and while in flight, false once done or stopped', async () => {
        const gate = deferred();
        const queue = new CommandQueue(
            () => gate.promise,
            () => undefined,
        );
        queue.push('d1', 'a', { a: 1 });
        queue.push('d1', 'b', { b: 1 });
        expect(queue.has('d1', 'a')).to.equal(true); // in flight
        expect(queue.has('d1', 'b')).to.equal(true); // pending
        expect(queue.has('d1', 'c')).to.equal(false);
        expect(queue.has('d2', 'a')).to.equal(false);
        gate.resolve();
        await queue.idle();
        expect(queue.has('d1', 'a')).to.equal(false);
        expect(queue.has('d1', 'b')).to.equal(false);
        const blocked = deferred();
        const stopping = new CommandQueue(
            () => blocked.promise,
            () => undefined,
        );
        stopping.push('d1', 'a', { a: 1 });
        stopping.push('d1', 'b', { b: 1 });
        stopping.stop();
        expect(stopping.has('d1', 'b')).to.equal(false);
        blocked.resolve();
        await stopping.idle();
        expect(stopping.has('d1', 'a')).to.equal(false);
    });

    it('drops everything after stop', async () => {
        const sent: string[] = [];
        const queue = new CommandQueue(
            id => {
                sent.push(id);
                return Promise.resolve();
            },
            () => undefined,
        );
        queue.stop();
        queue.push('d1', 'isOn', { isOn: true });
        await queue.idle();
        expect(sent).to.deep.equal([]);
        expect(queue.size).to.equal(0);
    });
});

describe('ipFromMdnsResponse', () => {
    const ptr = { name: '_ihsp._tcp.local', type: 'PTR', data: 'gw2-0123._ihsp._tcp.local' };

    it('returns the IPv4 address of a DIRIGERA answer', () => {
        expect(
            ipFromMdnsResponse({
                answers: [ptr],
                additionals: [{ name: 'gw2-0123.local', type: 'A', data: '192.168.1.50' }],
            }),
        ).to.equal('192.168.1.50');
        expect(
            ipFromMdnsResponse({ answers: [ptr, { name: 'gw2-0123.local', type: 'A', data: '10.0.0.9' }] }),
        ).to.equal('10.0.0.9');
    });

    it('falls back to a routable IPv6 address in brackets', () => {
        expect(
            ipFromMdnsResponse({
                answers: [ptr, { type: 'AAAA', data: 'fe80::1' }, { type: 'AAAA', data: 'fd00::5' }],
            }),
        ).to.equal('[fd00::5]');
    });

    it('ignores answers of other services and unusable addresses', () => {
        expect(
            ipFromMdnsResponse({
                answers: [
                    { name: '_googlecast._tcp.local', type: 'PTR', data: 'tv._googlecast._tcp.local' },
                    { type: 'A', data: '192.168.1.7' },
                ],
            }),
        ).to.equal(undefined);
        expect(
            ipFromMdnsResponse({ answers: [ptr, { type: 'AAAA', data: 'fe80::1' }, { type: 'AAAA', data: '::1' }] }),
        ).to.equal(undefined);
        expect(ipFromMdnsResponse({ answers: [ptr, { type: 'A', data: 'not-an-ip' }] })).to.equal(undefined);
    });

    it('tolerates malformed responses', () => {
        for (const raw of [null, {}, { answers: 'x' }, { answers: [null, 3] }]) {
            expect(ipFromMdnsResponse(raw)).to.equal(undefined);
        }
    });
});

describe('loadClient', () => {
    // A hub on 127.0.0.1:8443 whose certificate is self-signed, not issued by the IKEA CA.
    let server: https.Server;
    const before_ = process.env.DIRIGERA_TEST_INSECURE_TLS;
    before(async () => {
        const pems = await generate([{ name: 'commonName', value: '127.0.0.1' }], {
            keySize: 2048,
            algorithm: 'sha256',
        });
        server = https.createServer({ key: pems.private, cert: pems.cert }, (_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{}');
        });
        await new Promise<void>(resolve => server.listen(8443, '127.0.0.1', resolve));
    });
    after(async () => {
        if (before_ === undefined) {
            delete process.env.DIRIGERA_TEST_INSECURE_TLS;
        } else {
            process.env.DIRIGERA_TEST_INSECURE_TLS = before_;
        }
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    // The former test switch must not weaken the check any more, whatever its value.
    for (const value of [undefined, '1', 'true', '0', '']) {
        it(`refuses a hub certificate the IKEA CA did not issue (DIRIGERA_TEST_INSECURE_TLS=${JSON.stringify(value)})`, async () => {
            if (value === undefined) {
                delete process.env.DIRIGERA_TEST_INSECURE_TLS;
            } else {
                process.env.DIRIGERA_TEST_INSECURE_TLS = value;
            }
            const client = await loadClient('127.0.0.1', 'token');
            await expect(client.home()).to.be.rejectedWith(/certificate/i);
        });
    }
});
