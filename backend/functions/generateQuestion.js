// generateQuestion.js — reusable question generation logic

const OpenAI = require('openai');
const fs = require('fs');
const path = require('path');

const fetchTopYouTubeVideo = require('./callYoutube');
const fetchTopYouTubeVideoShort = require('./callYoutubeShort');
const { findDuplicate } = require('./duplicateCheck');
const { buildQuestionPrompt } = require('./questionPrompt');
const { pickSubtopicForGeneration } = require('./subtopicForGeneration');
const { isGenerationPaused, GenerationPausedError } = require('./generationPause');
const { claimScheduledSlot } = require('./scheduledGenerationCount');

// A scheduled job's candidate that repeats an existing question is replaced once.
// Each attempt is a paid model call. A user's request gets one attempt: a second
// model call would outlast the time the Study page waits for an answer.
const SCHEDULED_ATTEMPTS = 2;

/**
 * Generates a new question for the given topic and inserts it into the database.
 * Always uses gpt-5-mini with web search + reasoning for grounded, high-quality questions.
 * A topic with linked subtopics gets its question for the emptiest of them
 * (./subtopicForGeneration.js): the question carries that subtopic, so every topic
 * linked to it serves it, and it is checked against the subtopic's questions,
 * whichever topic they were generated for, as well as the topic's own untagged ones.
 * @param {object} pool - pg Pool
 * @param {number|string} topicId - topics.id
 * @returns {object} The inserted questions row
 * @throws {Error('too_similar')} if every attempt repeated a question the topic (or subtopic) already has
 *   (./duplicateCheck.js): two attempts for a scheduled job, one for a user's request
 * @throws {GenerationPausedError} if QUESTION_GENERATION_PAUSED is set
 * @throws {ScheduledCapReachedError} if `source` is a scheduled job and today's
 *   SCHEDULED_GENERATION_DAILY_CAP is used up
 */
async function generateQuestion(pool, topicId, { source = null } = {}) {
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
    try {
    let parsedResponse = null;
    let topicName;

    // Get the topic name from the database
    const topicResult = await pool.query('SELECT * FROM topics WHERE id = $1 AND deleted_at IS NULL', [topicId]);
    if (!topicResult.rows[0]) throw new Error('topic_not_found');
    topicName = topicResult.rows[0].name;
    console.log(`Generating question for topic: ${topicName} (id: ${topicId})`);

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

    // The model is shown what the topic already has, and a candidate that repeats
    // one of those questions (./duplicateCheck.js) is thrown away. A scheduled job
    // gets one more try, with the rejected candidate added to what it must avoid.
    const questionsToAvoid = existingQuestions.map(q => ({
        question_text: q.question_text,
        correct_answer: q.correct_answer,
    }));

    const maxAttempts = source ? SCHEDULED_ATTEMPTS : 1;
    for (let attempt = 1; attempt <= maxAttempts && !parsedResponse; attempt++) {
        const attemptStart = Date.now();
        const newQuestionPrompt = buildQuestionPrompt(promptTemplate, topicName, questionsToAvoid, subtopic, subtopicFocusTemplate);

        const requestBody = {
            model: 'gpt-5-mini',
            input: [
                {
                    role: 'user',
                    content: [{ type: 'input_text', text: newQuestionPrompt }],
                }
            ],
            reasoning: { effort: 'medium', summary: 'auto' },
            tools: [{
                type: 'web_search',
                user_location: { type: 'approximate', country: 'US' },
                search_context_size: 'medium',
            }],
        };

        const response = await openai.responses.create(requestBody, { timeout: 180000 });

        const outputItem = response.output?.find(item => item.role === 'assistant');
        const messageContent = outputItem?.content?.find(c => c.type === 'output_text')?.text?.trim();
        if (!messageContent) throw new Error('Unexpected response structure from OpenAI');

        console.log(JSON.stringify({
            type: 'ai_usage',
            timestamp: new Date().toISOString(),
            model: response.model,
            input_tokens: response.usage?.input_tokens,
            output_tokens: response.usage?.output_tokens,
            duration_ms: Date.now() - attemptStart,
        }));

        const candidate = JSON.parse(messageContent);

        const [questionEmbedding] = await embedTexts([candidate.question_text]);
        const { duplicateOf, compared } = await findDuplicate({
            questionEmbedding,
            correctAnswer: candidate.correct_answer,
            existingQuestions,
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
            questionsToAvoid.push({
                question_text: candidate.question_text,
                correct_answer: candidate.correct_answer,
            });
        } else {
            parsedResponse = candidate;
            parsedResponse.embedding = questionEmbedding;
        }
    }

    if (!parsedResponse) {
        throw new Error('too_similar');
    }

    parsedResponse.topic_id = topicId;

    // Stringify options, incorrect_explanations, and key_terms for DB storage
    parsedResponse.options = JSON.stringify(parsedResponse.options);
    parsedResponse.incorrect_explanations = JSON.stringify(parsedResponse.incorrect_explanations);
    parsedResponse.key_terms = JSON.stringify(parsedResponse.key_terms || []);

    // Fetch YouTube videos
    const youtubeVideo = await fetchTopYouTubeVideo(parsedResponse.youtube_keywords);
    const shortYoutubeVideo = await fetchTopYouTubeVideoShort(parsedResponse.youtube_keywords);

    parsedResponse.youtube_link = youtubeVideo?.link || null;
    parsedResponse.short_youtube_video = shortYoutubeVideo?.link || null;

    // Insert into database
    const insertResult = await pool.query(
        'INSERT INTO questions (question_text, options, correct_answer, explanation, topic_id, embedding, importance, difficulty, incorrect_explanations, youtube_keywords, youtube_link, short_youtube_video, example, docs_url, key_terms, subtopic_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING *',
        [
            parsedResponse.question_text,
            parsedResponse.options,
            parsedResponse.correct_answer,
            parsedResponse.explanation,
            parsedResponse.topic_id,
            parsedResponse.embedding,
            parsedResponse.importance,
            parsedResponse.difficulty,
            parsedResponse.incorrect_explanations,
            parsedResponse.youtube_keywords,
            parsedResponse.youtube_link,
            parsedResponse.short_youtube_video,
            parsedResponse.example,
            parsedResponse.docs_url || null,
            parsedResponse.key_terms,
            subtopic ? subtopic.id : null,
        ]
    );

    return insertResult.rows[0];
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
    }
}

module.exports = generateQuestion;
