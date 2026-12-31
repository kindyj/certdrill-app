// dailyQuestion.js

const generateQuestion = require('../functions/generateQuestion');
const { isGenerationPaused } = require('../functions/generationPause');
const { scheduledCapStatus, ScheduledCapReachedError, capReachedText, logScheduledSkip } = require('../functions/scheduledGenerationCount');
const { TOPIC_DEFICIT_SQL, TOPIC_LIVE_QUESTIONS_JOIN_SQL } = require('../functions/topicTarget');

/**
 * Picks a random topic and generates new questions for it.
 * Called by the midnight UTC cron job.
 *
 * The question it makes joins the bank like any other. GET /api/daily-question
 * below chooses from the whole bank and does not depend on this job running.
 */
async function generateTodayQuestion(pool) {
    if (isGenerationPaused()) {
        console.log('[daily-question-cron] Skipping — question generation is paused (QUESTION_GENERATION_PAUSED)');
        return;
    }

    // Daily cap for the scheduled jobs (../functions/scheduledGenerationCount.js),
    // checked second, after the pause. This job shares the cap with the three
    // gap-filling jobs, and the deficit job also fires at 00:00.
    const cap = await scheduledCapStatus(pool);
    if (cap?.reached) {
        console.log(`[daily-question-cron] Skipping — ${capReachedText(cap)}`);
        return;
    }

    const { rows: [topic] } = await pool.query(`
        SELECT t.id, ${TOPIC_DEFICIT_SQL} AS deficit
        FROM topics t
        ${TOPIC_LIVE_QUESTIONS_JOIN_SQL}
        WHERE t.deleted_at IS NULL
        GROUP BY t.id, t.expected_exam_questions
        ORDER BY RANDOM() LIMIT 1
    `);
    let made;
    try {
        // A topic at its target still gets one question.
        made = await generateQuestion(pool, topic.id, { source: 'cron_daily', maxQuestions: topic.deficit });
    } catch (err) {
        // Another job took the last slot after the check above.
        if (err instanceof ScheduledCapReachedError) {
            logScheduledSkip('daily-question-cron', err);
            return;
        }
        throw err;
    }
    console.log(`[daily-question-cron] Generated ${made.length} question(s) for topic ${topic.id}`);
}

/*
 * The day's question: one live question from the bank, the same for everyone
 * all UTC day.
 *
 * The pick: each live question in a live topic is ranked by a hash of the date and
 * its id, and the first is the day's question. A rank depends only on the date and
 * the question's own id, so an unchanged bank gives the same pick in every process
 * and after a restart, and withdrawing other questions never changes it.
 *
 * Ranking reads every live question, so each process ranks once per date (requests
 * that arrive meanwhile share that ranking) and remembers the pick's id. Every
 * request re-reads that one question by id:
 *   - while it and its topic are live it is served, whatever is added or withdrawn;
 *   - once either is withdrawn, the bank is ranked again and everyone moves to the
 *     next question for the date, which stays for the rest of the day even if the
 *     first is restored.
 * A restart forgets the pick and ranks again. A question added since the day began
 * then takes the day's place if it ranks first for the date (1 chance in N+1 per
 * added question, for a bank of N): no column reliably records when a question was
 * created, so the ranking cannot leave out the day's additions.
 *
 * The topic checked, and named in the response, is the question's own
 * (`topic_id`), not one that shares it through a subtopic.
 */
const SELECT_QUESTION = `
    SELECT q.id, q.question_text, q.options, q.correct_answer, q.explanation,
           q.difficulty, q.importance, q.incorrect_explanations, q.docs_url,
           t.name AS topic_name, g.name AS group_name, d.name AS domain_name
    FROM questions q
    JOIN topics t ON t.id = q.topic_id
    JOIN groups g ON g.id = t.group_id
    JOIN domains d ON d.id = g.domain_id`;

const RANK_SQL = `${SELECT_QUESTION}
    WHERE q.deleted_at IS NULL
      AND t.deleted_at IS NULL
    ORDER BY sha256(convert_to($1::text || ':' || q.id::text, 'UTF8'))
    LIMIT 1
`;

const REREAD_SQL = `${SELECT_QUESTION}
    WHERE q.id = $1
      AND q.deleted_at IS NULL
      AND t.deleted_at IS NULL
`;

/** The UTC calendar date of `now`, as YYYY-MM-DD. */
const utcDate = (now) => now.toISOString().slice(0, 10);

const parseJson = (value) => (typeof value === 'string' ? JSON.parse(value) : value);

/**
 * Registers the public GET /api/daily-question endpoint.
 * MUST be called before app.use('/api', auth) in server.js.
 */
function setupDailyQuestion(app, pool) {
    let pick = null;    // { date, id }: this process's pick for `date`
    let ranking = null; // { date, promise }: the ranking in flight, shared

    // Resolves to the first live question for `date`, or null for none. Nothing
    // is remembered from an empty or failed ranking, so the next request asks again.
    const rank = (date) => {
        if (ranking?.date !== date) {
            const promise = pool.query(RANK_SQL, [date]).then(({ rows }) => rows[0] ?? null);
            ranking = { date, promise };
            const finished = () => { if (ranking?.promise === promise) ranking = null; };
            promise.then((row) => {
                // A ranking can finish after a later date's; that pick stays.
                if (row && !(pick && pick.date > date)) pick = { date, id: row.id };
                finished();
            }, finished);
        }
        return ranking.promise;
    };

    app.get('/api/daily-question', async (req, res) => {
        try {
            const date = utcDate(new Date());
            let row = null;
            let missed = null;
            // After a miss, another request may have ranked again: read its pick.
            while (!row && pick?.date === date && pick.id !== missed) {
                missed = pick.id;
                const { rows } = await pool.query(REREAD_SQL, [missed]);
                row = rows[0] ?? null;
            }
            // A new date, or the pick or its topic has been withdrawn.
            if (!row) row = await rank(date);
            if (!row) return res.json(null);
            return res.json({
                ...row,
                options: parseJson(row.options),
                incorrect_explanations: parseJson(row.incorrect_explanations),
            });
        } catch (err) {
            console.error('Error fetching daily question:', err);
            res.status(500).json({ error: 'Failed to load daily question.' });
        }
    });
}

module.exports = { setupDailyQuestion, generateTodayQuestion };
