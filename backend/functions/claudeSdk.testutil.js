// A stand-in for '@anthropic-ai/sdk', so no test makes a paid call. Not a test file
// itself (node --test does not pick up *.testutil.js).
//
// Call installFakeClaude() BEFORE requiring the module under test: ./claude.js binds
// the SDK when it is loaded. `claude.requests` records what was asked, which only this
// stand-in fills, so a test that asserts on it fails loudly if the order is wrong.

/** A complete answer whose text is `answer` as JSON (or as is, for a string). */
const response = (answer, overrides = {}) => ({
    model: 'stub',
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
    content: [{ type: 'text', text: typeof answer === 'string' ? answer : JSON.stringify(answer) }],
    ...overrides,
});

function installFakeClaude() {
    const claude = {
        requests: [],                  // { body, options, prompt } for every call
        prompts: () => claude.requests.map((r) => r.prompt),
        // What the next calls return: an async function of the request, returning a
        // response (see `response`) or throwing. Set by each test.
        reply: async () => { throw new Error('the model was called without a scripted reply'); },
        /** Answers with these objects in turn, then throws. */
        script(answers) {
            const queue = [...answers];
            claude.reply = async () => {
                if (queue.length === 0) throw new Error('the model was called more often than the test scripted');
                return response(queue.shift());
            };
        },
    };
    class FakeAnthropic {
        constructor() {
            this.messages = {
                create: async (body, options) => {
                    // The caller appends to its messages array, so keep a copy as sent.
                    const sent = structuredClone(body);
                    const request = { body: sent, options, prompt: sent.messages[0].content };
                    claude.requests.push(request);
                    return claude.reply(request);
                },
            };
        }
    }
    const filename = require.resolve('@anthropic-ai/sdk');
    require.cache[filename] = { id: filename, filename, loaded: true, exports: FakeAnthropic };
    return claude;
}

module.exports = { installFakeClaude, response };
