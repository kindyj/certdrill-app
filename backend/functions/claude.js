// claude.js — the one place the backend asks Claude for an answer.
//
// Every caller sends one prompt and a JSON schema and gets the parsed object back.
// Which model answers, and whether it may search the web, is set per caller in
// ./claudeModels.js. Tests replace '@anthropic-ai/sdk' (./claudeSdk.testutil.js),
// so no test makes a paid call.

const fs = require('fs');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');
const { claudeSettings } = require('./claudeModels');
const { fillTemplate } = require('./fillTemplate');

const SYSTEM_TEMPLATE = fs.readFileSync(path.join(__dirname, '..', 'prompts', 'ClaudeSystem.txt'), 'utf8').trim();

// Thinking counts toward this as well as the answer.
const MAX_TOKENS = 16000;

// A turn with web search can pause and has to be sent back to continue.
const MAX_CONTINUATIONS = 5;

/**
 * A call that produced no usable answer. `code` is one of
 *   timeout   - the deadline passed
 *   refusal   - the model declined
 *   truncated - the answer hit MAX_TOKENS
 *   unusable  - anything else that is not the JSON asked for
 * An error answered by the API itself (401, 429, 500...) is the SDK's own error, with
 * its `status`.
 */
class ClaudeCallError extends Error {
    constructor(code, detail) {
        super(`claude_${code}${detail ? `: ${detail}` : ''}`);
        this.name = 'ClaudeCallError';
        this.code = code;
    }
}

function parseAnswer(response) {
    if (response.stop_reason === 'refusal') {
        throw new ClaudeCallError('refusal', response.stop_details?.category);
    }
    if (response.stop_reason === 'max_tokens') throw new ClaudeCallError('truncated');
    if (response.stop_reason !== 'end_turn') throw new ClaudeCallError('unusable', `stop_reason ${response.stop_reason}`);

    // With web search there can be text before the answer: the JSON is the last text block.
    const text = response.content.filter((block) => block.type === 'text').at(-1)?.text;
    if (!text) throw new ClaudeCallError('unusable', 'no text in the answer');
    try {
        return JSON.parse(text);
    } catch (_) {
        throw new ClaudeCallError('unusable', 'the answer is not JSON');
    }
}

/**
 * @param {object} args
 * @param {string} args.caller - a key of CALLERS in ./claudeModels.js
 * @param {string} args.prompt
 * @param {object} args.schema - JSON schema of the answer
 * @param {number} args.deadlineMs - the longest the whole call may take, retries and
 *   continuations included
 * @returns {Promise<object>} the parsed answer
 * @throws {ClaudeCallError}
 */
async function askClaude({ caller, prompt, schema, deadlineMs }) {
    const { model, effort, maxSearches } = claudeSettings(caller);
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1 });
    const signal = AbortSignal.timeout(deadlineMs);

    const request = {
        model,
        max_tokens: MAX_TOKENS,
        system: fillTemplate(SYSTEM_TEMPLATE, { today: new Date().toISOString().slice(0, 10) }),
        output_config: { effort, format: { type: 'json_schema', schema } },
        ...(maxSearches > 0 && {
            tools: [{
                type: 'web_search_20260318',
                name: 'web_search',
                max_uses: maxSearches,
                // Results go straight to the model. Through code execution (the default) it lost
                // them, repeated the search until max_uses, and answered from memory.
                allowed_callers: ['direct'],
                user_location: { type: 'approximate', country: 'US' },
            }],
        }),
    };

    const startTime = Date.now();
    const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, web_searches: 0 };
    const messages = [{ role: 'user', content: prompt }];
    let stopReason = null;
    let container;
    try {
        for (let sent = 0; sent <= MAX_CONTINUATIONS; sent++) {
            const response = await client.messages.create(
                { ...request, messages, ...(container && { container }) },
                { signal, timeout: deadlineMs },
            );
            stopReason = response.stop_reason;
            usage.input_tokens += response.usage?.input_tokens ?? 0;
            usage.output_tokens += response.usage?.output_tokens ?? 0;
            usage.cache_read_tokens += response.usage?.cache_read_input_tokens ?? 0;
            usage.cache_write_tokens += response.usage?.cache_creation_input_tokens ?? 0;
            usage.web_searches += response.usage?.server_tool_use?.web_search_requests ?? 0;

            if (stopReason !== 'pause_turn') return parseAnswer(response);
            messages.push({ role: 'assistant', content: response.content });
            container = response.container?.id ?? container;
        }
        throw new ClaudeCallError('unusable', 'still paused after the last continuation');
    } catch (err) {
        if (signal.aborted) throw new ClaudeCallError('timeout', `no answer in ${deadlineMs} ms`);
        throw err;
    } finally {
        console.log(JSON.stringify({
            type: 'ai_usage',
            timestamp: new Date().toISOString(),
            caller,
            model,
            ...usage,
            stop_reason: stopReason,
            duration_ms: Date.now() - startTime,
        }));
    }
}

/**
 * Says why an AI provider did not answer, for a job that skips its run on it.
 * @returns {string|null} null for an error that is not a timeout or a refused account
 */
function describeAiOutage(err) {
    if ((err instanceof ClaudeCallError && err.code === 'timeout')
        || err.constructor?.name === 'APIConnectionTimeoutError' || err.code === 'ETIMEDOUT') {
        return 'AI call timed out';
    }
    if ([401, 402, 403, 429].includes(err.status)) return `AI provider billing/auth error (HTTP ${err.status})`;
    return null;
}

module.exports = { askClaude, ClaudeCallError, describeAiOutage };
