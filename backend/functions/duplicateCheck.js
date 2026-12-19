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
 * @returns {Promise<object|null>} the existing question the candidate repeats, or null
 */
async function findDuplicate({ questionEmbedding, correctAnswer, existingQuestions, embedTexts }) {
    const closeInWording = existingQuestions.filter((q) =>
        Array.isArray(q.embedding)
        && cosineSimilarity(questionEmbedding, q.embedding) >= QUESTION_SIMILARITY_THRESHOLD
    );
    if (closeInWording.length === 0) return null;

    const [candidateAnswer, ...existingAnswers] = await embedTexts(
        [correctAnswer, ...closeInWording.map((q) => q.correct_answer)].map(String)
    );
    const match = closeInWording.find((q, i) =>
        cosineSimilarity(candidateAnswer, existingAnswers[i]) >= ANSWER_SIMILARITY_THRESHOLD
    );
    return match || null;
}

module.exports = { findDuplicate, QUESTION_SIMILARITY_THRESHOLD, ANSWER_SIMILARITY_THRESHOLD };
