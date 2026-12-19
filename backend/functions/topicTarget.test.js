const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
    DEFAULT_EXPECTED_EXAM_QUESTIONS,
    TOPIC_TARGET_SQL,
    TOPIC_DEFICIT_SQL,
    topicTarget,
} = require('./topicTarget');

// The semantics. 0 is "no exam", not "skip" — it must produce the SAME target as a
// topic explicitly stored as 50, because that is what a no-exam topic IS stored as.
test('topicTarget: a real exam of N questions banks 2N', () => {
    assert.strictEqual(topicTarget(90), 180);
    assert.strictEqual(topicTarget(60), 120);
    assert.strictEqual(topicTarget(1), 2);
});

test('topicTarget: 0 means "no exam" and banks 100 — identical to an explicit 50', () => {
    assert.strictEqual(topicTarget(0), 100);
    assert.strictEqual(topicTarget(DEFAULT_EXPECTED_EXAM_QUESTIONS), 100);
    assert.strictEqual(
        topicTarget(0),
        topicTarget(DEFAULT_EXPECTED_EXAM_QUESTIONS),
        '0 and 50 must bank the same, or the same case gets two answers',
    );
});

test('topicTarget: 0 does not mean zero questions, and does not mean skip', () => {
    assert.notStrictEqual(topicTarget(0), 0);
    assert.ok(topicTarget(0) > 0);
});

// Issue #71: the bug was never the arithmetic — it was four call sites each
// open-coding their own version of it and drifting into three different
// behaviours. These guard the invariant that made that possible.
const CALLERS = [
    'functions/generateDeficitQuestion.js',
    'functions/generateNearCompleteQuestion.js',
    'functions/generateLowestCountQuestion.js',
    'routes/adminQuestions.js',
];

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

// Comments are allowed to *discuss* the forbidden patterns — this file's whole
// point is that they get explained where they used to live. Only executable code
// is scanned.
const codeOnly = (rel) => read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');

test('every consumer imports the shared target instead of open-coding it', () => {
    for (const file of CALLERS) {
        const src = read(file);
        assert.match(
            src,
            /require\((['"]).*topicTarget\1\)/,
            `${file} must require ./topicTarget — do not open-code the target arithmetic`,
        );
        assert.ok(
            src.includes('TOPIC_TARGET_SQL') || src.includes('TOPIC_DEFICIT_SQL'),
            `${file} must use TOPIC_TARGET_SQL or TOPIC_DEFICIT_SQL`,
        );
    }
});

test('no consumer reintroduces an `expected_exam_questions > 0` filter', () => {
    // This filter is how 0-topics got silently dropped in the first place (commit
    // d34e62f called it out, and it crept back). It is also arithmetically
    // redundant: at eeq=0 the deficit is already <= 0, so `HAVING deficit > 0`
    // excludes the row anyway. If you are adding this back, you are adding a mute
    // feature — do it with an explicit column, not by overloading 0.
    for (const file of CALLERS) {
        assert.doesNotMatch(
            codeOnly(file),
            /expected_exam_questions\s*>\s*0/,
            `${file} reintroduces the > 0 filter that hides no-exam topics (issue #71)`,
        );
    }
});

test('no consumer open-codes the 2x multiplier against the raw column', () => {
    for (const file of CALLERS) {
        assert.doesNotMatch(
            codeOnly(file),
            /t\.expected_exam_questions\s*\*\s*2/,
            `${file} open-codes "t.expected_exam_questions * 2", which skips the 0 -> 50 default`,
        );
    }
});

test('the SQL and its JS mirror agree on the constants', () => {
    assert.match(TOPIC_TARGET_SQL, /COALESCE\(NULLIF\(t\.expected_exam_questions, 0\), 50\) \* 2/);
    assert.ok(TOPIC_DEFICIT_SQL.startsWith(TOPIC_TARGET_SQL));
    assert.match(TOPIC_DEFICIT_SQL, /COUNT\(q\.id\)::int$/);
});
