/**
 * Schema-drift detection (issues #115 / #116).
 *
 * Migrations are applied by hand, not on deploy or startup. This module compares
 * the migrations shipped in this build with those the database has applied, so a
 * build that ships ahead of its schema is reported at boot and by GET /ready.
 *
 * It works because the deploy zips all of `backend/`, so the migration files ship
 * alongside the code that depends on them — the deployed app can therefore compare
 * what it SHIPPED WITH against what prod has APPLIED, with no extra credential and
 * no network access beyond the pool it already holds.
 *
 * ⚠️ FAILS LOUD, NOT OPEN. If the check itself cannot run, it reports `unknown` — it
 * must never report "ok" on a check that did not happen. That is the exact defect
 * #100 was: every failure mode collapsing into the same value success produces.
 */

const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');

/**
 * Compare the migrations shipped in this build against those applied on the database.
 *
 * Returns one of:
 *   { status: 'ok',      pending: [] }
 *   { status: 'drift',   pending: ['20260717000001_add_deleted_at_to_questions', ...] }
 *   { status: 'unknown', error: '<why the check could not run>' }
 */
async function checkSchemaDrift(pool) {
    let onDisk;
    try {
        onDisk = fs.readdirSync(MIGRATIONS_DIR)
            .filter(f => f.endsWith('.js'))
            .map(f => f.replace(/\.js$/, ''));
    } catch (err) {
        return { status: 'unknown', error: `cannot read migrations dir: ${err.message}` };
    }

    // An empty directory is not "no drift" — it means the build shipped without its
    // migrations, so the comparison is meaningless rather than clean.
    if (onDisk.length === 0) {
        return { status: 'unknown', error: 'no migration files found in the deployed build' };
    }

    let rows;
    try {
        ({ rows } = await pool.query('SELECT name FROM pgmigrations'));
    } catch (err) {
        return { status: 'unknown', error: `cannot read pgmigrations: ${err.message}` };
    }

    const applied = new Set(rows.map(r => r.name));
    const pending = onDisk.filter(name => !applied.has(name)).sort();

    return pending.length ? { status: 'drift', pending } : { status: 'ok', pending: [] };
}

/**
 * Log the result at boot. Deliberately noisy on anything but 'ok' — this line in the
 * App Service log stream is the earliest possible warning that a deploy shipped ahead
 * of its migration.
 */
function logSchemaDrift(result) {
    if (result.status === 'drift') {
        console.error(
            '[schema] ***** PENDING MIGRATIONS — THE DATABASE IS BEHIND THIS BUILD *****\n' +
            `[schema] ${result.pending.length} unapplied: ${result.pending.join(', ')}\n` +
            '[schema] Any query touching the new schema WILL fail until someone runs\n' +
            '[schema] `npm run migrate` in backend/. See issue #115.'
        );
    } else if (result.status === 'unknown') {
        console.error(`[schema] drift check could not run: ${result.error}`);
    } else {
        console.log('[schema] migrations up to date with this build');
    }
}

/**
 * The migration names the database has applied, sorted.
 *
 * Read by the CI schema-drift gate (#115) via GET /ready, so CI can compare
 * migrations without any database access of its own.
 *
 * Returns [] if the table cannot be read; callers pair this with checkSchemaDrift(),
 * which reports `unknown` in that case, so an unreadable table can never be mistaken
 * for "prod has applied nothing".
 */
async function listAppliedMigrations(pool) {
    try {
        const { rows } = await pool.query('SELECT name FROM pgmigrations ORDER BY name');
        return rows.map(r => r.name);
    } catch {
        return [];
    }
}

module.exports = { checkSchemaDrift, logSchemaDrift, listAppliedMigrations, MIGRATIONS_DIR };
