'use strict';

// Loaded only into the adapter process of the integration test, through NODE_OPTIONS (see
// ADAPTER_ENV in integration.js). The mock hub has a self-signed certificate, not one from the IKEA
// CA that the library pins, so the certificate check is turned off for the mock hub's address and
// nothing else.

const tls = require('node:tls');

const MOCK_HOST = '127.0.0.1';
const MOCK_PORT = 8443;

const connect = tls.connect;
tls.connect = function (...args) {
    const options = args[0];
    if (options && typeof options === 'object' && options.host === MOCK_HOST && Number(options.port) === MOCK_PORT) {
        args[0] = { ...options, ca: undefined, rejectUnauthorized: false };
    }
    return connect.apply(this, args);
};
