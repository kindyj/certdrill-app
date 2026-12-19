// duplicateCheck.js — decides whether a freshly generated question repeats one
// the topic already has.
//
// Two questions count as the same when their wording is close AND their correct
// answers are close. Wording alone is not enough: "which metric measures time to
// detect" and "which metric measures time to contain" read almost identically and
// are different questions, and it is the answer that tells them apart.

const cosineSimilarity = require('./similarity');

const QUESTION_SIMILARITY_THRESHOLD = 0.80;
const ANSWER_SIMILARITY_THRESHOLD = 0.65;

/**
 * @param {object} args
 * @param {number[]} args.questionEmbedding - embedding of the candidate's question text
 * @param {string} args.correctAnswer - the candidate's correct answer
 * @param {Array<{id, correct_answer, embedding}>} args.existingQuestions - the questions to compare against
 * @param {(texts: string[]) => Promise<number[][]>} args.embedTexts - returns one embedding per text, in order.
 *   Called at most once, and only when some existing question's wording is close.
 * @returns {Promise<{duplicateOf: object|null, compared: Array<{id, questionSimilarity, answerSimilarity}>}>}
 *   `duplicateOf` is the existing question the candidate repeats, or null. `compared`
 *   lists every existing question whose wording was close, with both similarities.
 */
async function findDuplicate({ questionEmbedding, correctAnswer, existingQuestions, embedTexts }) {
    const closeInWording = existingQuestions
        .filter((q) => Array.isArray(q.embedding))
        .map((q) => ({ question: q, questionSimilarity: cosineSimilarity(questionEmbedding, q.embedding) }))
        .filter((c) => c.questionSimilarity >= QUESTION_SIMILARITY_THRESHOLD);
    if (closeInWording.length === 0) return { duplicateOf: null, compared: [] };

    const [candidateAnswer, ...existingAnswers] = await embedTexts(
        [correctAnswer, ...closeInWording.map((c) => c.question.correct_answer)].map(String)
    );
    const compared = closeInWording.map((c, i) => ({
        id: c.question.id,
        questionSimilarity: c.questionSimilarity,
        answerSimilarity: cosineSimilarity(candidateAnswer, existingAnswers[i]),
    }));
    const matchIndex = compared.findIndex((c) => c.answerSimilarity >= ANSWER_SIMILARITY_THRESHOLD);
    return {
        duplicateOf: matchIndex === -1 ? null : closeInWording[matchIndex].question,
        compared,
    };
}

module.exports = { findDuplicate, QUESTION_SIMILARITY_THRESHOLD, ANSWER_SIMILARITY_THRESHOLD };
