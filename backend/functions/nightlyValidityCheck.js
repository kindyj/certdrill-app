// nightlyValidityCheck.js — the 03:00 UTC job: a ninetieth of the bank each night, so
// every question is checked once per 90 days whatever the bank's size.

const validityCheck = require('./validityCheck');
const { REVIEWED_ENDPOINT } = require('./aiJobHealth');

// This many failures of the provider in a row end the night's run. A question the
// provider answered without a verdict is not one of them: it stays the oldest, so a few
// of those would otherwise end every night's run before it reached any other question.
const MAX_CONSECUTIVE_FAILURES = 3;

async function runNightlyValidityChecks(pool, { check = validityCheck } = {}) {
    const { rows } = await pool.query('SELECT COUNT(*) FROM questions WHERE deleted_at IS NULL');
    const total = parseInt(rows[0].count, 10);
    const runs = Math.max(1, Math.ceil(total / 90));
    console.log(`[validity-cron] ${total} questions — running ${runs} check(s)`);

    // A question without a verdict is still the oldest one, so it has to be skipped for
    // the run to reach the others. The next night tries it again.
    const skip = [];
    let failuresInARow = 0;
    let recorded = false;
    for (let i = 0; i < runs; i++) {
        const checked = await check(pool, { skip });
        if (!checked) return;
        const { questionId, outcome } = checked;
        if (outcome === 'passed' || outcome === 'withdrawn') {
            // Once a night, for ./aiJobHealth.js.
            if (!recorded) await pool.query('INSERT INTO ai_usage (user_id, endpoint) VALUES (NULL, $1)', [REVIEWED_ENDPOINT]);
            recorded = true;
        } else {
            skip.push(questionId);
        }
        failuresInARow = outcome === 'failed' ? failuresInARow + 1 : 0;
        if (failuresInARow === MAX_CONSECUTIVE_FAILURES) {
            console.error(`[validity-cron] Stopping: ${failuresInARow} checks in a row failed`);
            return;
        }
    }
}

module.exports = { runNightlyValidityChecks, MAX_CONSECUTIVE_FAILURES };
