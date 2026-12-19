const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const makeDomainsRouter = require('./domains');

// Integration-style test of GET /domains/with-groups using the (pool) => router
// factory: inject a fake pg pool, mount on an ephemeral server, drive it over
// HTTP. Zero new dependencies on purpose (node:test + express + global fetch) —
// so the npm audit gate keeps auditing production surface only, not test tooling.

// Minimal fake pool: the route calls pool.query() once and reads result.rows.
const fakePool = (rows) => ({ query: async () => ({ rows }) });

async function startServer(pool) {
  const app = express();
  app.use(express.json());
  app.use('/api', makeDomainsRouter(pool)); // router defines '/domains/with-groups'
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

test('GET /domains/with-groups nests groups and drops null LEFT JOIN rows', async () => {
  const rows = [
    { id: 1, name: 'Networking', group_id: 10, group_name: 'Routing' },
    { id: 1, name: 'Networking', group_id: 11, group_name: 'Switching' },
    { id: 2, name: 'Security', group_id: null, group_name: null }, // domain with no groups
  ];
  const { server, url } = await startServer(fakePool(rows));
  try {
    const res = await fetch(`${url}/api/domains/with-groups`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), [
      { id: 1, name: 'Networking', groups: [{ id: 10, name: 'Routing' }, { id: 11, name: 'Switching' }] },
      { id: 2, name: 'Security', groups: [] },
    ]);
  } finally {
    server.close();
  }
});

test('GET /domains/with-groups returns 500 when the query throws', async () => {
  const app = express();
  app.use('/api', makeDomainsRouter({ query: async () => { throw new Error('db down'); } }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${url}/api/domains/with-groups`);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'Database query error' });
  } finally {
    server.close();
  }
});
