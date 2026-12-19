// generateQuestion.js — reusable question generation logic

const OpenAI = require('openai');
const fs = require('fs');
const path = require('path');

const fetchTopYouTubeVideo = require('./callYoutube');
const fetchTopYouTubeVideoShort = require('./callYoutubeShort');
const cosineSimilarity = require('./similarity');
const { isGenerationPaused, GenerationPausedError } = require('./generationPause');
const { claimScheduledSlot } = require('./scheduledGenerationCount');

/**
 * Generates a new question for the given topic and inserts it into the database.
 * Always uses gpt-5-mini with web search + reasoning for grounded, high-quality questions.
 * @param {object} pool - pg Pool
 * @param {number|string} topicId - topics.id
 * @returns {object} The inserted questions row
 * @throws {Error('too_similar')} if the generated question is too similar to an existing one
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
    let parsedResponse;
    let topicName;

    // Get the topic name from the database
    const topicResult = await pool.query('SELECT * FROM topics WHERE id = $1 AND deleted_at IS NULL', [topicId]);
    if (!topicResult.rows[0]) throw new Error('topic_not_found');
    topicName = topicResult.rows[0].name;
    console.log(`Generating question for topic: ${topicName} (id: ${topicId})`);

    // Fetch existing questions + embeddings for dedup. Exclude soft-deleted
    // (issue #61) so a regenerated replacement isn't rejected as a duplicate of
    // the bad question it's meant to replace.
    const existingResult = await pool.query(
        'SELECT id, question_text, correct_answer, embedding FROM questions WHERE topic_id = $1 AND deleted_at IS NULL',
        [topicId]
    );
    const existingQuestions = existingResult.rows;

    const existingQuestionsText = existingQuestions.map(q => q.question_text).join('\n');

    // Read and fill prompt
    const newQuestionPromptunfilled = fs.readFileSync(
        path.join(__dirname, '..', 'prompts', 'NewQuestionPromptV2.txt'), 'utf8'
    );
    const newQuestionPrompt = newQuestionPromptunfilled
        .replace('{{topicName}}', topicName)
        .replace('{{existingQuestionsText}}', existingQuestionsText);

    // Call OpenAI

    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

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
        duration_ms: Date.now() - startTime,
    }));

    parsedResponse = JSON.parse(messageContent);
    parsedResponse.topic_id = topicId;


    // Stringify options, incorrect_explanations, and key_terms for DB storage
    parsedResponse.options = JSON.stringify(parsedResponse.options);
    parsedResponse.incorrect_explanations = JSON.stringify(parsedResponse.incorrect_explanations);
    parsedResponse.key_terms = JSON.stringify(parsedResponse.key_terms || []);

    // Get embedding for the question text
    const embeddingResponse = await openai.embeddings.create({
        model: 'text-embedding-3-small',
        input: parsedResponse.question_text,
    }, { timeout: 15000 });

    const questionEmbedding = embeddingResponse.data[0].embedding;
    parsedResponse.embedding = questionEmbedding;

    // Cosine similarity check
    const similarityThreshold = 0.95;
    let isTooSimilar = false;
    let maxSimilarity = 0;

    for (const question of existingQuestions) {
        const similarity = cosineSimilarity(questionEmbedding, question.embedding);
        if (similarity > maxSimilarity) {
            maxSimilarity = similarity;
        }
        if (similarity > similarityThreshold) {
            isTooSimilar = true;
        }
    }

    if (isTooSimilar) {
        throw new Error('too_similar');
    }

    // Fetch YouTube videos
    const youtubeVideo = await fetchTopYouTubeVideo(parsedResponse.youtube_keywords);
    const shortYoutubeVideo = await fetchTopYouTubeVideoShort(parsedResponse.youtube_keywords);

    parsedResponse.youtube_link = youtubeVideo?.link || null;
    parsedResponse.short_youtube_video = shortYoutubeVideo?.link || null;

    // Insert into database
    const insertResult = await pool.query(
        'INSERT INTO questions (question_text, options, correct_answer, explanation, topic_id, embedding, importance, difficulty, incorrect_explanations, youtube_keywords, youtube_link, short_youtube_video, example, docs_url, key_terms) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *',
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
