const { test } = require('node:test');
const assert = require('node:assert/strict');

// Parsing table for SCHEDULED_GENERATION_DAILY_CAP.
//
// The two directions that matter: an absent or empty setting is "no cap" (the
// behaviour before the setting existed), and a value that is set but does not parse
// is 0, never "no cap" — a typo must not lift the cap.

const { getScheduledDailyCap, CAP_ENV } = require('./scheduledGenerationCap');

test('absent variable means no cap', () => {
    assert.equal(getScheduledDailyCap({}), null);
    assert.equal(getScheduledDailyCap({ [CAP_ENV]: undefined }), null);
    assert.equal(getScheduledDailyCap({ [CAP_ENV]: null }), null);
});

for (const value of ['', '   ', '\t\n']) {
    test(`${CAP_ENV}=${JSON.stringify(value)} (empty) means no cap`, () => {
        assert.equal(getScheduledDailyCap({ [CAP_ENV]: value }), null);
    });
}

for (const [value, expected] of [['0', 0], ['1', 1], ['25', 25], [' 3 ', 3], ['007', 7], ['1000000', 1000000]]) {
    test(`${CAP_ENV}=${JSON.stringify(value)} is a cap of ${expected}`, () => {
        assert.equal(getScheduledDailyCap({ [CAP_ENV]: value }), expected);
    });
}

const INVALID = ['-1', '1.5', '1.0', '+1', '1e3', 'one', 'none', 'unlimited', 'true', 'undefined', '0x10', '99999999999999999999'];
for (const value of INVALID) {
    test(`${CAP_ENV}=${JSON.stringify(value)} is treated as 0, not as no cap`, () => {
        const original = console.warn;
        console.warn = () => {};
        try {
            assert.equal(getScheduledDailyCap({ [CAP_ENV]: value }), 0);
        } finally {
            console.warn = original;
        }
    });
}

test('an invalid value warns, once per distinct value', () => {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
        getScheduledDailyCap({ [CAP_ENV]: 'not-a-number-xyz' });
        getScheduledDailyCap({ [CAP_ENV]: 'not-a-number-xyz' });
    } finally {
        console.warn = original;
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(CAP_ENV));
    assert.match(warnings[0], /treating it as 0/);
});

test('valid, empty and absent values never warn', () => {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
        for (const value of [undefined, null, '', '  ', '0', '1', '25']) getScheduledDailyCap({ [CAP_ENV]: value });
        getScheduledDailyCap({});
    } finally {
        console.warn = original;
    }
    assert.deepEqual(warnings, []);
});

test('reads process.env by default, at call time', () => {
    const before = process.env[CAP_ENV];
    try {
        delete process.env[CAP_ENV];
        assert.equal(getScheduledDailyCap(), null);
        process.env[CAP_ENV] = '1';
        assert.equal(getScheduledDailyCap(), 1, 'must not cache the value from require time');
        process.env[CAP_ENV] = '4';
        assert.equal(getScheduledDailyCap(), 4, 'must notice the value changing');
        delete process.env[CAP_ENV];
        assert.equal(getScheduledDailyCap(), null, 'must notice the variable going away');
    } finally {
        if (before === undefined) delete process.env[CAP_ENV];
        else process.env[CAP_ENV] = before;
    }
});
