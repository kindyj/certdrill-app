// generateQuestion.js — reusable question generation logic

const OpenAI = require('openai');
const fs = require('fs');
const path = require('path');

const fetchTopYouTubeVideo = require('./callYoutube');
const fetchTopYouTubeVideoShort = require('./callYoutubeShort');
const { STORED_ENDPOINT } = require('./aiJobHealth');
const { askClaude, ClaudeCallError } = require('./claude');
const { findDuplicate } = require('./duplicateCheck');
const { httpUrl } = require('./httpUrl');
const { QUESTIONS_SCHEMA, candidateProblem } = require('./questionCandidate');
const { buildQuestionPrompt } = require('./questionPrompt');
const { getQuestionsPerCall } = require('./questionsPerCall');
const { pickSubtopicForGeneration } = require('./subtopicForGeneration');
const { isGenerationPaused, GenerationPausedError } = require('./generationPause');
const { claimScheduledSlot } = require('./scheduledGenerationCount');

// A scheduled call that stored nothing, because every question repeated an existing one
// or was malformed, tries once more. Each attempt is a paid model call. A user's request
// gets one attempt: a second model call would outlast the time the Study page waits.
const SCHEDULED_ATTEMPTS = 2;

// The Study page stops waiting after 90 seconds, and the embeddings and the video
// lookups come after the model's answer.
const USER_DEADLINE_MS = 70 * 1000;
const SCHEDULED_DEADLINE_MS = 180 * 1000;

/**
 * Generates questions for the given topic and inserts them into the database. One model
 * call (./claude.js, with web search) returns them all: a scheduled job asks for
 * SCHEDULED_QUESTIONS_PER_CALL (./questionsPerCall.js), a user's request for one.
 * Each one is checked against the topic's questions and against the others accepted
 * from the same call.
 * A topic with linked subtopics gets its questions for the emptiest of them
 * (./subtopicForGeneration.js): each carries that subtopic, so every topic
 * linked to it serves it, and is checked against the subtopic's questions,
 * whichever topic they were generated for, as well as the topic's own untagged ones.
 * @param {object} pool - pg Pool
 * @param {number|string} topicId - topics.id
 * @param {object} [options]
 * @param {string|null} [options.source] - the scheduled job calling, or null for a user's request
 * @param {number} [options.maxQuestions] - ask for no more than this, when the topic is short of fewer
 * @returns {Promise<object[]>} the inserted questions rows, at least one
 * @throws {Error('too_similar')} if nothing was stored because questions repeated ones the topic (or
 *   subtopic) already has (./duplicateCheck.js)
 * @throws {ClaudeCallError} if the model gave no usable answer
 * @throws {GenerationPausedError} if QUESTION_GENERATION_PAUSED is set
 * @throws {ScheduledCapReachedError} if `source` is a scheduled job and today's
 *   SCHEDULED_GENERATION_DAILY_CAP is used up
 */
async function generateQuestion(pool, topicId, { source = null, maxQuestions = Infinity } = {}) {
    // The choke point for the pause switch (see ./generationPause.js). It sits
    // ABOVE `startTime` and the try, and that placement is load-bearing: the
    // `finally` below inserts an ai_usage row whenever `source` is set, so a
    // guard INSIDE the try would log a phantom "cron_deficit ran" row on every
    // paused tick — spend records for spend that never happened.
    if (isGenerationPaused()) throw new GenerationPausedError();

    // The choke point for the scheduled jobs' daily cap (./scheduledGenerationCount.js),
    // above the try for the same reason: a refused call must not reach the finally.
    // When it admits a scheduled call it has already written that call's ai_usage
    // row, so the finally fills in the duration instead of inserting a second row.
    // Returns null for a call the cap does not cover (a user's request, or no cap set).
    const claimedUsageId = await claimScheduledSlot(pool, source);

    const startTime = Date.now();
    const stored = [];
    try {
    let topicName;

    // Get the topic name from the database
    const topicResult = await pool.query('SELECT * FROM topics WHERE id = $1 AND deleted_at IS NULL', [topicId]);
    if (!topicResult.rows[0]) throw new Error('topic_not_found');
    topicName = topicResult.rows[0].name;
    console.log(`Generating for topic: ${topicName} (id: ${topicId})`);

    const subtopic = await pickSubtopicForGeneration(pool, topicId);
    if (subtopic) console.log(`Generating for subtopic: ${subtopic.name} (id: ${subtopic.id})`);

    // Fetch existing questions + embeddings for dedup: the subtopic's, whichever
    // topic generated them, together with the topic's own untagged ones; or, with
    // no subtopic, the topic's. Exclude soft-deleted (issue #61) so a regenerated
    // replacement isn't rejected as a duplicate of the bad question it's meant to
    // replace.
    const existingResult = subtopic
        ? await pool.query(
            'SELECT id, question_text, correct_answer, embedding FROM questions WHERE (subtopic_id = $1 OR (topic_id = $2 AND subtopic_id IS NULL)) AND deleted_at IS NULL',
            [subtopic.id, topicId]
        )
        : await pool.query(
            'SELECT id, question_text, correct_answer, embedding FROM questions WHERE topic_id = $1 AND deleted_at IS NULL',
            [topicId]
        );
    const existingQuestions = existingResult.rows;

    const promptTemplate = fs.readFileSync(
        path.join(__dirname, '..', 'prompts', 'NewQuestionPromptV2.txt'), 'utf8'
    );
    const subtopicFocusTemplate = fs.readFileSync(
        path.join(__dirname, '..', 'prompts', 'NewQuestionSubtopicFocus.txt'), 'utf8'
    );

    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const embedTexts = async (texts) => {
        const embeddingResponse = await openai.embeddings.create({
            model: 'text-embedding-3-small',
            input: texts,
        }, { timeout: 15000 });
        return embeddingResponse.data.map(d => d.embedding);
    };

    // The model is shown what the topic already has, and a question that repeats one of
    // those (./duplicateCheck.js) is thrown away. On a second attempt the rejected ones
    // are added to what it must avoid.
    const questionsToAvoid = existingQuestions.map(q => ({
        question_text: q.question_text,
        correct_answer: q.correct_answer,
    }));

    const count = source ? Math.max(1, Math.min(getQuestionsPerCall(), maxQuestions, subtopic?.room ?? Infinity)) : 1;
    const maxAttempts = source ? SCHEDULED_ATTEMPTS : 1;
    const accepted = [];
    let repeats = 0;
    for (let attempt = 1; attempt <= maxAttempts && accepted.length === 0; attempt++) {
        const answer = await askClaude({
            caller: 'generation',
            prompt: buildQuestionPrompt(promptTemplate, topicName, questionsToAvoid, subtopic, subtopicFocusTemplate, count),
            schema: QUESTIONS_SCHEMA,
            deadlineMs: source ? SCHEDULED_DEADLINE_MS : USER_DEADLINE_MS,
        });

        const candidates = answer.questions.slice(0, count).filter((candidate) => {
            const problem = candidateProblem(candidate);
            if (problem) console.warn(`[generateQuestion] dropped a malformed question for topic ${topicId}: ${problem}`);
            return !problem;
        });
        if (candidates.length === 0) continue;

        const embeddings = await embedTexts(candidates.map(c => c.question_text));
        for (const [i, candidate] of candidates.entries()) {
            const { duplicateOf, compared } = await findDuplicate({
                questionEmbedding: embeddings[i],
                correctAnswer: candidate.correct_answer,
                // The ones already accepted from this call have no id yet.
                existingQuestions: [...existingQuestions, ...accepted],
                embedTexts,
            });

            // One line for every candidate that came close in wording to something the
            // topic has, rejected or not: it is the record the two thresholds are
            // judged against later.
            if (compared.length > 0) {
                console.log(JSON.stringify({
                    type: 'duplicate_check',
                    timestamp: new Date().toISOString(),
                    topic_id: Number(topicId),
                    subtopic_id: subtopic ? subtopic.id : null,
                    attempt,
                    rejected: duplicateOf !== null,
                    question_text: candidate.question_text,
                    correct_answer: candidate.correct_answer,
                    compared,
                }));
            }

            if (duplicateOf) {
                repeats++;
                questionsToAvoid.push({
                    question_text: candidate.question_text,
                    correct_answer: candidate.correct_answer,
                });
            } else {
                accepted.push({ ...candidate, id: null, embedding: embeddings[i] });
            }
        }
    }

    if (accepted.length === 0) {
        if (repeats > 0) throw new Error('too_similar');
        throw new ClaudeCallError('unusable', 'no well-formed question in the answer');
    }

    for (const question of accepted) {
        const youtubeVideo = await fetchTopYouTubeVideo(question.youtube_keywords);
        const shortYoutubeVideo = await fetchTopYouTubeVideoShort(question.youtube_keywords);

        const { rows } = await pool.query(
            'INSERT INTO questions (question_text, options, correct_answer, explanation, topic_id, embedding, importance, difficulty, incorrect_explanations, youtube_keywords, youtube_link, short_youtube_video, example, docs_url, key_terms, subtopic_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING *',
            [
                question.question_text,
                JSON.stringify(question.options),
                question.correct_answer,
                question.explanation,
                topicId,
                question.embedding,
                question.importance,
                question.difficulty,
                JSON.stringify(question.incorrect_explanations),
                question.youtube_keywords,
                youtubeVideo?.link || null,
                shortYoutubeVideo?.link || null,
                question.example,
                httpUrl(question.docs_url),
                JSON.stringify(question.key_terms),
                subtopic ? subtopic.id : null,
            ]
        );
        stored.push(rows[0]);
    }

    return stored;
    } finally {
        if (claimedUsageId !== null) {
            pool.query(
                'UPDATE ai_usage SET duration_ms = $1 WHERE id = $2',
                [Date.now() - startTime, claimedUsageId]
            ).catch(err => console.error('[generateQuestion] ai_usage update failed:', err));
        } else if (source) {
            pool.query(
                'INSERT INTO ai_usage (user_id, endpoint, duration_ms) VALUES (NULL, $1, $2)',
                [source, Date.now() - startTime]
            ).catch(err => console.error('[generateQuestion] ai_usage insert failed:', err));
        }
        // Not a call: it says that a scheduled call stored something (./aiJobHealth.js).
        if (source && stored.length > 0) {
            pool.query(
                'INSERT INTO ai_usage (user_id, endpoint, duration_ms) VALUES (NULL, $1, $2)',
                [STORED_ENDPOINT, Date.now() - startTime]
            ).catch(err => console.error('[generateQuestion] stored-question record failed:', err));
        }
    }
}

module.exports = generateQuestion;
