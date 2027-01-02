const { once } = require('node:events');

// fetch() refuses to connect to some ports ("bad port"), and an OS whose ephemeral range
// starts low (1024 on Windows can) hands one of them out for listen(0). A test that calls
// its server with fetch() starts it here. These are the blocked ports from 1024 up.
const FETCH_BLOCKED_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
    6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

const ATTEMPTS = 20;

/**
 * Starts `app` (an express app or an http.Server) on a free port that fetch() will use,
 * and resolves with the listening server. Throws after ATTEMPTS blocked ports.
 */
async function listenForFetch(app, host) {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        const server = host === undefined ? app.listen(0) : app.listen(0, host);
        await once(server, 'listening');
        if (!FETCH_BLOCKED_PORTS.has(server.address().port)) return server;
        await new Promise((resolve) => server.close(resolve));
    }
    throw new Error(`no port fetch() will use after ${ATTEMPTS} attempts`);
}

module.exports = { listenForFetch, FETCH_BLOCKED_PORTS, ATTEMPTS };
