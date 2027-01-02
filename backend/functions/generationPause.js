// generationPause.js — the kill switch for NEW question generation and new topics.
//
// One env var, QUESTION_GENERATION_PAUSED, read at CALL time (never cached at
// require time) so flipping the App Service setting takes effect on the next
// boot without a code change or a deploy.
//
// It is consulted at three layers, deliberately:
//   1. functions/generateQuestion.js — the choke point. Every path that creates a
//      question goes through it, including any future caller, so this is the one
//      that actually guarantees no paid AI call and no new `questions` row.
//   2. The four cron entry points (generateDeficitQuestion, generateNearComplete-
//      Question, generateLowestCountQuestion, routes/dailyQuestion.js's
//      generateTodayQuestion) — so a paused tick logs one tidy skip line instead
//      of throwing an unhandled error into server.js's cron .catch() every 90
//      minutes, which would read like an outage.
//   3. routes/newQuestion.js — so a studying user who runs out of questions gets
//      an instant, explicit 503 the UI can render, not a generic failure.
//
// routes/newTopic.js checks it too and answers its own 503: a topic added while
// paused could not be filled. It creates no question, so layer 1 does not cover it.
//
// Layers 2 and 3 are ergonomics. Layer 1 is the guarantee. Do not remove layer 1
// on the grounds that the callers already check — a new caller would not.

const PAUSE_ENV = 'QUESTION_GENERATION_PAUSED';

// Recognised values. Anything SET but unrecognised pauses, and says so once:
// this switch exists to stop paid AI calls, so a typo ("flase", "paused",
// "yes please") must fail toward not spending money. Absent or explicitly OFF is
// the only way to generate.
const OFF = new Set(['', '0', 'false', 'no', 'off']);
const ON = new Set(['1', 'true', 'yes', 'on']);

// Warn once per distinct unrecognised value rather than on every call — the crons
// would otherwise emit ~50 identical lines a day.
const warnedFor = new Set();

/**
 * @param {object} [env] - defaults to process.env; injectable for tests.
 * @returns {boolean} true when new question generation is paused.
 */
function isGenerationPaused(env = process.env) {
    const raw = env[PAUSE_ENV];
    if (raw === undefined || raw === null) return false;

    const value = String(raw).trim().toLowerCase();
    if (OFF.has(value)) return false;

    if (!ON.has(value) && !warnedFor.has(value)) {
        warnedFor.add(value);
        console.warn(
            `[generation-pause] ${PAUSE_ENV}="${raw}" is not a recognised on/off value — ` +
            'treating it as PAUSED. Use true/1/yes/on to pause, or remove the variable to resume.'
        );
    }
    return true;
}

/**
 * Thrown by generateQuestion() when the switch is on. Carries a stable `code` so
 * callers can branch on it without string-matching a message, and a distinct
 * class so it is never mistaken for the `too_similar` sentinel the crons expect.
 */
class GenerationPausedError extends Error {
    constructor() {
        super('generation_paused');
        this.name = 'GenerationPausedError';
        this.code = 'generation_paused';
    }
}

/** What a paused HTTP caller is told. Rendered verbatim by StudyPage.js. */
const PAUSED_MESSAGE =
    'New question generation is paused right now. Everything already in the question bank still works.';

/** The same, for a request to add a topic. */
const TOPIC_PAUSED_MESSAGE =
    'Adding new topics is paused right now. Everything already in the question bank still works.';

module.exports = { isGenerationPaused, GenerationPausedError, PAUSED_MESSAGE, TOPIC_PAUSED_MESSAGE, PAUSE_ENV };
