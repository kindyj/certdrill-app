const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  intervalForConfidence,
  scheduleOnAnswer,
  scheduleOnConfidence,
  SRS_CAP_DAYS,
  UNRATED_CORRECT_DAYS,
} = require('./srs');

// Covers the spaced-repetition scheduler added for issue #28. The pure ladder
// (intervalForConfidence) is tested directly; the two scheduler entry points are
// driven over a fake pool that records the SQL + params, so the branch logic is
// verified with no database — the same no-dependency approach as profile.test.js.

// A fake pool that records every query and returns a scripted result for any
// SELECT (scheduleOnConfidence's single read of the current interval).
function fakePool(selectRows = []) {
  const calls = [];
  return {
    calls,
    query: async (text, params) => {
      calls.push({ text, params });
      if (/^\s*SELECT/i.test(text)) return { rows: selectRows };
      return { rows: [] };
    },
  };
}

// ── intervalForConfidence (pure ladder) ──────────────────────────────────────

test('Low and Medium map to fixed rungs regardless of history', () => {
  for (const prev of [0, 1, 3, 7, 90, 500]) {
    assert.equal(intervalForConfidence(prev, 1), 1, `Low, prev=${prev}`);
    assert.equal(intervalForConfidence(prev, 2), 3, `Medium, prev=${prev}`);
  }
});

test('a first High off a fresh or just-lapsed schedule starts at 7, not ~0', () => {
  assert.equal(intervalForConfidence(0, 3), 7);  // fresh / just-lapsed (interval 0)
  assert.equal(intervalForConfidence(3, 3), 7);  // after a Medium default
  assert.equal(intervalForConfidence(6, 3), 7);  // still below the ladder floor
});

test('repeated High grows the ladder x2 and caps at SRS_CAP_DAYS', () => {
  assert.equal(intervalForConfidence(7, 3), 14);
  assert.equal(intervalForConfidence(14, 3), 28);
  assert.equal(intervalForConfidence(90, 3), SRS_CAP_DAYS);          // 180 * ... capped
  assert.equal(intervalForConfidence(SRS_CAP_DAYS, 3), SRS_CAP_DAYS); // never past the cap
});

test('an out-of-range confidence falls back to the Medium default', () => {
  assert.equal(intervalForConfidence(50, 0), UNRATED_CORRECT_DAYS);
  assert.equal(intervalForConfidence(50, 99), UNRATED_CORRECT_DAYS);
});

// ── scheduleOnAnswer ─────────────────────────────────────────────────────────

test('a WRONG answer authoritatively resets the schedule to due-now', async () => {
  const pool = fakePool();
  await scheduleOnAnswer(pool, 42, 7, false);
  assert.equal(pool.calls.length, 1);
  const { text, params } = pool.calls[0];
  assert.match(text, /INSERT INTO user_question_srs/);
  assert.match(text, /DO UPDATE SET srs_interval_days = 0/); // clobbers on purpose (a lapse)
  assert.match(text, /next_review_at = NOW\(\)/);
  assert.deepEqual(params, [42, 7]);
});

test('a CORRECT answer only SEEDS a default schedule, never clobbering a mature one', async () => {
  const pool = fakePool();
  await scheduleOnAnswer(pool, 42, 7, true);
  assert.equal(pool.calls.length, 1);
  const { text, params } = pool.calls[0];
  assert.match(text, /ON CONFLICT \(user_id, question_id\) DO NOTHING/); // preserves existing schedule
  assert.deepEqual(params, [42, 7, UNRATED_CORRECT_DAYS]);
});

// ── scheduleOnConfidence ─────────────────────────────────────────────────────

test('confidence reads the current interval, then upserts the grown schedule', async () => {
  const pool = fakePool([{ srs_interval_days: 7 }]); // a matured High question
  await scheduleOnConfidence(pool, 42, 7, 3);        // rated High again
  assert.equal(pool.calls.length, 2);
  assert.match(pool.calls[0].text, /^\s*SELECT srs_interval_days/);
  assert.match(pool.calls[1].text, /DO UPDATE SET srs_interval_days\s*=\s*EXCLUDED/);
  assert.deepEqual(pool.calls[1].params, [42, 7, 14]); // 7 -> 14
});

test('confidence on a never-scheduled question treats the previous interval as 0', async () => {
  const pool = fakePool([]);                  // no existing row
  await scheduleOnConfidence(pool, 42, 7, 3); // first-ever High
  assert.deepEqual(pool.calls[1].params, [42, 7, 7]); // starts at 7
});

test('a Low rating pulls a long-mastered question back to tomorrow (confidence-lapse)', async () => {
  const pool = fakePool([{ srs_interval_days: 90 }]); // long-matured
  await scheduleOnConfidence(pool, 42, 7, 1);         // now feels Low
  assert.deepEqual(pool.calls[1].params, [42, 7, 1]); // due tomorrow
});
