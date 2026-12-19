const { test } = require('node:test');
const assert = require('node:assert/strict');

// Parsing truth table for the QUESTION_GENERATION_PAUSED switch.
//
// The trap this pins: `!!process.env.QUESTION_GENERATION_PAUSED` would treat the
// string "false" as paused, so setting it to false to RESUME would leave
// generation off forever with nothing in the logs to say why. The mirrored trap
// is a permissive parse that treats "flase" as "not paused" and quietly resumes
// paid OpenAI calls. Both directions are asserted below.

const { isGenerationPaused, GenerationPausedError, PAUSE_ENV } = require('./generationPause');

const PAUSED = ['true', 'TRUE', 'True', '1', 'yes', 'YES', 'on', ' true ', '\ttrue\n'];
const RUNNING = ['false', 'FALSE', '0', 'no', 'off', '', '   '];
// Set, but not a value we recognise: pauses, because the switch guards spend.
const UNRECOGNISED = ['flase', 'paused', 'maybe', 'yes please', '2', 'null'];

test('absent variable means generation runs', () => {
    assert.equal(isGenerationPaused({}), false);
    assert.equal(isGenerationPaused({ [PAUSE_ENV]: undefined }), false);
    assert.equal(isGenerationPaused({ [PAUSE_ENV]: null }), false);
});

for (const value of PAUSED) {
    test(`${PAUSE_ENV}=${JSON.stringify(value)} pauses`, () => {
        assert.equal(isGenerationPaused({ [PAUSE_ENV]: value }), true);
    });
}

for (const value of RUNNING) {
    test(`${PAUSE_ENV}=${JSON.stringify(value)} does NOT pause`, () => {
        assert.equal(isGenerationPaused({ [PAUSE_ENV]: value }), false);
    });
}

for (const value of UNRECOGNISED) {
    test(`${PAUSE_ENV}=${JSON.stringify(value)} pauses (unrecognised fails safe)`, () => {
        assert.equal(isGenerationPaused({ [PAUSE_ENV]: value }), true);
    });
}

test('an unrecognised value warns, and warns only once for that value', () => {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
        isGenerationPaused({ [PAUSE_ENV]: 'definitely-not-a-boolean' });
        isGenerationPaused({ [PAUSE_ENV]: 'definitely-not-a-boolean' });
    } finally {
        console.warn = original;
    }
    assert.equal(warnings.length, 1, 'should warn exactly once per distinct value');
    assert.match(warnings[0], /not a recognised on\/off value/);
    assert.match(warnings[0], /PAUSED/);
});

test('recognised values never warn', () => {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
        for (const value of [...PAUSED, ...RUNNING]) isGenerationPaused({ [PAUSE_ENV]: value });
    } finally {
        console.warn = original;
    }
    assert.deepEqual(warnings, []);
});

test('reads process.env by default, at call time', () => {
    const before = process.env[PAUSE_ENV];
    try {
        delete process.env[PAUSE_ENV];
        assert.equal(isGenerationPaused(), false);
        process.env[PAUSE_ENV] = 'true';
        assert.equal(isGenerationPaused(), true, 'must not cache the value from require time');
        delete process.env[PAUSE_ENV];
        assert.equal(isGenerationPaused(), false, 'must notice the variable going away');
    } finally {
        if (before === undefined) delete process.env[PAUSE_ENV];
        else process.env[PAUSE_ENV] = before;
    }
});

test('GenerationPausedError is distinguishable from the too_similar sentinel', () => {
    const err = new GenerationPausedError();
    assert.ok(err instanceof Error);
    assert.equal(err.message, 'generation_paused');
    assert.equal(err.code, 'generation_paused');
    assert.notEqual(err.message, 'too_similar');
});
