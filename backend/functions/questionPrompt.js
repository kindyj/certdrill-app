// questionPrompt.js — fills the question-generation prompt template.

// Fills every {{name}} in `template` that `values` has, in one pass: text that is
// put in is never searched again, so a "{{...}}" or a "$&" inside a stored
// question or a subtopic's name stays as written.
const fill = (template, values) => template.replace(
    /\{\{(\w+)\}\}/g,
    (placeholder, name) => (Object.hasOwn(values, name) ? values[name] : placeholder)
);

// "Name" and "Description" each as one sentence, whatever punctuation they came with.
const sentence = (text) => {
    const trimmed = String(text || '').trim().replace(/[.\s]+$/, '');
    return trimmed ? `${trimmed}.` : '';
};

/**
 * @param {string} template - prompts/NewQuestionPromptV2.txt
 * @param {string} topicName
 * @param {Array<{question_text, correct_answer}>} questionsToAvoid - the existing
 *   questions the candidate must not repeat, plus any candidate already rejected
 *   in this call
 * @param {{name: string, description: string}|null} [subtopic] - the subtopic the
 *   question is for
 * @param {string} [focusTemplate] - prompts/NewQuestionSubtopicFocus.txt, needed
 *   with `subtopic`
 * @returns {string}
 */
function buildQuestionPrompt(template, topicName, questionsToAvoid, subtopic = null, focusTemplate = '') {
    const existingQuestionsText = questionsToAvoid.length === 0
        ? '(none yet)'
        : questionsToAvoid
            .map((q) => `- Question: ${q.question_text}\n  Correct answer: ${q.correct_answer}`)
            .join('\n');

    // Without a subtopic the placeholder leaves nothing behind, so the prompt reads
    // exactly as it did before subtopics existed.
    const subtopicFocus = subtopic
        ? fill(focusTemplate.trimEnd(), {
            topicName,
            subtopicName: sentence(subtopic.name),
            subtopicDescription: subtopic.description && sentence(subtopic.description) ? ` ${sentence(subtopic.description)}` : '',
        })
        : '';

    return fill(template, { topicName, existingQuestionsText, subtopicFocus });
}

module.exports = { buildQuestionPrompt };
