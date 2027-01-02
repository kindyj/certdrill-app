const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { databaseTestsSkipped, withRolledBackTransaction } = require('../functions/testDatabase.testutil');
const makeQuestionsRouter = require('./questions');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// Topic study and Study Everything send the same fields for a question. The subject
// is the SQL, so these run the real routes against PostgreSQL (see
// ../functions/testDatabase.testutil.js) and are skipped without one.

const skip = databaseTestsSkipped();

const LEARNER = 'dbtest-columns-learner';
const TOPIC = 910001;
const QUESTION = 910001;

// What Study Everything sends on top, to name where a question is from.
const ONLY_IN_STUDY_EVERYTHING = ['domain_name', 'group_name', 'topic_name'];

// Any question already in the database is withdrawn (inside the rolled-back
// transaction), so the random sample is sure to hold this one.
const FIXTURE = `
  UPDATE questions SET deleted_at = NOW() WHERE deleted_at IS NULL;
  INSERT INTO domains (id, name) VALUES (910001, 'dbtest columns domain');
  INSERT INTO groups (id, name, domain_id) VALUES (910001, 'dbtest columns group', 910001);
  INSERT INTO topics (id, name, group_id, expected_exam_questions, lab_guide_viable)
    VALUES (${TOPIC}, 'dbtest columns topic', 910001, 10, true);
  INSERT INTO questions (id, question_text, options, correct_answer, topic_id, example)
    VALUES (${QUESTION}, 'q', '[]', 'a', ${TOPIC}, 'an example');
  INSERT INTO users (id, azure_oid) VALUES (910001, '${LEARNER}');
`;

/** The question as each study route sends it. */
async function studyBothWays() {
    let result;
    await withRolledBackTransaction(async (pool) => {
        await pool.query(FIXTURE);
        const app = express();
        app.use((req, _res, next) => { req.auth = { oid: LEARNER }; next(); });
        app.use('/api', makeQuestionsRouter(pool));
        const server = await listenForFetch(app, '127.0.0.1');
        const questionFrom = async (path) => {
            const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
            assert.equal(res.status, 200);
            const question = (await res.json()).find((q) => q.id === QUESTION);
            assert.ok(question, `${path} did not send the question`);
            return question;
        };
        try {
            result = {
                topic: await questionFrom(`/api/questions/${TOPIC}`),
                everything: await questionFrom('/api/questions/random'),
            };
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });
    return result;
}

test("study: Study Everything sends a question's example", { skip }, async () => {
    const { everything } = await studyBothWays();
    assert.equal(everything.example, 'an example');
});

test('study: topic study and Study Everything send the same question fields', { skip }, async () => {
    const { topic, everything } = await studyBothWays();
    const shared = { ...everything };
    for (const field of ONLY_IN_STUDY_EVERYTHING) {
        assert.ok(field in everything, `Study Everything no longer sends ${field}`);
        delete shared[field];
    }
    assert.deepEqual(shared, topic);
});
