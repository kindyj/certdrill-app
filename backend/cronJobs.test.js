const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// server.js calls app.listen() on require, so the registrations are read from its source.
const SOURCE = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const ACTIVE = SOURCE.split(/\r?\n/).filter(l => !/^\s*\/\//.test(l)).join('\n');

function registrations() {
    const out = [];
    const re = /cron\.schedule\(\s*'([^']+)',\s*(?:async\s*)?\(\)\s*=>\s*\{([\s\S]*?)\}\s*,\s*\{\s*timezone:\s*'UTC'\s*\}\s*\)/g;
    let m;
    while ((m = re.exec(ACTIVE))) {
        const job = /(\w+)\(pool\)/.exec(m[2]);
        out.push({ schedule: m[1], job: job && job[1] });
    }
    return out;
}

test('server.js registers eight scheduled jobs, all in UTC', () => {
    const regs = registrations();
    assert.equal(ACTIVE.match(/cron\.schedule\(/g).length, regs.length, 'every cron.schedule call matches the UTC registration shape');
    const jobs = [...new Set(regs.map(r => r.job))].sort();
    assert.deepEqual(jobs, [
        'checkVideoRatings',
        'generateDeficitQuestion',
        'generateLowestCountQuestion',
        'generateNearCompleteQuestion',
        'generateTodayQuestion',
        'runNightlyValidityChecks',
        'sendDailyReminders',
        'validateTopic',
    ]);
});
