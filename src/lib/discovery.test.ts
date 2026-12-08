import 'chai-as-promised';
import { expect } from 'chai';
import { EventEmitter } from 'node:events';
import * as sinon from 'sinon';

import type * as HubModule from './hub';

interface FakeServer extends EventEmitter {
    query: sinon.SinonSpy;
    initServer: sinon.SinonStub;
    destroy: sinon.SinonSpy;
}

// Replace mdns-server before ./hub loads it, so no UDP socket is opened.
const mdnsPath = require.resolve('mdns-server');
let server: FakeServer;
const original = require.cache[mdnsPath];
require.cache[mdnsPath] = {
    id: mdnsPath,
    filename: mdnsPath,
    loaded: true,
    exports: () => server,
} as unknown as NodeJS.Module;
// A copy of ./hub loaded by an earlier test file still holds the real mdns-server.
delete require.cache[require.resolve('./hub')];
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { discoverHub } = require('./hub') as typeof HubModule;

describe('discoverHub', () => {
    let clock: sinon.SinonFakeTimers;
    let timers: HubModule.Timers;
    beforeEach(() => {
        clock = sinon.useFakeTimers();
        timers = { set: (fn, ms) => clock.setTimeout(fn, ms), clear: handle => clock.clearTimeout(handle as number) };
        server = Object.assign(new EventEmitter(), {
            query: sinon.spy(),
            initServer: sinon.stub(),
            destroy: sinon.spy(),
        });
    });
    afterEach(() => clock.restore());
    after(() => {
        if (original) {
            require.cache[mdnsPath] = original;
        } else {
            delete require.cache[mdnsPath];
        }
    });

    it('stops on cancel: rejects, destroys the server once, clears the timer', async () => {
        const controller = new AbortController();
        const pending = discoverHub(10_000, timers, controller.signal);
        const check = expect(pending).to.be.rejectedWith('Discovery cancelled');
        controller.abort();
        await check;
        expect(server.destroy.callCount).to.equal(1);
        expect(clock.countTimers()).to.equal(0);
    });

    it('rejects at once when the signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(discoverHub(10_000, timers, controller.signal)).to.be.rejectedWith('Discovery cancelled');
        expect(server.destroy.callCount).to.equal(1);
    });

    it('resolves with the address of a matching response and destroys the server', async () => {
        const pending = discoverHub(10_000, timers);
        server.emit('response', {
            answers: [{ name: 'x._ihsp._tcp.local', type: 'PTR', data: 'x._ihsp._tcp.local' }],
            additionals: [{ name: 'hub.local', type: 'A', data: '192.168.1.20' }],
        });
        expect(await pending).to.equal('192.168.1.20');
        expect(server.destroy.callCount).to.equal(1);
        expect(clock.countTimers()).to.equal(0);
    });

    it('ignores an unrelated response and times out', async () => {
        const pending = discoverHub(10_000, timers);
        const check = expect(pending).to.be.rejectedWith('No hub answered within 10 s');
        server.emit('response', { answers: [{ name: 'other.local', type: 'A', data: '10.0.0.1' }] });
        await clock.tickAsync(10_000);
        await check;
        expect(server.destroy.callCount).to.equal(1);
    });

    it('rejects, destroys and clears the timer when initServer throws', async () => {
        server.initServer.throws(new Error('EADDRINUSE'));
        await expect(discoverHub(10_000, timers)).to.be.rejectedWith('EADDRINUSE');
        expect(server.destroy.callCount).to.equal(1);
        expect(clock.countTimers()).to.equal(0);
    });
});
