// A real PostgreSQL for tests whose subject is SQL.
//
// A fake pool executes no SQL, so it can only check how a query is spelled. These
// helpers run the shipped queries against a database that has every migration
// applied, inside one transaction that is always rolled back.
//
// The database comes from TEST_DATABASE_URL and must be on this machine: CI starts
// a PostgreSQL service for it, and locally it is a throwaway cluster. Without the
// variable the tests are skipped (and fail instead where REQUIRE_DATABASE_TESTS is set). It is never read from DATABASE_URL or the DB_*
// settings, which point at the live database.

const { Pool } = require('pg');

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]'];

/** @returns {string|false} why database tests are skipped, or false to run them */
function databaseTestsSkipped() {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) {
        // CI sets REQUIRE_DATABASE_TESTS so that a missing database fails the run
        // instead of skipping these tests and passing.
        if (process.env.REQUIRE_DATABASE_TESTS) throw new Error('REQUIRE_DATABASE_TESTS is set but TEST_DATABASE_URL is not');
        return 'TEST_DATABASE_URL is not set';
    }
    const parsed = new URL(url);
    if (!LOCAL_HOSTS.includes(parsed.hostname)) {
        throw new Error(`TEST_DATABASE_URL must point at this machine, not "${parsed.hostname}"`);
    }
    // The driver lets parameters after "?" replace parts of the address, the host included.
    if (parsed.search) {
        throw new Error('TEST_DATABASE_URL must not carry parameters after "?"');
    }
    return false;
}

/**
 * Runs `fn(pool)` inside a transaction and rolls it back, whatever happens.
 * `pool` has the two methods the routes use. Every query goes to the same
 * connection, and a route's own BEGIN / COMMIT / ROLLBACK on a client from
 * `pool.connect()` becomes a savepoint, so it cannot end the outer transaction.
 */
async function withRolledBackTransaction(fn) {
    databaseTestsSkipped();
    const realPool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    const client = await realPool.connect();
    const routeClient = {
        query(text, params) {
            const statement = typeof text === 'string' ? text.trim().toUpperCase() : '';
            if (statement === 'BEGIN') return client.query('SAVEPOINT route_transaction');
            if (statement === 'COMMIT') return client.query('RELEASE SAVEPOINT route_transaction');
            if (statement === 'ROLLBACK') return client.query('ROLLBACK TO SAVEPOINT route_transaction');
            return client.query(text, params);
        },
        // The routes attach an 'error' listener to the client they check out.
        on: (event, listener) => client.on(event, listener),
        removeListener: (event, listener) => client.removeListener(event, listener),
        release() {},
    };
    const pool = {
        query: (text, params) => client.query(text, params),
        connect: async () => routeClient,
    };
    try {
        await client.query('BEGIN');
        return await fn(pool);
    } finally {
        await client.query('ROLLBACK');
        client.release();
        await realPool.end();
    }
}

module.exports = { databaseTestsSkipped, withRolledBackTransaction };
