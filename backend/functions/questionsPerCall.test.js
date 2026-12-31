const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getQuestionsPerCall, PER_CALL_ENV, DEFAULT_PER_CALL, MAX_PER_CALL } = require('./questionsPerCall');

const parse = (value) => {
    const warn = console.warn;
    const warnings = [];
    console.warn = (line) => warnings.push(line);
    try {
        return { count: getQuestionsPerCall(value === undefined ? {} : { [PER_CALL_ENV]: value }), warnings };
    } finally {
        console.warn = warn;
    }
};

test('unset or blank is the default, silently', () => {
    for (const value of [undefined, '', '  ']) assert.deepEqual(parse(value), { count: DEFAULT_PER_CALL, warnings: [] });
});

test('a whole number from 1 to the maximum is used', () => {
    for (const n of [1, 2, MAX_PER_CALL]) assert.deepEqual(parse(` ${n} `), { count: n, warnings: [] });
});

test('any other value is 1, with a warning', () => {
    for (const value of ['0', '-3', '2.5', 'three', String(MAX_PER_CALL + 1), '1e1']) {
        const { count, warnings } = parse(value);
        assert.equal(count, 1, value);
        assert.equal(warnings.length, 1, value);
        assert.match(warnings[0], new RegExp(PER_CALL_ENV));
    }
});
