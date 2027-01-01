const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { installFakeClaude } = require('../functions/claudeSdk.testutil');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// POST /api/labguides/chatgpt and the free daily question limit: while the paywall is on, a
// limited user gets a guide only for a question recorded as served to them today. The SQL
// itself is tested against PostgreSQL in freeQuestionLimit.db.test.js.

// MUST come before the route is loaded.
const claude = installFakeClaude();
const newLabGuide = require('./newLabGuide');
const { PAYWALL_ENV } = require('../functions/paywallSwitch');

const USERS = { free: 1, admin: 2, beta: 3, subscriber: 4 };
const TOPIC = 7;
const RESETS_AT = new Date('2026-03-11T00:00:00.000Z');
const NEW_GUIDE = '<p>new guide</p>';

// Holds the questions and the day's serves, and answers the route's queries from them. It
// throws on a query it does not know.
function fakePool({ served = [], stored = {}, failing = null } = {}) {
    // Every question has the same answer, so the request without an id matches them all.
    const questions = new Map([11, 12].map((id) => [id, { id, lab_guide: stored[id] ?? null }]));
    const queries = [];
    const row = (q) => ({
        id: q.id, correct_answer: 'x', question_text: `question ${q.id}`, explanation: 'e',
        lab_guide: q.lab_guide, topic_name: 't', group_name: 'g', domain_name: 'd',
    });
    const query = async (text, params) => {
        const sql = text.replace(/\s+/g, ' ').trim();
        queries.push(sql);
        if (failing?.test(sql)) throw new Error('lookup failed');
        if (/^INSERT INTO users/i.test(sql)) return { rows: [{ id: USERS[params[0]] }] };
        if (/FROM user_roles/i.test(sql)) return { rows: [{ unlimited: [USERS.admin, USERS.beta].includes(params[0]) }] };
        if (/FROM stripe_subscriptions/i.test(sql)) return { rows: [{ subscribed: params[0] === USERS.subscriber }] };
        if (/^SELECT ARRAY\( SELECT question_id FROM daily_question_serves WHERE user_id = \$1 AND served_on =/i.test(sql)) {
            return { rows: [{ served_ids: params[0] === USERS.free ? [...served] : [], resets_at: RESETS_AT }] };
        }
        if (/WHERE q\.id = \$2 AND q\.deleted_at IS NULL/i.test(sql)) {
            return { rows: params[0] === TOPIC && questions.has(params[1]) ? [row(questions.get(params[1]))] : [] };
        }
        const byAnswer = /WHERE q\.topic_id = \$1 AND q\.correct_answer = \$2 AND q\.deleted_at IS NULL( AND q\.id = ANY\(\$3::int\[\]\))? LIMIT 1$/i.exec(sql);
        if (byAnswer) {
            const matches = [...questions.values()].filter((q) => params[0] === TOPIC && params[1] === 'x' && (!byAnswer[1] || params[2].includes(q.id)));
            return { rows: matches.slice(0, 1).map(row) };
        }
        if (/^UPDATE questions SET lab_guide = \$1 WHERE id = \$2 RETURNING \*$/i.test(sql)) {
            questions.get(params[1]).lab_guide = params[0];
            return { rows: [row(questions.get(params[1]))] };
        }
        if (/^UPDATE questions SET lab_guide = \$1 WHERE topic_id = \$2 AND correct_answer = \$3 RETURNING \*$/i.test(sql)) {
            for (const q of questions.values()) q.lab_guide = params[0];
            return { rows: [...questions.values()].map(row) };
        }
        throw new Error(`fake pool does not understand: ${sql.slice(0, 160)}`);
    };
    return { query, queries, guideOf: (id) => questions.get(id).lab_guide };
}

async function withPaywall(on, fn) {
    const before = process.env[PAYWALL_ENV];
    if (on) process.env[PAYWALL_ENV] = 'true'; else delete process.env[PAYWALL_ENV];
    try {
        return await fn();
    } finally {
        if (before === undefined) delete process.env[PAYWALL_ENV]; else process.env[PAYWALL_ENV] = before;
    }
}

// Runs `fn` with a function that posts a lab guide request as a user.
const withRoute = (pool, fn, { paywall = true } = {}) => withPaywall(paywall, async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', (req, _res, next) => { req.auth = { oid: req.get('x-oid') }; next(); });
    newLabGuide(app, pool);
    const server = await listenForFetch(app, '127.0.0.1');
    const { error, log } = console;
    console.error = () => {};
    console.log = () => {};
    claude.requests.length = 0;
    claude.script([{ html: NEW_GUIDE }]);
    try {
        await fn(async (body, user = 'free') => {
            const res = await fetch(`http://127.0.0.1:${server.address().port}/api/labguides/chatgpt`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-oid': user },
                body: JSON.stringify({ topicId: TOPIC, topicAnswer: 'x', ...body }),
                signal: AbortSignal.timeout(10_000),
            });
            return { status: res.status, body: await res.json() };
        });
    } finally {
        console.error = error;
        console.log = log;
        await new Promise((resolve) => server.close(resolve));
    }
});

const refusal = (served) => ({ error: 'daily_limit_reached', limit: 5, served, resetsAt: RESETS_AT.toISOString() });
const assertRefused = (res, served) => assert.deepEqual([res.status, res.body], [402, refusal(served)]);

test('a limited user is given a new guide for a question served to them today', async () => {
    const pool = fakePool({ served: [11] });
    await withRoute(pool, async (post) => {
        const res = await post({ questionId: 11 });
        assert.deepEqual([res.status, res.body.data], [200, NEW_GUIDE]);
    });
    assert.equal(claude.requests.length, 1);
    assert.equal(pool.guideOf(11), NEW_GUIDE);
});

test('a limited user is given the stored guide of a question served to them today', async () => {
    await withRoute(fakePool({ served: [11], stored: { 11: 'stored 11' } }), async (post) => {
        const res = await post({ questionId: 11 });
        assert.deepEqual([res.status, res.body.data], [200, 'stored 11']);
    });
});

for (const [what, served] of [['with some of the day left', [11]], ['at the limit', [11, 1, 2, 3, 4]]]) {
    test(`a limited user ${what} gets the 402 for a question not served today: no model call, nothing written`, async () => {
        const pool = fakePool({ served });
        await withRoute(pool, async (post) => assertRefused(await post({ questionId: 12 }), served.length));
        assert.equal(claude.requests.length, 0);
        assert.equal(pool.guideOf(12), null);
        assert.ok(!pool.queries.some((sql) => /FROM questions/i.test(sql)), 'the question is not looked up');
    });
}

test('a stored guide is not sent for a question not served today', async () => {
    await withRoute(fakePool({ served: [11], stored: { 12: 'stored 12' } }), async (post) => {
        assertRefused(await post({ questionId: 12 }), 1);
    });
});

test('a question that does not exist gets the same 402 as one not served', async () => {
    await withRoute(fakePool({ served: [11] }), async (post) => assertRefused(await post({ questionId: 999 }), 1));
});

test('a served question that the topic does not have is still a 404', async () => {
    await withRoute(fakePool({ served: [11] }), async (post) => {
        assert.equal((await post({ questionId: 11, topicId: 8 })).status, 404);
    });
});

test('without a question id, a limited user gets the guide of the matching question served to them', async () => {
    await withRoute(fakePool({ served: [12], stored: { 11: 'stored 11', 12: 'stored 12' } }), async (post) => {
        const res = await post({});
        assert.deepEqual([res.status, res.body.data], [200, 'stored 12']);
    });
});

test('without a question id, a new guide is written from the served question', async () => {
    await withRoute(fakePool({ served: [12] }), async (post) => assert.equal((await post({})).status, 200));
    assert.equal(claude.requests.length, 1);
    assert.match(claude.requests[0].prompt, /question 12/);
    assert.doesNotMatch(claude.requests[0].prompt, /question 11/);
});

test('without a question id, a limited user with no matching served question gets the 402, whether or not one exists', async () => {
    const pool = fakePool({ served: [99], stored: { 11: 'stored 11' } });
    await withRoute(pool, async (post) => {
        assertRefused(await post({}), 1);
        assertRefused(await post({ topicAnswer: 'no such answer' }), 1);
    });
    assert.equal(claude.requests.length, 0);
});

for (const user of ['admin', 'beta', 'subscriber']) {
    test(`${user}: a guide for a question never served, with and without its id`, async () => {
        await withRoute(fakePool({ stored: { 11: 'stored 11' } }), async (post) => {
            assert.deepEqual((await post({ questionId: 12 }, user)).body.data, NEW_GUIDE);
            assert.equal((await post({}, user)).body.data, 'stored 11');
        });
    });
}

test('with the paywall off, a guide is given for any question and nothing about the limit is read or written', async () => {
    const pool = fakePool({ stored: { 11: 'stored 11' } });
    await withRoute(pool, async (post) => {
        assert.deepEqual((await post({ questionId: 12 })).body.data, NEW_GUIDE);
        assert.equal((await post({})).body.data, 'stored 11');
    }, { paywall: false });
    assert.ok(!pool.queries.some((sql) => /daily_question_serves|user_roles|stripe_subscriptions|INSERT INTO users/i.test(sql)));
});

for (const [lookup, failing] of [
    ['user', /^INSERT INTO users/i],
    ['role', /FROM user_roles/i],
    ['subscription', /FROM stripe_subscriptions/i],
    ['serves', /daily_question_serves/i],
]) {
    test(`a failed ${lookup} lookup is a 500, with no guide and no model call`, async () => {
        const pool = fakePool({ served: [11], stored: { 11: 'stored 11' }, failing });
        await withRoute(pool, async (post) => {
            const res = await post({ questionId: 11 });
            assert.deepEqual([res.status, res.body], [500, { error: 'Internal server error' }]);
        });
        assert.equal(claude.requests.length, 0);
    });
}
