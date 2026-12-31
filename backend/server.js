// Catch unhandled errors before anything else so crashes are always logged
process.on('uncaughtException', (err) => {
    console.error('[crash] uncaughtException:', err.stack || err.message);
    process.exit(1);
});
process.on('unhandledRejection', (reason) => {
    console.error('[crash] unhandledRejection:', reason?.stack || reason);
    process.exit(1);
});

// Application Insights — MUST be the very first code before any other require
if (process.env.APPLICATIONINSIGHTS_CONNECTION_STRING) {
    const appInsights = require('applicationinsights');
    appInsights
        .setup(process.env.APPLICATIONINSIGHTS_CONNECTION_STRING)
        .setAutoCollectRequests(true)
        .setAutoCollectDependencies(true)
        .setAutoCollectExceptions(true)
        .setAutoCollectPerformance(true, true)
        .setAutoCollectConsole(true, true)
        .setUseDiskRetryCaching(false)
        .setSendLiveMetrics(true)
        .start();
    appInsights.defaultClient.context.tags[
        appInsights.defaultClient.context.keys.cloudRole
    ] = 'certdrill-api';
}

require('dotenv').config();
const express = require('express');
// Passes an async handler's rejection to next(err), as Express 4 already does for a synchronous
// throw, so it reaches errorHandler below. It wraps each handler as it is registered, so it
// must load before any route or router is created.
require('express-async-errors');
const cors = require('cors');
const cron = require('node-cron');
const { Pool } = require('pg');

const refuseEmptyPathSegment = require('./middleware/refuseEmptyPathSegment');
const aiLogger = require('./middleware/aiLogger');
const auth = require('./middleware/auth');
const adminOnly = require('./middleware/adminOnly');
const checkQuota = require('./middleware/checkQuota');
const errorHandler = require('./middleware/errorHandler');
const { feedbackLimiter } = require('./middleware/feedbackLimiter');
const { aiGenerationLimiter, aiLimiter, studyLimiter, adminAiLimiter } = require('./middleware/aiLimiters');
const { runNightlyValidityChecks } = require('./functions/nightlyValidityCheck');
const { createAiJobHealth } = require('./functions/aiJobHealth');
const { checkSchemaDrift, logSchemaDrift, listAppliedMigrations } = require('./functions/schemaDrift');
const { isGenerationPaused, PAUSE_ENV } = require('./functions/generationPause');
const { getScheduledDailyCap, CAP_ENV } = require('./functions/scheduledGenerationCap');
const { isPaywallEnabled, PAYWALL_ENV } = require('./functions/paywallSwitch');
const { FREE_DAILY_QUESTION_LIMIT } = require('./functions/freeQuestionLimit');
const { setupDailyQuestion, generateTodayQuestion } = require('./routes/dailyQuestion');
const checkVideoRatings = require('./functions/checkVideoRatings');
const generateDeficitQuestion = require('./functions/generateDeficitQuestion');
const generateNearCompleteQuestion = require('./functions/generateNearCompleteQuestion');
const generateLowestCountQuestion = require('./functions/generateLowestCountQuestion');
const validateTopic = require('./functions/validateTopic');
const sendDailyReminders = require('./functions/sendDailyReminders');
const stripeWebhook = require('./routes/stripeWebhook');
const { createStripeWebhookPool } = require('./functions/stripeWebhookPool');

// AI rate limiters live in middleware/aiLimiters.js so they can be unit-tested with
// a real 429 assertion — server.js calls app.listen() on require and can never be
// imported by a test. (Issue #66.)

// Express app setup
const app = express();
app.set('trust proxy', 1); // Azure App Service sits behind a reverse proxy

// PostgreSQL connection settings, for the app's pool and the Stripe webhook's
const poolSettings = {
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: parseInt(process.env.DB_PORT || 5432),
    ssl: { rejectUnauthorized: true },
    max: 10,                         // explicit; the pg default is also 10
    idleTimeoutMillis: 600000,       // 10 min — keep clients warm in the pool
    connectionTimeoutMillis: 5000,   // fail fast if all 10 slots busy (surfaces bugs, avoids silent hangs)
    keepAlive: true,                 // send TCP keepalives so Azure LB doesn't drop idle sockets
    keepAliveInitialDelayMillis: 10000,
};

// PostgreSQL connection pool
const pool = new Pool(poolSettings);

// Prevent unhandled 'error' event crash when an idle client is dropped by Azure
pool.on('error', (err) => {
    console.error('Unexpected error on idle pool client:', err.message);
});

pool.query('SELECT NOW()', (err, res) => {
    if (err) console.error('Error connecting to the database:', err);
    else console.log('Connected to the database at:', res.rows[0].now);
});

// A path with an empty segment is answered 404. Keep it the first thing registered, so it
// applies to everything below.
app.use(refuseEmptyPathSegment);

// Stripe's webhook. Mounted before express.json(), because its signature covers the raw
// body, and before the auth middleware, because Stripe sends no user token. It has its own
// pool of two connections, otherwise with these settings, built on its first event.
app.use('/api/stripe/webhook', stripeWebhook(() => createStripeWebhookPool(poolSettings)));

app.use(express.json());
app.use(cors({
    origin: process.env.ALLOWED_ORIGINS?.split(',').map(o => o.trim()) || ['http://localhost:3000'],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
}));

// Schema-drift check at boot — issues #115 / #116. Loudest possible warning that this
// build shipped ahead of its migration. Best-effort: never let it stop the server.
checkSchemaDrift(pool).then(logSchemaDrift).catch(err =>
    console.error('[schema] drift check threw:', err.message)
);

const readAiJobHealth = createAiJobHealth(pool);

// Health check (public).
//
// Returns 200 whenever the database is reachable, even when the schema has drifted:
// this path is the platform health probe, so failing it on drift would restart the
// app. Drift is reported in the body (`schema`/`pendingMigrations`) and by /ready. The
// same goes for scheduled AI jobs that have stopped: `generation`/`review` here, and
// /health/ai answers 503 for them.
app.get('/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        const drift = await checkSchemaDrift(pool);
        const aiJobs = await readAiJobHealth();
        res.json({
            status: 'healthy',
            schema: drift.status,                                  // ok | drift | unknown
            // Whether the scheduled AI jobs still produce anything (functions/aiJobHealth.js).
            generation: aiJobs.generation,                         // running | paused | off | stopped | unknown
            review: aiJobs.review,                                 // running | stopped | unknown
            // The scheduled jobs' combined daily cap (functions/scheduledGenerationCap.js); null = no cap.
            scheduledDailyCap: getScheduledDailyCap(),
            // Whether the free daily question limit applies (functions/paywallSwitch.js).
            paywall: isPaywallEnabled() ? 'on' : 'off',
            ...(drift.status === 'drift' && { pendingMigrations: drift.pending }),
            ...(drift.status === 'unknown' && { schemaError: drift.error }),
            timestamp: new Date(),
        });
    } catch (err) {
        res.status(503).json({ status: 'unhealthy', error: err.message });
    }
});

// Whether the scheduled AI jobs still work (public): 503 when one has stopped.
require('./routes/aiHealth')(app, readAiJobHealth);

// Readiness check (public) — issues #115 / #116.
//
// Returns 503 when the deployed code expects migrations the database has not applied,
// and also when the check itself could not run (`unknown`), so a failed check never
// reads as a pass.
app.get('/ready', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        const drift = await checkSchemaDrift(pool);

        // `applied` lists the migrations recorded in the database; the CI schema-drift
        // check reads it. It is present on both the 200 and 503 responses so the check can
        // compare even when the schema has drifted.
        const applied = await listAppliedMigrations(pool);

        if (drift.status === 'ok') {
            return res.json({ status: 'ready', schema: 'ok', applied, timestamp: new Date() });
        }
        return res.status(503).json({
            status: 'not-ready',
            schema: drift.status,
            applied,
            ...(drift.pending && { pendingMigrations: drift.pending }),
            ...(drift.error && { schemaError: drift.error }),
            hint: 'run `npm run migrate` in backend/ — see issue #115',
            timestamp: new Date(),
        });
    } catch (err) {
        res.status(503).json({ status: 'not-ready', error: err.message });
    }
});

// Cron: video rating check at 2 AM UTC daily
cron.schedule('0 2 * * *', () => {
    checkVideoRatings(pool).catch(err => console.error('[video-ratings-cron] Failed:', err));
}, { timezone: 'UTC' });

// Cron: validity check at 3 AM UTC daily, a ninetieth of the bank each night
cron.schedule('0 3 * * *', () => {
    runNightlyValidityChecks(pool).catch(err => console.error('[validity-cron] Failed:', err));
}, { timezone: 'UTC' });

// Cron: topic validation at 4 AM UTC daily
cron.schedule('0 4 * * *', () => {
    validateTopic(pool).catch(err => console.error('[topic-validation-cron] Failed:', err));
}, { timezone: 'UTC' });

// Cron: lab guide testing — DISABLED (cost: ~$40-50/run at 60 turns of claude-sonnet-4-6)
// cron.schedule('0 1 * * *', () => {
//     labGuideRunner(pool).catch(err => console.error('[lab-runner-cron] Failed:', err));
// }, { timezone: 'UTC' });

// Daily question endpoint — must be registered BEFORE auth middleware
setupDailyQuestion(app, pool);

// Cron: generate questions for a random topic at midnight UTC
cron.schedule('0 0 * * *', () => {
    generateTodayQuestion(pool).catch(err => console.error('[daily-question-cron] Failed:', err));
}, { timezone: 'UTC' });

// Cron: one deficit generation call every 90 min (largest deficit first)
cron.schedule('0 0-21/3 * * *', () => {
    generateDeficitQuestion(pool).catch(err => console.error('[deficit-cron] Failed:', err));
}, { timezone: 'UTC' });
cron.schedule('30 1-22/3 * * *', () => {
    generateDeficitQuestion(pool).catch(err => console.error('[deficit-cron] Failed:', err));
}, { timezone: 'UTC' });

// Cron: one near-complete generation call every 90 min (smallest deficit first)
cron.schedule('10 0-21/3 * * *', () => {
    generateNearCompleteQuestion(pool).catch(err => console.error('[near-complete-cron] Failed:', err));
}, { timezone: 'UTC' });
cron.schedule('40 1-22/3 * * *', () => {
    generateNearCompleteQuestion(pool).catch(err => console.error('[near-complete-cron] Failed:', err));
}, { timezone: 'UTC' });

// Cron: one lowest-count generation call every 90 min (fewest questions first)
cron.schedule('20 0-21/3 * * *', () => {
    generateLowestCountQuestion(pool).catch(err => console.error('[lowest-count-cron] Failed:', err));
}, { timezone: 'UTC' });
cron.schedule('50 1-22/3 * * *', () => {
    generateLowestCountQuestion(pool).catch(err => console.error('[lowest-count-cron] Failed:', err));
}, { timezone: 'UTC' });

// Cron: send daily study reminders at the top of every hour (per-user local time targeting)
cron.schedule('0 * * * *', () => {
    sendDailyReminders(pool).catch(err => console.error('[push-cron] Failed:', err));
}, { timezone: 'UTC' });

// Auth middleware on all /api/* routes
app.use('/api', auth);

// AI rate limiting and logging
app.use('/api/questions/chatgpt', aiGenerationLimiter, aiLogger, checkQuota(pool, 'question_generation', 10));
app.use('/api/labguides/chatgpt', aiGenerationLimiter, aiLogger, checkQuota(pool, 'lab_guide', 10));
app.use('/api/topics/chatgpt', aiLimiter, aiLogger, checkQuota(pool, 'topic_generation', 10));
app.use('/api/compute-similarity', studyLimiter, aiLogger);
// adminAiLimiter (10/15min, counts every admitted request); adminOnly gates the route in routes/adminQuestions.js.
app.use('/api/admin/check-validity', adminAiLimiter, aiLogger);
app.post('/api/comments/:questionId', aiLimiter, aiLogger);

// POST only: the limiter applies to user submissions, not the admin GET/PATCH.
app.post('/api/feedback', feedbackLimiter);

// Route mounting
app.use('/api', require('./routes/domains')(pool));
app.use('/api', require('./routes/groups')(pool));
app.use('/api', require('./routes/topics')(pool));
app.use('/api', require('./routes/questions')(pool));
app.use('/api', require('./routes/goals')(pool));
app.use('/api', require('./routes/push')(pool));
app.use('/api', require('./routes/profile')(pool));
app.use('/api', require('./routes/feedback')(pool));
app.use('/api/stripe', require('./routes/stripeBilling')(pool));
app.use('/api', require('./routes/similarity')(pool));
app.use('/api', require('./routes/videoRatings')(pool));
app.use('/api', require('./routes/adminVideos')(pool));
app.use('/api', require('./routes/adminQuestions')(pool));
app.use('/api/admin/costs', adminOnly(pool), require('./routes/adminCosts')(pool));
app.use('/api', require('./routes/me')(pool));
app.use('/api', require('./routes/adminUsers')(pool));
app.use('/api', require('./routes/adminTopics')(pool));
app.use('/api/admin/topics', require('./routes/adminTopicsMerge')(pool, aiLimiter));
app.use('/api', require('./routes/questionComments')(pool));
app.use('/api', require('./routes/resourceCompletions')(pool));

// Existing route modules
app.use('/api/questions/:questionId', require('./routes/deleteQuestion')(pool));
require('./routes/newQuestion')(app, pool);
require('./routes/newLabGuide')(app, pool);
require('./routes/newTopic')(app, pool);

// Root test route
app.get('/', (req, res) => { res.send('Hello from the backend!'); });

// 401 handler for invalid/missing tokens
app.use((err, req, res, next) => {
    if (err.name === 'UnauthorizedError') {
        console.error('[auth] JWT rejected:', err.message);
        return res.status(401).json({ error: 'Invalid or missing authentication token.' });
    }
    next(err);
});

// Every other error: logged, answered as JSON, and the process keeps serving. Keep it last.
app.use(errorHandler);

const PORT = process.env.PORT || 3001;
console.log(`[startup] Mounting routes — Node ${process.version}, env=${process.env.NODE_ENV || 'development'}`);
// Log the pause switch's state at boot.
console.log(`[startup] Question generation: ${isGenerationPaused() ? `PAUSED (${PAUSE_ENV} is set)` : 'running'}`);
// And the scheduled jobs' daily cap.
const scheduledDailyCap = getScheduledDailyCap();
console.log(`[startup] Scheduled generation daily cap: ${scheduledDailyCap === null ? `none (${CAP_ENV} is unset)` : scheduledDailyCap}`);
// And the paywall's.
console.log(`[startup] Paywall: ${isPaywallEnabled() ? `ON (${PAYWALL_ENV} is set), ${FREE_DAILY_QUESTION_LIMIT} questions per UTC day for free users` : 'off'}`);
app.listen(PORT, () => {
    console.log(`[startup] Server listening on port ${PORT} — ready`);
});
