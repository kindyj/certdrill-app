const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeTimeZoneCheck } = require('./timeZoneNames');

// A pool that answers the zone list query from a script, one entry per call:
// an array of names, or an Error to reject with.
const scriptedPool = (script) => {
  const calls = [];
  return {
    calls,
    query: async (text) => {
      calls.push(text);
      const next = script[calls.length - 1];
      if (next instanceof Error) throw next;
      return { rows: next.map((name) => ({ name })) };
    },
  };
};

test('a name is known only if PostgreSQL lists it, exactly as listed', async () => {
  const pool = scriptedPool([['America/New_York', 'UTC']]);
  const isKnownTimeZone = makeTimeZoneCheck(pool);
  assert.equal(await isKnownTimeZone('America/New_York'), true);
  assert.equal(await isKnownTimeZone('UTC'), true);
  assert.equal(await isKnownTimeZone('america/new_york'), false);
  assert.equal(await isKnownTimeZone('UTC+5'), false);
  assert.match(pool.calls[0], /FROM pg_timezone_names/);
});

test('the four listed names AT TIME ZONE reads as fixed-offset abbreviations are refused', async () => {
  const pool = scriptedPool([['CET', 'EET', 'MET', 'WET', 'Europe/Brussels', 'UTC']]);
  const isKnownTimeZone = makeTimeZoneCheck(pool);
  for (const name of ['CET', 'EET', 'MET', 'WET']) assert.equal(await isKnownTimeZone(name), false, name);
  assert.equal(await isKnownTimeZone('Europe/Brussels'), true);
  assert.equal(await isKnownTimeZone('UTC'), true);
});

test('the list is read once and kept', async () => {
  const pool = scriptedPool([['UTC']]);
  const isKnownTimeZone = makeTimeZoneCheck(pool);
  await Promise.all([isKnownTimeZone('UTC'), isKnownTimeZone('UTC')]);
  await isKnownTimeZone('Mars/Olympus_Mons');
  assert.equal(pool.calls.length, 1);
});

test('a failed read is not kept: the next call reads again', async () => {
  const pool = scriptedPool([new Error('connection lost'), ['UTC']]);
  const isKnownTimeZone = makeTimeZoneCheck(pool);
  await assert.rejects(isKnownTimeZone('UTC'), /connection lost/);
  assert.equal(await isKnownTimeZone('UTC'), true);
  assert.equal(pool.calls.length, 2);
});
