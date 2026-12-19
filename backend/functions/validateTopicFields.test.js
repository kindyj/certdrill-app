const test = require('node:test');
const assert = require('node:assert');
const { ALLOWED_TOPIC_FIELDS, validateTopicFields, normalizeTopicField } = require('./validateTopicFields');

test('accepts a fully-populated valid payload', () => {
    assert.strictEqual(validateTopicFields({
        name: 'AWS Solutions Architect',
        vendor: 'Amazon',
        examnumber: 'SAA-C03',
        expected_exam_questions: 65,
        official_url: 'https://aws.amazon.com/certification/',
        lab_guide_viable: true,
    }), null);
});

test('accepts a partial payload — both callers support partial updates', () => {
    assert.strictEqual(validateTopicFields({ vendor: 'Microsoft' }), null);
    assert.strictEqual(validateTopicFields({}), null);
});

test('accepts a null official_url', () => {
    assert.strictEqual(validateTopicFields({ official_url: null }), null);
});

// The gap issue #12 reported: merge whitelisted field names but never their values.
test('rejects a negative expected_exam_questions', () => {
    assert.match(validateTopicFields({ expected_exam_questions: -5 }), /non-negative integer/);
});

test('rejects a non-integer expected_exam_questions', () => {
    assert.match(validateTopicFields({ expected_exam_questions: 12.5 }), /non-negative integer/);
    assert.match(validateTopicFields({ expected_exam_questions: '12abc' }), /non-negative integer/);
    assert.match(validateTopicFields({ expected_exam_questions: true }), /non-negative integer/);
});

// The crons target 2x this value, so an int32-max would overflow the multiplication.
test('rejects an absurdly large expected_exam_questions', () => {
    assert.match(validateTopicFields({ expected_exam_questions: 2147483647 }), /too large/);
});

test('rejects over-long strings', () => {
    assert.match(validateTopicFields({ name: 'x'.repeat(201) }), /name too long/);
    assert.match(validateTopicFields({ vendor: 'x'.repeat(101) }), /vendor too long/);
    assert.match(validateTopicFields({ examnumber: 'x'.repeat(51) }), /examnumber too long/);
    assert.match(validateTopicFields({ official_url: 'x'.repeat(2049) }), /official_url too long/);
});

test('rejects an empty or whitespace-only name', () => {
    assert.match(validateTopicFields({ name: '' }), /non-empty string/);
    assert.match(validateTopicFields({ name: '   ' }), /non-empty string/);
});

test('rejects wrong types', () => {
    assert.match(validateTopicFields({ name: 42 }), /non-empty string/);
    assert.match(validateTopicFields({ vendor: [] }), /vendor must be a string/);
    assert.match(validateTopicFields({ official_url: 42 }), /string or null/);
    assert.match(validateTopicFields({ lab_guide_viable: 'yes' }), /must be a boolean/);
});

test('normalize trims the name and coerces the question count', () => {
    assert.strictEqual(normalizeTopicField('name', '  AWS  '), 'AWS');
    assert.strictEqual(normalizeTopicField('expected_exam_questions', '65'), 65);
    assert.strictEqual(normalizeTopicField('official_url', undefined), null);
    assert.strictEqual(normalizeTopicField('lab_guide_viable', false), false);
});

test('the whitelist is exactly the six editable columns', () => {
    assert.deepStrictEqual([...ALLOWED_TOPIC_FIELDS].sort(), [
        'examnumber', 'expected_exam_questions', 'lab_guide_viable', 'name', 'official_url', 'vendor',
    ]);
});
