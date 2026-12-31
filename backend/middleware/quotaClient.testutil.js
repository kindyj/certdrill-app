// Test support for fake pools that sit behind checkQuota but are not about its transaction.
// Not a test file itself (node --test does not match *.testutil.js).
//
// quotaConnect(query) returns a pool's connect(): a client whose transaction and lock
// statements do nothing and whose every other statement goes to `query`. It models no
// isolation and no waiting; checkQuota.test.js and checkQuota.db.test.js cover those.

const TRANSACTION = /^(BEGIN|COMMIT|ROLLBACK|SET LOCAL lock_timeout = '\w+'|SELECT pg_advisory_xact_lock\(\$1, \$2\))$/;

const quotaConnect = (query) => async () => ({
  query: async (text, params) => (TRANSACTION.test(text) ? { rows: [] } : query(text, params)),
  on() {},
  removeListener() {},
  release() {},
});

module.exports = { quotaConnect };
