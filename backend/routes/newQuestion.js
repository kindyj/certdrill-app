// newQuestion.js

const generateQuestion = require('../functions/generateQuestion');
const { isGenerationPaused, PAUSED_MESSAGE } = require('../functions/generationPause');
const { markPaidCallStarted } = require('../middleware/paidCall');

/**
 * Sets up the /api/questions/chatgpt/generate/:certName route.
 *
 * @param {object} app - The Express application instance.
 * @param {object} pool - The database connection pool.
 */
function newQuestion(app, pool) {
    // INTENTIONAL: No adminOnly check. Any authenticated user may trigger question
    // generation once they have answered all questions for a topic. Access is still
    // gated by auth middleware, aiGenerationLimiter, and checkQuota.
    app.get('/api/questions/chatgpt/generate/:topicId', async (req, res) => {
        // Pause switch (../functions/generationPause.js). generateQuestion() would
        // refuse anyway, but that surfaces as a generic failure the user reads as a
        // bug; answering here gives the UI something honest to render. 503 rather
        // than 429 — this is not the user's rate limit, and it costs nothing: it is
        // answered before markPaidCallStarted, so checkQuota removes its usage row and
        // the AI limiter gives the hit back (middleware/paidCall.js).
        if (isGenerationPaused()) {
            return res.status(503).json({ error: PAUSED_MESSAGE, code: 'generation_paused' });
        }

        try {
            markPaidCallStarted(res);
            const q = await generateQuestion(pool, req.params.topicId);
            return res.json({ newQuestion: q.question_text });
        } catch (err) {
            if (err.message === 'too_similar')
                return res.json({ error: 'Question is too similar to existing questions' });
            console.error('Error generating question:', err);
            return res.json({ error: 'Error generating question' });
        }
    });
}

// Export the function
module.exports = newQuestion;
