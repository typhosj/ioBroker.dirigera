import { expect } from 'chai';
import * as sinon from 'sinon';

import type { Client, Timers } from './hub';
import {
    ALIVE_CHECK_MS,
    ALIVE_WINDOW_MS,
    EVENT_GAP_MS,
    HubSession,
    RELOAD_DEBOUNCE_MS,
    REMOVAL_CHECKS,
    RESYNC_MS,
    type AppliedEvent,
    type SessionHost,
} from './session';

const HOME = { devices: [{ id: 'light_1', deviceType: 'light' }] };
const GONE = { id: 'gone_1', deviceType: 'light' };
const LIGHT = 'light_1';
const MINUTE = 60_000;

function httpError(status: number): Error {
    return Object.assign(new Error(`Response code ${status}`), { response: { statusCode: status } });
}

function change(attributes: Record<string, unknown>): unknown {
    return { type: 'deviceStateChanged', data: { id: LIGHT, attributes } };
}

const PONG = { type: 'pong', data: null };
const REMOVED = { type: 'deviceRemoved', data: { id: 'gone_1' } };
const DEVICE_ADDED = { type: 'deviceAdded', data: { id: 'new_1' } };

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
    let resolve: (value: T) => void = () => undefined;
    const promise = new Promise<T>(r => {
        resolve = r;
    });
    return { promise, resolve };
}

class FakeClient implements Client {
    public readonly calls: string[] = [];
    public homeResult: () => Promise<unknown> = () => Promise.resolve(HOME);
    public commandResult: () => Promise<void> = () => Promise.resolve();
    public listener: ((event: unknown) => void) | undefined;

    public count(call: string): number {
        return this.calls.filter(c => c === call).length;
    }

    public home(): Promise<unknown> {
        this.calls.push('home');
        return this.homeResult();
    }

    public authenticate(): Promise<string> {
        return Promise.resolve('token');
    }

    public setAttributes(id: string, attributes: Record<string, unknown>): Promise<void> {
        this.calls.push(`set ${id} ${JSON.stringify(attributes)}`);
        return this.commandResult();
    }

    public triggerScene(id: string): Promise<void> {
        this.calls.push(`scene ${id}`);
        return this.commandResult();
    }

    public listen(callback: (event: unknown) => void): void {
        this.calls.push('listen');
        this.listener = callback;
    }

    public stop(): void {
        this.calls.push('stop');
    }

    public emit(event: unknown): void {
        this.listener?.(event);
    }
}

function networkDown(): Promise<never> {
    return Promise.reject(new Error('connect ETIMEDOUT'));
}

describe('HubSession', () => {
    let clock: sinon.SinonFakeTimers;
    let client: FakeClient;
    let session: HubSession;
    let order: string[];
    let connected: boolean[];
    let removals: string[][];
    let logs: Record<'debug' | 'info' | 'warn' | 'error', string[]>;
    let known: boolean;
    /** Snapshots that ask for another read. */
    let unsettled: number;
    let applyGate: (() => Promise<void>) | undefined;

    beforeEach(() => {
        clock = sinon.useFakeTimers();
        const timers: Timers = {
            set: (callback, ms) => clock.setTimeout(callback, ms),
            clear: handle => clock.clearTimeout(handle as number),
        };
        client = new FakeClient();
        order = [];
        connected = [];
        removals = [];
        logs = { debug: [], info: [], warn: [], error: [] };
        known = true;
        unsettled = 0;
        applyGate = undefined;
        const host: SessionHost = {
            timers,
            now: () => clock.now,
            log: {
                debug: (message: string) => logs.debug.push(message),
                info: (message: string) => logs.info.push(message),
                warn: (message: string) => logs.warn.push(message),
                error: (message: string) => logs.error.push(message),
            },
            sync: (_home, removed) => {
                removals.push([...removed]);
                order.push('sync');
                return Promise.resolve(unsettled-- > 0);
            },
            apply: async (event: AppliedEvent) => {
                const gate = applyGate;
                applyGate = undefined;
                await gate?.();
                order.push(event.kind === 'device' ? `apply ${JSON.stringify(event.change.attributes)}` : 'press');
                return known;
            },
            connected: value => {
                connected.push(value);
                return Promise.resolve();
            },
        };
        session = new HubSession(host, 'hub', () => Promise.resolve(client));
    });

    afterEach(() => {
        session.stop();
        clock.restore();
    });

    describe('order of snapshots and events', () => {
        it('opens the event stream before it reads the hub, then reports connected', async () => {
            await session.start();
            expect(client.calls).to.deep.equal(['listen', 'home']);
            expect(order).to.deep.equal(['sync']);
            expect(connected).to.deep.equal([true]);
            expect(session.isUp).to.equal(true);
            expect(logs.info).to.have.length(1);
        });

        it('applies an event that arrives while the hub is read after the snapshot', async () => {
            const read = deferred<unknown>();
            client.homeResult = () => read.promise;
            const started = session.start();
            await clock.tickAsync(0);
            client.emit(change({ isOn: true }));
            read.resolve(HOME);
            await started;
            await clock.tickAsync(0);
            expect(order).to.deep.equal(['sync', 'apply {"isOn":true}']);
        });

        it('writes a reload snapshot before the events that arrive during it', async () => {
            await session.start();
            const read = deferred<unknown>();
            client.homeResult = () => read.promise;
            client.emit(DEVICE_ADDED);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(client.count('home')).to.equal(2);
            client.emit(change({ isOn: true }));
            await clock.tickAsync(0);
            expect(order).to.deep.equal(['sync']); // the event waits for the snapshot
            read.resolve(HOME);
            await clock.tickAsync(0);
            expect(order).to.deep.equal(['sync', 'sync', 'apply {"isOn":true}']);
        });

        it('reads the hub again while a snapshot is not settled, also the first one', async () => {
            unsettled = 2;
            await session.start();
            expect(client.count('home')).to.equal(1);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(client.count('home')).to.equal(2);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS * 5);
            expect(client.count('home')).to.equal(3);
        });

        it('passes a removed device to the next snapshot only, once for repeated events', async () => {
            await session.start();
            client.emit(REMOVED);
            client.emit(REMOVED);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            client.emit(DEVICE_ADDED);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(removals).to.deep.equal([[], ['gone_1'], []]);
        });

        it('checks a removal reported during a read against the snapshot after it', async () => {
            await session.start();
            const read = deferred<unknown>();
            client.homeResult = () => read.promise;
            client.emit(DEVICE_ADDED);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            client.emit(REMOVED);
            read.resolve(HOME);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(removals).to.deep.equal([[], [], ['gone_1']]);
        });

        it('keeps a reported removal when the read fails, until the hub answers again', async () => {
            await session.start();
            client.homeResult = networkDown;
            client.emit(REMOVED);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            client.homeResult = () => Promise.resolve(HOME);
            await clock.tickAsync(MINUTE);
            expect(removals).to.deep.equal([[], ['gone_1']]);
        });

        it('checks a removal again when the first answer proves nothing or still lists the device', async () => {
            for (const devices of [[], [...HOME.devices, {}], [...HOME.devices, GONE]]) {
                removals = [];
                await session.start();
                client.homeResult = () => Promise.resolve({ devices });
                client.emit(REMOVED);
                await clock.tickAsync(RELOAD_DEBOUNCE_MS);
                client.homeResult = () => Promise.resolve(HOME);
                await clock.tickAsync(RELOAD_DEBOUNCE_MS * 5);
                expect(removals, JSON.stringify(devices)).to.deep.equal([[], ['gone_1'], ['gone_1']]);
            }
        });

        it('forgets a removal when the hub keeps listing the device, so a later one is not deleted by it', async () => {
            await session.start();
            client.homeResult = () => Promise.resolve({ devices: [...HOME.devices, GONE] });
            client.emit(REMOVED);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS * 10);
            expect(removals).to.deep.equal([[], ...Array.from({ length: REMOVAL_CHECKS }, () => ['gone_1'])]);
            client.homeResult = () => Promise.resolve(HOME);
            client.emit(DEVICE_ADDED);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(removals.at(-1)).to.deep.equal([]);
        });

        it('keeps a removal while no answer is conclusive, without re-reading the hub forever', async () => {
            await session.start();
            client.homeResult = () => Promise.resolve({ devices: [] });
            client.emit(REMOVED);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS * 10);
            expect(removals).to.have.length(1 + REMOVAL_CHECKS);
            client.homeResult = () => Promise.resolve(HOME);
            client.emit(DEVICE_ADDED);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(removals.at(-1)).to.deep.equal(['gone_1']);
            client.emit(DEVICE_ADDED);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(removals.at(-1)).to.deep.equal([]);
        });

        it('applies events strictly in arrival order, even when one takes longer', async () => {
            await session.start();
            const slow = deferred<void>();
            applyGate = () => slow.promise;
            client.emit(change({ lightLevel: 30 }));
            client.emit(change({ lightLevel: 60 }));
            await clock.tickAsync(0);
            expect(order).to.deep.equal(['sync']);
            slow.resolve();
            await clock.tickAsync(0);
            expect(order).to.deep.equal(['sync', 'apply {"lightLevel":30}', 'apply {"lightLevel":60}']);
        });

        it('re-reads the hub when an event names an unknown device', async () => {
            await session.start();
            known = false;
            client.emit(change({ isOn: true }));
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(client.count('home')).to.equal(2);
        });

        it('ignores a malformed message and does not re-read for it', async () => {
            await session.start();
            client.emit('not json');
            client.emit({ type: 'deviceStateChanged', data: {} });
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(order).to.deep.equal(['sync']);
            expect(client.count('home')).to.equal(1);
        });

        it('logs the full payload of every button event at debug level, also one it does not apply', async () => {
            await session.start();
            const data = { id: 'remote_1', clickPattern: 'triplePress', buttonIndex: 2 };
            client.emit({ type: 'remotePressEvent', data });
            client.emit({ type: 'remotePressEvent' });
            client.emit(change({ isOn: true }));
            await clock.tickAsync(0);
            expect(logs.debug).to.deep.equal([
                `Button event from the hub: ${JSON.stringify(data)}`,
                'Button event from the hub: undefined',
            ]);
        });

        it('cuts the logged button payload at 500 characters', async () => {
            await session.start();
            client.emit({ type: 'remotePressEvent', data: { id: 'remote_1', extra: 'x'.repeat(1000) } });
            await clock.tickAsync(0);
            expect(logs.debug).to.have.length(1);
            expect(logs.debug[0]).to.have.length('Button event from the hub: '.length + 500);
        });
    });

    describe('event gaps and a silent stream', () => {
        it('re-reads the hub after a pause longer than the gap limit', async () => {
            await session.start();
            await clock.tickAsync(EVENT_GAP_MS + 1);
            client.emit(PONG);
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(client.count('home')).to.equal(2);
        });

        it('does not re-read while pongs arrive every 30 s', async () => {
            await session.start();
            for (let i = 0; i < 6; i++) {
                await clock.tickAsync(30_000);
                client.emit(PONG);
            }
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(client.count('home')).to.equal(1);
            expect(client.count('listen')).to.equal(1);
        });

        it('re-opens the stream and re-reads on silence, staying connected; warns once', async () => {
            await session.start();
            await clock.tickAsync(ALIVE_WINDOW_MS + ALIVE_CHECK_MS);
            expect(client.count('listen')).to.equal(2);
            expect(client.count('home')).to.equal(2);
            expect(connected).to.deep.equal([true]);
            expect(logs.warn).to.have.length(1);
            await clock.tickAsync(ALIVE_WINDOW_MS + ALIVE_CHECK_MS);
            expect(client.count('listen')).to.equal(3);
            expect(logs.warn).to.have.length(1);
            expect(logs.error).to.have.length(0);
        });

        it('disconnects and retries when the re-read after silence fails', async () => {
            await session.start();
            client.homeResult = networkDown;
            await clock.tickAsync(ALIVE_WINDOW_MS + ALIVE_CHECK_MS);
            expect(connected).to.deep.equal([true, false]);
            expect(logs.error).to.have.length(1);
            expect(logs.error[0]).to.include('Retrying in 30 s');
        });

        it('ignores messages of a stream that was re-opened', async () => {
            await session.start();
            const old = client.listener;
            await clock.tickAsync(ALIVE_WINDOW_MS + ALIVE_CHECK_MS);
            old?.(change({ isOn: false }));
            await clock.tickAsync(0);
            expect(order.filter(o => o.startsWith('apply'))).to.deep.equal([]);
        });
    });

    describe('failures and backoff', () => {
        it('retries an unreachable hub with doubling backoff capped at 5 min, error logged once', async () => {
            client.homeResult = networkDown;
            await session.start();
            expect(connected).to.deep.equal([false]);
            for (const wait of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
                const before = client.count('home');
                await clock.tickAsync(wait - 1);
                expect(client.count('home'), `not before ${wait}`).to.equal(before);
                await clock.tickAsync(1);
                expect(client.count('home'), `after ${wait}`).to.equal(before + 1);
            }
            expect(logs.error).to.have.length(1);
            expect(logs.debug.filter(m => m.includes('not reachable'))).to.have.length(6);
            expect(clock.countTimers()).to.equal(2); // the next retry and the alive check
        });

        it('connects once the hub answers again and logs that at info', async () => {
            client.homeResult = networkDown;
            await session.start();
            client.homeResult = () => Promise.resolve(HOME);
            await clock.tickAsync(30_000);
            expect(connected).to.deep.equal([false, true]);
            expect(logs.info).to.have.length(1);
        });

        it('halts on 401 from the hub and never retries', async () => {
            client.homeResult = () => Promise.reject(httpError(401));
            await session.start();
            expect(logs.error).to.have.length(1);
            expect(logs.error[0]).to.include('rejected the access token');
            await clock.tickAsync(10 * MINUTE);
            expect(client.count('home')).to.equal(1);
            expect(clock.countTimers()).to.equal(0);
        });

        it('starts a new outage after a connection that held, but not after a short one', async () => {
            await session.start();
            const failOnce = async (): Promise<void> => {
                client.homeResult = networkDown;
                client.emit(DEVICE_ADDED);
                await clock.tickAsync(RELOAD_DEBOUNCE_MS);
                client.homeResult = () => Promise.resolve(HOME);
            };
            await failOnce();
            expect(logs.error).to.have.length(1);
            await clock.tickAsync(30_000);
            expect(logs.info).to.have.length(2); // reconnect after a logged outage

            await clock.tickAsync(10_000);
            await failOnce(); // dropped again 12 s after connecting: same outage
            expect(logs.error).to.have.length(1);
            expect(logs.debug.at(-1)).to.include('Retrying in 60 s');
            await clock.tickAsync(60_000);
            expect(connected.at(-1)).to.equal(true);
            expect(logs.info).to.have.length(2);

            for (let i = 0; i < 4; i++) {
                await clock.tickAsync(25_000);
                client.emit(PONG);
            }
            await failOnce(); // held for 100 s: a new outage
            expect(logs.error).to.have.length(2);
            expect(logs.error[1]).to.include('Retrying in 30 s');
        });
    });

    describe('regular re-read', () => {
        // Lets time pass on a live stream: a pong every 30 s.
        async function live(ms: number): Promise<void> {
            for (let passed = 0; passed < ms; passed += MINUTE / 2) {
                await clock.tickAsync(MINUTE / 2);
                client.emit(PONG);
            }
        }

        it('reads the hub again every 5 minutes although the event stream is alive', async () => {
            await session.start();
            await live(RESYNC_MS - MINUTE);
            expect(client.count('home')).to.equal(1);
            await live(MINUTE + ALIVE_CHECK_MS);
            expect(client.count('home')).to.equal(2);
            await live(RESYNC_MS + MINUTE);
            expect(client.count('home')).to.equal(3);
            expect(client.count('listen')).to.equal(1);
            expect(logs.warn).to.have.length(0);
        });

        it('counts from the last read, whatever caused it', async () => {
            await session.start();
            await live(RESYNC_MS - MINUTE);
            client.emit(DEVICE_ADDED);
            await live(2 * MINUTE);
            expect(client.count('home')).to.equal(2);
        });
    });

    describe('commands', () => {
        it('sends queued commands to the hub', async () => {
            await session.start();
            session.send(LIGHT, 'isOn', { isOn: true });
            await clock.tickAsync(0);
            expect(client.calls).to.include(`set ${LIGHT} {"isOn":true}`);
        });

        it('keeps the connection when the hub answers a command with an HTTP error', async () => {
            await session.start();
            client.commandResult = () => Promise.reject(httpError(400));
            session.send(LIGHT, 'isOn', { isOn: true });
            await session.triggerScene('scene_1', 'Scene scene_1');
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(logs.warn).to.have.length(2);
            expect(logs.warn[0]).to.include('stays unconfirmed');
            expect(client.count('home')).to.equal(1);
            expect(connected).to.deep.equal([true]);
        });

        it('re-reads the hub instead of disconnecting when a command gets no answer', async () => {
            await session.start();
            client.commandResult = networkDown;
            session.send(LIGHT, 'isOn', { isOn: true });
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(client.count('home')).to.equal(2);
            expect(client.count('stop')).to.equal(0);
            expect(connected).to.deep.equal([true]);
        });

        it('keeps running when only a command is refused with 403', async () => {
            await session.start();
            client.commandResult = () => Promise.reject(httpError(403));
            session.send(LIGHT, 'isOn', { isOn: true });
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(connected).to.deep.equal([true]);
            expect(logs.error).to.have.length(0);
        });

        it('halts when a command is refused with 401 and the re-read is too', async () => {
            await session.start();
            client.commandResult = () => Promise.reject(httpError(401));
            client.homeResult = () => Promise.reject(httpError(401));
            session.send(LIGHT, 'isOn', { isOn: true });
            await clock.tickAsync(RELOAD_DEBOUNCE_MS);
            expect(connected).to.deep.equal([true, false]);
            expect(logs.error[0]).to.include('rejected the access token');
            await clock.tickAsync(10 * MINUTE);
            expect(client.count('home')).to.equal(2);
        });

        it('tells whether a command is still pending', async () => {
            await session.start();
            const slow = deferred<void>();
            client.commandResult = () => slow.promise;
            session.send(LIGHT, 'isOn', { isOn: true });
            expect(session.pending(LIGHT, 'isOn')).to.equal(true);
            slow.resolve();
            await clock.tickAsync(0);
            expect(session.pending(LIGHT, 'isOn')).to.equal(false);
        });
    });

    describe('stop', () => {
        it('during a pending read: no snapshot, no connected state, no timer left', async () => {
            const read = deferred<unknown>();
            client.homeResult = () => read.promise;
            const started = session.start();
            await clock.tickAsync(0);
            session.stop();
            read.resolve(HOME);
            await started;
            expect(order).to.deep.equal([]);
            expect(connected).to.deep.equal([]);
            expect(clock.countTimers()).to.equal(0);
            expect(client.calls).to.include('stop');
        });

        it('after a failure: the retry is cancelled', async () => {
            client.homeResult = networkDown;
            await session.start();
            session.stop();
            await clock.tickAsync(10 * MINUTE);
            expect(client.count('home')).to.equal(1);
            expect(clock.countTimers()).to.equal(0);
        });

        it('drops events that arrive or wait after it', async () => {
            await session.start();
            const slow = deferred<void>();
            applyGate = () => slow.promise;
            client.emit(change({ lightLevel: 30 }));
            client.emit(change({ lightLevel: 60 }));
            await clock.tickAsync(0);
            session.stop();
            client.emit(change({ lightLevel: 90 }));
            slow.resolve();
            await clock.tickAsync(0);
            // the event already being applied finishes; the queued and the late one are dropped
            expect(order).to.deep.equal(['sync', 'apply {"lightLevel":30}']);
        });

        it('refuses commands', async () => {
            await session.start();
            session.stop();
            session.send(LIGHT, 'isOn', { isOn: true });
            await clock.tickAsync(0);
            expect(client.calls.some(c => c.startsWith('set'))).to.equal(false);
        });
    });
});
