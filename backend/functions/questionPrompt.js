// questionPrompt.js — fills the question-generation prompt template.

const { fillTemplate } = require('./fillTemplate');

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
 * @param {number} [count] - how many questions to ask for
 * @returns {string}
 */
function buildQuestionPrompt(template, topicName, questionsToAvoid, subtopic = null, focusTemplate = '', count = 1) {
    const existingQuestionsText = questionsToAvoid.length === 0
        ? '(none yet)'
        : questionsToAvoid
            .map((q) => `- Question: ${q.question_text}\n  Correct answer: ${q.correct_answer}`)
            .join('\n');

    // Without a subtopic the placeholder leaves nothing behind, so the prompt reads
    // exactly as it did before subtopics existed.
    const subtopicFocus = subtopic
        ? fillTemplate(focusTemplate.trimEnd(), {
            topicName,
            subtopicName: sentence(subtopic.name),
            subtopicDescription: subtopic.description && sentence(subtopic.description) ? ` ${sentence(subtopic.description)}` : '',
        })
        : '';

    const questionCount = count === 1 ? 'one new multiple-choice question' : `${count} new multiple-choice questions`;

    return fillTemplate(template, { topicName, existingQuestionsText, subtopicFocus, questionCount });
}

module.exports = { buildQuestionPrompt };
