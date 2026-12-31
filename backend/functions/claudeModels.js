// claudeModels.js — which Claude model each caller uses, and how it may search.
//
// The model is a setting per caller, read at call time, so it changes with an app
// setting and no deploy. Unset or empty means the default here. A name the API does
// not know fails every call of that caller, which /health/ai then reports.

const CALLERS = Object.freeze({
    generation:    { env: 'CLAUDE_MODEL_GENERATION',     model: 'claude-haiku-5-5', effort: 'medium', maxSearches: 3 },
    validityCheck: { env: 'CLAUDE_MODEL_VALIDITY_CHECK', model: 'claude-haiku-5-5', effort: 'medium', maxSearches: 3 },
    adminCheck:    { env: 'CLAUDE_MODEL_ADMIN_CHECK',    model: 'claude-haiku-5-5', effort: 'medium', maxSearches: 3 },
    topicCheck:    { env: 'CLAUDE_MODEL_TOPIC_CHECK',    model: 'claude-haiku-5-5', effort: 'medium', maxSearches: 3 },
    labGuide:      { env: 'CLAUDE_MODEL_LAB_GUIDE',      model: 'claude-haiku-5-5', effort: 'medium', maxSearches: 3 },
    // No search: the page waits 30 seconds for the answer.
    newTopic:      { env: 'CLAUDE_MODEL_NEW_TOPIC',      model: 'claude-haiku-5-5', effort: 'medium', maxSearches: 0 },
});

/**
 * @param {string} caller - a key of CALLERS
 * @param {object} [env] - defaults to process.env; injectable for tests
 * @returns {{model: string, effort: string, maxSearches: number}}
 */
function claudeSettings(caller, env = process.env) {
    if (!Object.hasOwn(CALLERS, caller)) throw new Error(`unknown Claude caller: ${caller}`);
    const { env: name, model, effort, maxSearches } = CALLERS[caller];
    return { model: String(env[name] ?? '').trim() || model, effort, maxSearches };
}

module.exports = { CALLERS, claudeSettings };
