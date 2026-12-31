// aiHealth.js — GET /health/ai (public): whether the scheduled AI jobs still work.
//
// 503 when question generation or the nightly review has stopped producing, or when
// that could not be read. .github/workflows/ai-jobs.yml asks once a day and fails on
// it. The host probes /health, which answers 200 for the same states.

function aiHealth(app, readAiJobHealth) {
    app.get('/health/ai', async (_req, res) => {
        const jobs = await readAiJobHealth();
        const bad = [jobs.generation, jobs.review].some((state) => state === 'stopped' || state === 'unknown');
        res.status(bad ? 503 : 200).json({ status: bad ? 'attention' : 'ok', ...jobs });
    });
}

module.exports = aiHealth;
