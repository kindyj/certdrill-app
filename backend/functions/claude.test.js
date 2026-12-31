const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { installFakeClaude, response } = require('./claudeSdk.testutil');
const claude = installFakeClaude();
const { askClaude, ClaudeCallError, describeAiOutage } = require('./claude');
const { CALLERS, claudeSettings } = require('./claudeModels');

const SCHEMA = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
const ask = (overrides = {}) => askClaude({ caller: 'generation', prompt: 'the prompt', schema: SCHEMA, deadlineMs: 5000, ...overrides });
const failsWith = (code) => (err) => err instanceof ClaudeCallError && err.code === code;

let lines = [];
const originalLog = console.log;
beforeEach(() => {
    claude.requests.length = 0;
    lines = [];
    console.log = (line) => lines.push(line);
});
test.afterEach(() => { console.log = originalLog; });
const usageLine = () => JSON.parse(lines.find((l) => l.includes('"ai_usage"')));

test('sends the prompt, the schema and the date, and returns the parsed answer', async () => {
    claude.script([{ ok: true }]);
    assert.deepEqual(await ask(), { ok: true });

    const [{ body, options }] = claude.requests;
    assert.deepEqual(body.messages, [{ role: 'user', content: 'the prompt' }]);
    assert.deepEqual(body.output_config.format, { type: 'json_schema', schema: SCHEMA });
    assert.match(body.system, new RegExp(new Date().toISOString().slice(0, 10)));
    assert.doesNotMatch(body.system, /\{\{/);
    assert.equal(options.timeout, 5000);
});

test('the search tool is sent only for a caller that searches, with its limit', async () => {
    claude.script([{ ok: true }, { ok: true }]);
    await ask();
    await ask({ caller: 'newTopic' });

    const [searching, plain] = claude.requests.map((r) => r.body);
    assert.equal(searching.tools.length, 1);
    assert.equal(searching.tools[0].name, 'web_search');
    assert.equal(searching.tools[0].max_uses, CALLERS.generation.maxSearches);
    // Searched from inside code execution, results were lost and the search repeated until max_uses.
    assert.deepEqual(searching.tools[0].allowed_callers, ['direct']);
    assert.equal(plain.tools, undefined);
});

test('the answer is the last text block, after any text written before a search', async () => {
    claude.reply = async () => response(null, {
        content: [
            { type: 'text', text: 'Let me search.' },
            { type: 'server_tool_use', id: 's', name: 'web_search', input: {} },
            { type: 'web_search_tool_result', tool_use_id: 's', content: [] },
            { type: 'text', text: '{"ok":true}' },
        ],
    });
    assert.deepEqual(await ask(), { ok: true });
});

test('a paused turn is sent back unchanged, in its container, and the usage of both is counted', async () => {
    const paused = [{ type: 'server_tool_use', id: 's', name: 'web_search', input: {} }];
    const usage = (input_tokens, web_search_requests) => ({ input_tokens, output_tokens: 1, server_tool_use: { web_search_requests } });
    const replies = [
        response(null, { stop_reason: 'pause_turn', content: paused, container: { id: 'box' }, usage: usage(10, 2) }),
        response({ ok: true }, { usage: usage(30, 1) }),
    ];
    claude.reply = async () => replies.shift();

    assert.deepEqual(await ask(), { ok: true });
    assert.equal(claude.requests.length, 2);
    assert.equal(claude.requests[0].body.container, undefined);
    assert.deepEqual(claude.requests[1].body.messages, [{ role: 'user', content: 'the prompt' }, { role: 'assistant', content: paused }]);
    assert.equal(claude.requests[1].body.container, 'box');
    assert.equal(usageLine().input_tokens, 40);
    assert.equal(usageLine().web_searches, 3);
});

test('a turn that never stops pausing ends in an error, not an endless loop', async () => {
    claude.reply = async () => response(null, { stop_reason: 'pause_turn', content: [] });
    await assert.rejects(ask(), failsWith('unusable'));
    assert.equal(claude.requests.length, 6);
});

for (const [stop_reason, code] of [['refusal', 'refusal'], ['max_tokens', 'truncated'], ['schema_enforcement_failed', 'unusable']]) {
    test(`stop_reason ${stop_reason} is an error even when the text parses`, async () => {
        claude.reply = async () => response({ ok: true }, { stop_reason });
        await assert.rejects(ask(), failsWith(code));
        assert.equal(usageLine().stop_reason, stop_reason, 'the call is still in the usage log');
    });
}

test('an answer that is not JSON, or has no text, is unusable', async () => {
    claude.reply = async () => response('not json');
    await assert.rejects(ask(), failsWith('unusable'));
    claude.reply = async () => response(null, { content: [] });
    await assert.rejects(ask(), failsWith('unusable'));
});

test('the deadline bounds the whole call, continuations included', async () => {
    claude.reply = ({ options }) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(response(null, { stop_reason: 'pause_turn', content: [] })), 60);
        options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('Request was aborted.')); });
    });
    await assert.rejects(ask({ deadlineMs: 100 }), failsWith('timeout'));
    assert.equal(claude.requests.length, 2, 'the first pause was continued, and the deadline ended the second');
});

test("an error from the API keeps its status", async () => {
    claude.reply = async () => { throw Object.assign(new Error('nope'), { status: 401 }); };
    await assert.rejects(ask(), (err) => err.status === 401);
});

test('each caller has its own model setting, read at call time; unset or blank is the default', () => {
    const names = Object.values(CALLERS).map((c) => c.env);
    assert.equal(new Set(names).size, names.length);
    for (const [caller, { env, model }] of Object.entries(CALLERS)) {
        assert.equal(claudeSettings(caller, {}).model, model);
        assert.equal(claudeSettings(caller, { [env]: '  ' }).model, model);
        assert.equal(claudeSettings(caller, { [env]: ' claude-other ' }).model, 'claude-other');
    }
    assert.throws(() => claudeSettings('nobody', {}), /unknown Claude caller/);
});

test('describeAiOutage names a timeout and a refused account, and nothing else', () => {
    assert.match(describeAiOutage(new ClaudeCallError('timeout')), /timed out/);
    class APIConnectionTimeoutError extends Error {}
    assert.match(describeAiOutage(new APIConnectionTimeoutError()), /timed out/);
    for (const status of [401, 402, 403, 429]) assert.match(describeAiOutage({ status }), new RegExp(`HTTP ${status}`));
    assert.equal(describeAiOutage(new ClaudeCallError('refusal')), null);
    assert.equal(describeAiOutage(Object.assign(new Error('x'), { status: 500 })), null);
});
