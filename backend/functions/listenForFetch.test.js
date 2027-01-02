const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { EventEmitter } = require('node:events');

const { listenForFetch, FETCH_BLOCKED_PORTS, ATTEMPTS } = require('./listenForFetch.testutil');

// An app whose listen() hands out the given ports in turn, repeating the last one.
function appOnPorts(...ports) {
    const servers = [];
    return {
        servers,
        listen() {
            const port = ports[Math.min(servers.length, ports.length - 1)];
            const server = new EventEmitter();
            server.address = () => ({ port });
            server.closed = false;
            server.close = (done) => { server.closed = true; done(); };
            servers.push(server);
            setImmediate(() => server.emit('listening'));
            return server;
        },
    };
}

test('a blocked port is closed and refused, and the next one is taken', async () => {
    const app = appOnPorts(6667, 6000, 50000);
    const server = await listenForFetch(app);
    assert.equal(server.address().port, 50000);
    assert.deepEqual(app.servers.map((s) => s.closed), [true, true, false]);
});

test('when every port is blocked it throws', async () => {
    const app = appOnPorts(6667);
    await assert.rejects(listenForFetch(app), /no port fetch\(\) will use/);
    assert.equal(app.servers.length, ATTEMPTS);
    assert.ok(app.servers.every((s) => s.closed));
});

test('a real server is returned listening, on the host asked for', async () => {
    const app = express();
    app.get('/', (_req, res) => res.send('ok'));
    const server = await listenForFetch(app, '127.0.0.1');
    try {
        assert.equal(server.address().address, '127.0.0.1');
        const res = await fetch(`http://127.0.0.1:${server.address().port}/`);
        assert.equal(await res.text(), 'ok');
    } finally {
        server.close();
    }
});

// fetch() refuses these before it connects, so nothing needs to be listening.
test('every port on the list is one fetch() refuses', async () => {
    for (const port of FETCH_BLOCKED_PORTS) {
        await assert.rejects(fetch(`http://127.0.0.1:${port}/`), (error) => error.cause?.message === 'bad port', `port ${port}`);
    }
});
