const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { databaseTestsSkipped, withRolledBackTransaction } = require('./testDatabase.testutil');
const { createAiJobHealth, STORED_ENDPOINT, REVIEWED_ENDPOINT, MAX_SILENCE_HOURS } = require('./aiJobHealth');
const { PAUSE_ENV } = require('./generationPause');
const { CAP_ENV } = require('./scheduledGenerationCap');

// The reading itself, against PostgreSQL (see ./testDatabase.testutil.js).

const skip = databaseTestsSkipped();
const saved = { [PAUSE_ENV]: process.env[PAUSE_ENV], [CAP_ENV]: process.env[CAP_ENV] };
beforeEach(() => { delete process.env[PAUSE_ENV]; delete process.env[CAP_ENV]; });
after(() => { for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v; });

// Starts from no usage rows and no live question, then runs `setup`.
const read = async (setup) => {
    let result;
    await withRolledBackTransaction(async (pool) => {
        await pool.query('DELETE FROM ai_usage');
        await pool.query('UPDATE questions SET deleted_at = NOW(), last_validated = NULL');
        await pool.query("INSERT INTO domains (id, name) VALUES (970001, 'dbtest health')");
        await pool.query("INSERT INTO groups (id, name, domain_id) VALUES (970001, 'dbtest health', 970001)");
        await pool.query("INSERT INTO topics (id, name, group_id) VALUES (970001, 'dbtest health', 970001)");
        await setup({
            pool,
            usage: (endpoint, hoursAgo) => pool.query(
                "INSERT INTO ai_usage (user_id, endpoint, created_at) VALUES (NULL, $1, NOW() - $2 * INTERVAL '1 hour')", [endpoint, hoursAgo]),
            question: (hoursAgo) => pool.query(
                "INSERT INTO questions (question_text, options, correct_answer, topic_id, last_validated) VALUES ('q', '[]', 'a', 970001, NOW() - $1 * INTERVAL '1 hour')", [hoursAgo]),
        });
        result = await createAiJobHealth(pool)();
    });
    return result;
};

test('generation runs while a scheduled call stored a question recently', { skip }, async () => {
    assert.equal((await read(({ usage }) => usage(STORED_ENDPOINT, MAX_SILENCE_HOURS - 1))).generation, 'running');
    assert.equal((await read(({ usage }) => usage(STORED_ENDPOINT, MAX_SILENCE_HOURS + 1))).generation, 'stopped');
});

test('calls that stored nothing do not count: generation has stopped', { skip }, async () => {
    const health = await read(async ({ usage }) => { for (const h of [1, 25, 49]) await usage('cron_deficit', h); });
    assert.equal(health.generation, 'stopped');
    assert.equal(health.lastStored, null);
});

const DAY = 24;
test('the review runs while a nightly run gave a verdict recently, or nothing is due', { skip }, async () => {
    const review = async (runHoursAgo, ...ages) => (await read(async ({ usage, question }) => {
        await usage(REVIEWED_ENDPOINT, runHoursAgo);
        for (const h of ages) await question(h);
    })).review;
    assert.equal(await review(MAX_SILENCE_HOURS - 1, 100 * DAY), 'running');
    assert.equal(await review(MAX_SILENCE_HOURS + 1, 100 * DAY), 'stopped');
    assert.equal(await review(MAX_SILENCE_HOURS + 1, null), 'stopped', 'a question never checked is due');
    assert.equal(await review(MAX_SILENCE_HOURS + 1, 80 * DAY), 'running', 'nothing is due');
});

test('a question added or checked by hand today does not count as a nightly review', { skip }, async () => {
    const health = await read(async ({ usage, question, pool }) => {
        await usage(STORED_ENDPOINT, 1);
        await question(100 * DAY);
        await question(1);
        // As generateQuestion inserts it: last_validated is left to the column's default.
        await pool.query("INSERT INTO questions (question_text, options, correct_answer, topic_id) VALUES ('new', '[]', 'a', 970001)");
    });
    assert.deepEqual([health.generation, health.review, health.lastReviewed], ['running', 'stopped', null]);
});
