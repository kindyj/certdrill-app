const { test } = require('node:test');
const assert = require('node:assert/strict');

// Parsing table for PAYWALL_ENABLED: only an explicit "on" value switches the paywall on.

const { isPaywallEnabled, PAYWALL_ENV } = require('./paywallSwitch');

const ON = ['true', 'TRUE', 'True', '1', 'yes', 'YES', 'on', ' true ', '\ttrue\n'];
const OFF = ['false', 'FALSE', '0', 'no', 'off', '', '   '];
const UNRECOGNISED = ['ture', 'enabled', 'yes please', '2', 'null', 'undefined'];

function captureWarnings(fn) {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
        fn();
    } finally {
        console.warn = original;
    }
    return warnings;
}

test('absent variable means the paywall is off, without a warning', () => {
    const warnings = captureWarnings(() => {
        assert.equal(isPaywallEnabled({}), false);
        assert.equal(isPaywallEnabled({ [PAYWALL_ENV]: undefined }), false);
        assert.equal(isPaywallEnabled({ [PAYWALL_ENV]: null }), false);
    });
    assert.deepEqual(warnings, []);
});

for (const [values, expected] of [[ON, true], [OFF, false]]) {
    for (const value of values) {
        test(`${PAYWALL_ENV}=${JSON.stringify(value)} is ${expected ? 'on' : 'off'}, without a warning`, () => {
            const warnings = captureWarnings(() => assert.equal(isPaywallEnabled({ [PAYWALL_ENV]: value }), expected));
            assert.deepEqual(warnings, []);
        });
    }
}

for (const value of UNRECOGNISED) {
    test(`${PAYWALL_ENV}=${JSON.stringify(value)} is off, with one warning`, () => {
        const warnings = captureWarnings(() => {
            assert.equal(isPaywallEnabled({ [PAYWALL_ENV]: value }), false);
            assert.equal(isPaywallEnabled({ [PAYWALL_ENV]: value }), false);
        });
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /PAYWALL_ENABLED/);
        assert.match(warnings[0], /OFF/);
    });
}

test('reads process.env by default, at call time', () => {
    const before = process.env[PAYWALL_ENV];
    try {
        delete process.env[PAYWALL_ENV];
        assert.equal(isPaywallEnabled(), false);
        process.env[PAYWALL_ENV] = 'true';
        assert.equal(isPaywallEnabled(), true, 'must not cache the value from require time');
        delete process.env[PAYWALL_ENV];
        assert.equal(isPaywallEnabled(), false, 'must notice the variable going away');
    } finally {
        if (before === undefined) delete process.env[PAYWALL_ENV];
        else process.env[PAYWALL_ENV] = before;
    }
});
