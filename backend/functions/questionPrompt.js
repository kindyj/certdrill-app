// questionPrompt.js — fills the question-generation prompt template.

/**
 * @param {string} template - prompts/NewQuestionPromptV2.txt
 * @param {string} topicName
 * @param {Array<{question_text, correct_answer}>} questionsToAvoid - the topic's
 *   existing questions, plus any candidate already rejected in this call
 * @returns {string}
 */
function buildQuestionPrompt(template, topicName, questionsToAvoid) {
    const existingQuestionsText = questionsToAvoid.length === 0
        ? '(none yet)'
        : questionsToAvoid
            .map((q) => `- Question: ${q.question_text}\n  Correct answer: ${q.correct_answer}`)
            .join('\n');

    // Function replacers, so every occurrence is filled and a "$&" or "$1" inside a
    // stored question is inserted as written instead of being read as a pattern.
    return template
        .replaceAll('{{topicName}}', () => topicName)
        .replaceAll('{{existingQuestionsText}}', () => existingQuestionsText);
}

module.exports = { buildQuestionPrompt };
