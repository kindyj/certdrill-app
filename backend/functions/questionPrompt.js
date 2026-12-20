// questionPrompt.js — fills the question-generation prompt template.

/**
 * @param {string} template - prompts/NewQuestionPromptV2.txt
 * @param {string} topicName
 * @param {Array<{question_text, correct_answer}>} questionsToAvoid - the existing
 *   questions of the topic (or of the subtopic, when there is one), plus any
 *   candidate already rejected in this call
 * @param {{name: string, description: string}|null} [subtopic] - the subtopic the
 *   question is for, with `focusTemplate` (prompts/NewQuestionSubtopicFocus.txt)
 * @param {string} [focusTemplate]
 * @returns {string}
 */
function buildQuestionPrompt(template, topicName, questionsToAvoid, subtopic = null, focusTemplate = '') {
    const existingQuestionsText = questionsToAvoid.length === 0
        ? '(none yet)'
        : questionsToAvoid
            .map((q) => `- Question: ${q.question_text}\n  Correct answer: ${q.correct_answer}`)
            .join('\n');

    // Function replacers, so every occurrence is filled and a "$&" or "$1" inside a
    // stored question is inserted as written instead of being read as a pattern.
    // Without a subtopic the placeholder leaves nothing behind, so the prompt reads
    // exactly as it did before subtopics existed.
    const subtopicFocus = subtopic
        ? focusTemplate
            .replaceAll('{{subtopicName}}', () => subtopic.name)
            .replaceAll('{{subtopicDescription}}', () => (subtopic.description ? ` ${subtopic.description}` : ''))
        : '';

    return template
        .replaceAll('{{subtopicFocus}}', () => subtopicFocus)
        .replaceAll('{{topicName}}', () => topicName)
        .replaceAll('{{existingQuestionsText}}', () => existingQuestionsText);
}

module.exports = { buildQuestionPrompt };
