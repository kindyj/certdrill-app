// scheduledGenerationCap.js — how many generation calls the scheduled jobs may make
// per UTC day, all four together (a call that creates no question still counts).
//
// One env var, SCHEDULED_GENERATION_DAILY_CAP, read at CALL time (never cached at
// require time), so changing the App Service setting takes effect without a code
// change or a deploy — the same rule as ./generationPause.js.
//
//   unset, or empty        -> null: no cap (behaviour without the setting)
//   a whole number >= 0    -> that cap; 0 means the scheduled jobs make no calls
//   anything else that is set (negative, a fraction, text, a number too large to
//   hold exactly) -> 0, with a warning once per distinct value. A value that does
//   not parse must never read as "no cap".
//
// The cap applies to the scheduled jobs only. A user's own Generate request is
// bounded by its limiter and checkQuota, not by this. How the day's count is
// taken and enforced lives in ./scheduledGenerationCount.js.

const CAP_ENV = 'SCHEDULED_GENERATION_DAILY_CAP';

const warnedFor = new Set();

/**
 * @param {object} [env] - defaults to process.env; injectable for tests.
 * @returns {number|null} the daily cap, or null when there is none.
 */
function getScheduledDailyCap(env = process.env) {
    const raw = env[CAP_ENV];
    // Absent is decided here, before any String() call: String(undefined) is the
    // text "undefined", which would fall through to the invalid branch below and
    // turn "no setting" into a cap of 0.
    if (raw === undefined || raw === null) return null;

    const value = String(raw).trim();
    if (value === '') return null;

    if (/^\d+$/.test(value)) {
        const cap = Number(value);
        if (Number.isSafeInteger(cap)) return cap;
    }

    if (!warnedFor.has(value)) {
        warnedFor.add(value);
        console.warn(
            `[scheduled-generation-cap] ${CAP_ENV}="${raw}" is not a whole number of 0 or more — ` +
            'treating it as 0, so the scheduled jobs create no questions. ' +
            'Set a whole number, or remove the variable for no cap.'
        );
    }
    return 0;
}

module.exports = { getScheduledDailyCap, CAP_ENV };
