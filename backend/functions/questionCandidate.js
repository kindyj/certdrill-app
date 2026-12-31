// questionCandidate.js — the shape a generated question must have.

const text = { type: 'string' };
const strings = { type: 'array', items: text };

const QUESTION = {
    type: 'object',
    properties: {
        question_text: text,
        options: strings,
        correct_answer: text,
        explanation: text,
        incorrect_explanations: strings,
        difficulty: { type: 'integer' },
        importance: { type: 'integer' },
        youtube_keywords: text,
        example: text,
        docs_url: text,
        key_terms: {
            type: 'array',
            items: {
                type: 'object',
                properties: { term: text, definition: text },
                required: ['term', 'definition'],
                additionalProperties: false,
            },
        },
    },
    additionalProperties: false,
};
QUESTION.required = Object.keys(QUESTION.properties);

/** The JSON schema of a generation call's answer. */
const QUESTIONS_SCHEMA = {
    type: 'object',
    properties: { questions: { type: 'array', items: QUESTION } },
    required: ['questions'],
    additionalProperties: false,
};

const between = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;

/**
 * What the schema cannot say: list lengths, ranges, and that the answer is an option.
 * @returns {string|null} what is wrong with the question, or null
 */
function candidateProblem(q) {
    if (!q.question_text.trim()) return 'no question text';
    if (q.options.length !== 4 || new Set(q.options).size !== 4) return 'not four different options';
    if (!q.options.includes(q.correct_answer)) return 'the correct answer is not one of the options';
    if (q.incorrect_explanations.length !== 3) return 'not three wrong-answer explanations';
    if (!between(q.difficulty, 1, 10)) return 'difficulty is not from 1 to 10';
    if (!between(q.importance, 1, 3)) return 'importance is not from 1 to 3';
    return null;
}

module.exports = { QUESTIONS_SCHEMA, candidateProblem };
