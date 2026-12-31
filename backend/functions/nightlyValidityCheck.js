// nightlyValidityCheck.js — the 03:00 UTC job: a ninetieth of the bank each night, so
// every question is checked once per 90 days whatever the bank's size.

const validityCheck = require('./validityCheck');

// This many checks in a row without a verdict is the provider, not the questions.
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
    for (let i = 0; i < runs; i++) {
        const checked = await check(pool, { skip });
        if (!checked) return;
        if (checked.outcome !== 'failed') {
            failuresInARow = 0;
            continue;
        }
        skip.push(checked.questionId);
        failuresInARow++;
        if (failuresInARow === MAX_CONSECUTIVE_FAILURES) {
            console.error(`[validity-cron] Stopping: ${failuresInARow} checks in a row failed`);
            return;
        }
    }
}

module.exports = { runNightlyValidityChecks, MAX_CONSECUTIVE_FAILURES };
