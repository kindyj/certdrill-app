const { test } = require('node:test');
const assert = require('node:assert/strict');
const { databaseTestsSkipped, withRolledBackTransaction } = require('./testDatabase.testutil');
const { makeTimeZoneCheck, ABBREVIATION_SHADOWED } = require('./timeZoneNames');

// Which zone names `AT TIME ZONE` reads as something other than the zone, checked on
// PostgreSQL (see testDatabase.testutil.js); skipped without one.
//
// Setting a name as the session's time zone always reads it as a zone from the time
// zone database. `AT TIME ZONE` reads it as an abbreviation first if it is one. For
// every name in pg_timezone_names this compares the two readings at a January and a
// July instant and returns the names where they differ.

const skip = databaseTestsSkipped();

const CREATE_READINGS_DIFFER = `
  CREATE FUNCTION pg_temp.readings_differ() RETURNS SETOF text LANGUAGE plpgsql AS $$
  DECLARE
    zone text;
    saved text := current_setting('TimeZone');
    instant timestamptz;
  BEGIN
    FOR zone IN SELECT name FROM pg_timezone_names LOOP
      PERFORM set_config('TimeZone', zone, true);
      FOREACH instant IN ARRAY ARRAY['2026-01-15 12:00+00', '2026-07-15 12:00+00']::timestamptz[] LOOP
        IF (instant AT TIME ZONE zone) IS DISTINCT FROM instant::timestamp THEN
          RETURN NEXT zone;
          EXIT;
        END IF;
      END LOOP;
    END LOOP;
    PERFORM set_config('TimeZone', saved, true);
  END $$;
`;

test('AT TIME ZONE reads CET as a fixed +01:00, without the CET zone\'s summer time', { skip }, () =>
  withRolledBackTransaction(async (pool) => {
    const { rows: [july] } = await pool.query(`
      SELECT (TIMESTAMPTZ '2026-07-15 12:00+00' AT TIME ZONE 'CET')::text AS cet,
             (TIMESTAMPTZ '2026-07-15 12:00+00' AT TIME ZONE 'Europe/Brussels')::text AS brussels
    `);
    assert.deepEqual(july, { cet: '2026-07-15 13:00:00', brussels: '2026-07-15 14:00:00' });
  }));

test('the refused names are exactly the listed names AT TIME ZONE reads differently from their zone', { skip }, () =>
  withRolledBackTransaction(async (pool) => {
    await pool.query(CREATE_READINGS_DIFFER);
    const { rows } = await pool.query('SELECT name FROM pg_temp.readings_differ() AS r(name) ORDER BY name');
    assert.deepEqual(rows.map((row) => row.name), [...ABBREVIATION_SHADOWED].sort());

    const isKnownTimeZone = makeTimeZoneCheck(pool);
    for (const name of ABBREVIATION_SHADOWED) assert.equal(await isKnownTimeZone(name), false, name);
    for (const name of ['Europe/Brussels', 'UTC', 'GMT', 'EST']) assert.equal(await isKnownTimeZone(name), true, name);
  }));
