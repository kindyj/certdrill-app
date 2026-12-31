// paywallSwitch.js — whether the paywall (the free daily question limit) is on.
//
// One env var, PAYWALL_ENABLED, read at CALL time (never cached at require time), the
// same rule as ./generationPause.js.
//
//   unset, or empty, 0, false, no, off  -> off
//   1, true, yes, on                    -> on
//   anything else that is set           -> off, with a warning once per distinct value.
//
// Only an explicit "on" value limits anyone. While it is off nothing is limited, counted
// or written; the limit itself is in ./freeQuestionLimit.js.

const PAYWALL_ENV = 'PAYWALL_ENABLED';

const ON = new Set(['1', 'true', 'yes', 'on']);
const OFF = new Set(['', '0', 'false', 'no', 'off']);

const warnedFor = new Set();

/**
 * @param {object} [env] - defaults to process.env; injectable for tests.
 * @returns {boolean} true when the paywall is on.
 */
function isPaywallEnabled(env = process.env) {
    const raw = env[PAYWALL_ENV];
    // Absent is decided here, before any String() call: String(undefined) is the text
    // "undefined", which would be reported below as a mistyped value.
    if (raw === undefined || raw === null) return false;

    const value = String(raw).trim().toLowerCase();
    if (ON.has(value)) return true;

    if (!OFF.has(value) && !warnedFor.has(value)) {
        warnedFor.add(value);
        console.warn(
            `[paywall] ${PAYWALL_ENV}="${raw}" is not a recognised on/off value — treating it as OFF. ` +
            'Use true/1/yes/on to switch the paywall on.'
        );
    }
    return false;
}

module.exports = { isPaywallEnabled, PAYWALL_ENV };
