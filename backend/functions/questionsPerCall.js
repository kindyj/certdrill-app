// questionsPerCall.js — how many questions one scheduled generation call asks for.
//
// One env var, SCHEDULED_QUESTIONS_PER_CALL, read at CALL time, so changing the App
// Service setting takes effect without a code change or a deploy.
//
//   unset, or empty             -> the default
//   a whole number from 1 to 10 -> that many
//   anything else that is set   -> 1, with a warning once per distinct value
//
// The daily cap (./scheduledGenerationCap.js) counts calls, so a day's questions are at
// most the cap times this. A user's own Generate request always asks for one question.

const PER_CALL_ENV = 'SCHEDULED_QUESTIONS_PER_CALL';
const DEFAULT_PER_CALL = 3;
const MAX_PER_CALL = 10;

const warnedFor = new Set();

/**
 * @param {object} [env] - defaults to process.env; injectable for tests.
 * @returns {number}
 */
function getQuestionsPerCall(env = process.env) {
    const value = String(env[PER_CALL_ENV] ?? '').trim();
    if (value === '') return DEFAULT_PER_CALL;
    if (/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= MAX_PER_CALL) return Number(value);

    if (!warnedFor.has(value)) {
        warnedFor.add(value);
        console.warn(`[questions-per-call] ${PER_CALL_ENV}="${value}" is not a whole number from 1 to ${MAX_PER_CALL} — asking for 1 question per call.`);
    }
    return 1;
}

module.exports = { getQuestionsPerCall, PER_CALL_ENV, DEFAULT_PER_CALL, MAX_PER_CALL };
