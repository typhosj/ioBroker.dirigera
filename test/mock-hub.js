'use strict';

// Minimal DIRIGERA hub for the integration test: HTTPS + WebSocket on 127.0.0.1:8443 with a
// self-signed certificate (the adapter process loads mock-hub-tls.js to accept it).

const https = require('node:https');
const selfsigned = require('selfsigned');
const { WebSocketServer } = require('ws'); // installed with the dirigera dependency

async function startMockHub(home, token) {
    const pems = await selfsigned.generate([{ name: 'commonName', value: '127.0.0.1' }], { keySize: 2048, algorithm: 'sha256', notAfterDate: new Date(Date.now() + 86_400_000) });
    const requests = [];
    let revoked = false;
    const authorized = req => !revoked && req.headers.authorization === `Bearer ${token}`;
    let sockets = [];
    const failures = new Map(); // device ID -> HTTP status answered to its PATCH

    const emit = event => {
        const message = JSON.stringify({ id: String(Date.now()), time: new Date().toISOString(), specversion: '1.1.0', source: 'mock', ...event });
        for (const socket of sockets) {
            socket.send(message);
        }
    };

    const server = https.createServer({ key: pems.private, cert: pems.cert }, (req, res) => {
        let body = '';
        req.on('data', chunk => (body += chunk));
        req.on('end', () => {
            const parsed = body ? JSON.parse(body.startsWith('[') || body.startsWith('{') ? body : '{}') : undefined;
            requests.push({ method: req.method, url: req.url, body: parsed ?? body });
            const reply = (status, payload) => {
                res.writeHead(status, { 'content-type': 'application/json' });
                res.end(JSON.stringify(payload));
            };
            if (req.method === 'GET' && req.url.startsWith('/v1/oauth/authorize')) {
                return reply(200, { code: 'mock-code' });
            }
            if (req.method === 'POST' && req.url === '/v1/oauth/token') {
                return reply(200, { access_token: 'paired-token' });
            }
            if (!authorized(req)) {
                return reply(401, { error: 'unauthorized' });
            }
            if (req.method === 'GET' && req.url === '/v1/home') {
                return reply(200, home);
            }
            const patch = req.url.match(/^\/v1\/devices\/([^/]+)$/);
            if (req.method === 'PATCH' && patch) {
                const id = decodeURIComponent(patch[1]);
                if (failures.has(id)) {
                    return reply(failures.get(id), { error: 'forced failure' });
                }
                const device = [home.hub, ...home.devices].find(d => d.id === id);
                const attributes = Array.isArray(parsed) ? parsed[0].attributes : {};
                if (device) {
                    Object.assign(device.attributes, attributes);
                    setImmediate(() => emit({ type: 'deviceStateChanged', data: { id, type: device.type, deviceType: device.deviceType, lastSeen: new Date().toISOString(), attributes } }));
                }
                return reply(202, {});
            }
            if (req.method === 'POST' && /^\/v1\/scenes\/[^/]+\/trigger$/.test(req.url)) {
                return reply(202, {});
            }
            return reply(404, { error: 'not found' });
        });
    });

    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
        if (!authorized(req)) {
            socket.destroy();
            return;
        }
        wss.handleUpgrade(req, socket, head, ws => {
            sockets.push(ws);
            // The real hub answers the library's `ping` message with a `pong` event (DESIGN.md
            // assumption 5); the adapter's liveness check depends on that answer.
            ws.on('message', data => {
                const message = JSON.parse(String(data));
                if (message.type === 'ping') {
                    emit({ type: 'pong', data: null });
                }
            });
            ws.on('close', () => (sockets = sockets.filter(s => s !== ws)));
        });
    });

    await new Promise(resolve => server.listen(8443, '127.0.0.1', resolve));
    return {
        requests,
        emit,
        /** Makes every PATCH of this device answer with `status` (e.g. 400, 401). */
        failPatch: (id, status) => failures.set(id, status),
        /** Rejects the token from now on, as a hub does after the user removed the pairing. */
        revoke: () => {
            revoked = true;
        },
        close: () =>
            new Promise(resolve => {
                for (const s of sockets) {
                    s.terminate();
                }
                wss.close();
                server.close(() => resolve());
            }),
    };
}

module.exports = { startMockHub };
