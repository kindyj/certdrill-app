// reviewQuestion.js — asks the model whether a stored question is still correct.
// The nightly job (./validityCheck.js) and the admin's check (routes/adminQuestions.js)
// both ask here, and each writes its own record of the answer.

const fs = require('fs');
const path = require('path');
const { askClaude, ClaudeCallError } = require('./claude');
const { fillTemplate } = require('./fillTemplate');
const { httpUrl } = require('./httpUrl');

const TEMPLATE = fs.readFileSync(path.join(__dirname, '..', 'prompts', 'QuestionValidityCheck.txt'), 'utf8');

// A question passes above this answer score (issue #61).
const PASS_ABOVE = 89;

const SCHEMA = {
    type: 'object',
    properties: {
        Question_validity: { type: 'integer' },
        Answer_validity: { type: 'integer' },
        Explanation: { type: 'string' },
        Correct_answer: { type: 'string' },
        docs_url: { type: 'string' },
    },
    required: ['Question_validity', 'Answer_validity', 'Explanation', 'Correct_answer', 'docs_url'],
    additionalProperties: false,
};

/**
 * @param {{topic_name: string, question_text: string, correct_answer: string}} question
 * @param {{caller: string, deadlineMs: number}} options - see ./claude.js
 * @returns {Promise<{result: object, passed: boolean, docsUrl: string|null}>} `result` is
 *   the model's answer as given
 * @throws {ClaudeCallError} when there is no answer, or its score is not from 0 to 100:
 *   a question is never withdrawn on that
 */
async function reviewQuestion(question, { caller, deadlineMs }) {
    const result = await askClaude({
        caller,
        prompt: fillTemplate(TEMPLATE, {
            topic_name: question.topic_name,
            Question_text: question.question_text,
            Answer_text: question.correct_answer,
        }),
        schema: SCHEMA,
        deadlineMs,
    });
    const score = result.Answer_validity;
    if (!Number.isInteger(score) || score < 0 || score > 100) {
        throw new ClaudeCallError('unusable', `an answer score of ${score}`);
    }
    return { result, passed: score > PASS_ABOVE, docsUrl: httpUrl(result.docs_url) };
}

module.exports = { reviewQuestion };
