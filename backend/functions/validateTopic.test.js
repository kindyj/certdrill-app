const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { installFakeClaude, response } = require('./claudeSdk.testutil');
const claude = installFakeClaude();
const validateTopic = require('./validateTopic');

const TOPIC = { id: 3, name: 'Cost $& Billing', vendor: 'Vendor', examnumber: 'X-1', official_url: 'https://example.test/old' };

const makePool = (topic = TOPIC) => {
    const calls = [];
    return {
        calls,
        query: async (text, params) => {
            const sql = text.replace(/\s+/g, ' ').trim();
            calls.push({ sql, params });
            return { rows: /^SELECT id, name/.test(sql) && topic ? [topic] : [] };
        },
        find: (re) => calls.find((c) => re.test(c.sql)),
    };
};
const quietly = async (fn) => {
    const { log } = console;
    console.log = () => {};
    try { return await fn(); } finally { console.log = log; }
};
const answer = (overrides) => { claude.reply = async () => response({ is_current: true, reason: 'r', official_url: TOPIC.official_url, ...overrides }); };

beforeEach(() => { claude.requests.length = 0; });

test('a current topic is stamped and nothing else is written', async () => {
    answer({});
    const pool = makePool();
    await quietly(() => validateTopic(pool));
    assert.ok(claude.prompts()[0].includes('Topic name: Cost $& Billing'));
    assert.ok(pool.find(/SET last_validated = NOW\(\)/));
    assert.equal(pool.find(/official_url = \$1|INSERT INTO feedback/), undefined);
});

test('an outdated topic raises an alert', async () => {
    answer({ is_current: false, reason: 'retired' });
    const pool = makePool();
    await quietly(() => validateTopic(pool));
    assert.match(pool.find(/INSERT INTO feedback/).params[0], /retired/);
});

test('a better address is stored, and one that is not http(s) is not', async () => {
    answer({ official_url: 'https://example.test/new' });
    let pool = makePool();
    await quietly(() => validateTopic(pool));
    assert.deepEqual(pool.find(/official_url = \$1/).params, ['https://example.test/new', 3]);

    for (const official_url of ['', 'javascript:alert(1)']) {
        answer({ official_url });
        pool = makePool();
        await quietly(() => validateTopic(pool));
        assert.equal(pool.find(/official_url = \$1/), undefined);
    }
});

test('a call that fails stamps nothing, rejects, and the next run still starts', async () => {
    claude.reply = async () => { throw Object.assign(new Error('gone'), { status: 404 }); };
    const pool = makePool();
    await quietly(() => assert.rejects(() => validateTopic(pool), (err) => err.status === 404));
    assert.equal(pool.find(/last_validated = NOW\(\)/), undefined);

    answer({});
    const next = makePool();
    await quietly(() => validateTopic(next));
    assert.ok(next.find(/last_validated = NOW\(\)/));
});

test('no topic is due: no model call', async () => {
    await quietly(() => validateTopic(makePool(null)));
    assert.equal(claude.requests.length, 0);
});
