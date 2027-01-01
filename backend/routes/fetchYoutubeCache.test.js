const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// Tests for the issue #95 cache guard on POST /questions/:questionId/fetch-youtube.
//
// The YouTube helpers are stubbed by poisoning require.cache BEFORE requiring
// ./questions. That ordering is load-bearing, not stylistic: routes/questions.js
// binds both helpers to module-level consts at lines 3-4, so a stub swapped in
// afterwards is never seen by the router — the handler would quietly make real
// paid HTTPS calls while the test reported success. This is the same mistake that
// made the #77 probe "prove" zero paid calls.
// Violating the order is not silent here: it turns 6 of these tests red.
//
// The fake pool is STATEFUL and interprets the UPDATE's SET clause (see applySet).
// That matters: with a stateless pool the COALESCE could only be pinned by a regex
// on the SQL text, and `COALESCE($1, $1)` — a plain overwrite wearing the guard's
// name — walked straight past it.
//
// No new dependencies: node:test + express + app.listen(0) + global fetch, in the
// shape of feedback.test.js / profile.test.js, so the npm audit gate keeps
// auditing production surface only.

const topPath = require.resolve('../functions/callYoutube');
const shortPath = require.resolve('../functions/callYoutubeShort');

// What each stubbed helper returns next, and every call it received.
const behaviour = { top: async () => null, short: async () => null };
let calls = [];

const stubModule = (filename, kind) => {
  require.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports: async (searchQuery, excludeIds) => {
      calls.push({ kind, searchQuery, excludeIds });
      return behaviour[kind]();
    },
  };
};

stubModule(topPath, 'top');
stubModule(shortPath, 'short');

// MUST come after stubModule() — see the note above.
const makeQuestions = require('./questions');

const QUESTION_SELECT = /SELECT youtube_keywords/i;
const QUESTION_UPDATE = /UPDATE\s+questions/i;
const COLUMNS = ['youtube_link', 'short_youtube_video'];

// A deliberately tiny interpreter for the handler's UPDATE. It understands
// exactly two forms per column — `col = $n` and `col = COALESCE($n, col)` — and
// THROWS on anything else rather than guessing. That is what makes the COALESCE
// a behavioural assertion: rewriting it to `COALESCE($1, $1)`, or pointing it at
// the wrong column, is unrecognised and fails loudly instead of passing.
const applySet = (text, params, row) => {
  const setClause = text.slice(text.search(/\bSET\b/i), text.search(/\bWHERE\b/i));
  for (const col of COLUMNS) {
    const coalesced = new RegExp(`${col}\\s*=\\s*COALESCE\\(\\s*\\$(\\d+)\\s*,\\s*${col}\\s*\\)`, 'i');
    const bare = new RegExp(`${col}\\s*=\\s*\\$(\\d+)(?!\\s*,)`, 'i');
    const viaCoalesce = setClause.match(coalesced);
    if (viaCoalesce) {
      row[col] = params[Number(viaCoalesce[1]) - 1] ?? row[col];
      continue;
    }
    const viaBare = setClause.match(bare);
    if (viaBare) {
      row[col] = params[Number(viaBare[1]) - 1];
      continue;
    }
    throw new Error(`unrecognised SET expression for ${col} in: ${setClause.trim()}`);
  }
};

// resolveUser() runs first and reads rows[0].id, so the users upsert must answer
// with a row. Everything else dispatches on the shipped SQL text.
const fakePool = (initialRow) => {
  const queries = [];
  const row = initialRow ? { ...initialRow } : null;
  return {
    queries,
    row: () => row,
    // Stands in for a concurrent writer (e.g. an admin blacklisting a video)
    // landing between this handler's SELECT and its UPDATE.
    mutate: (patch) => Object.assign(row, patch),
    update: () => queries.find((q) => QUESTION_UPDATE.test(q.text)),
    query: async (text, params) => {
      queries.push({ text, params });
      if (/INSERT INTO users/i.test(text)) return { rows: [{ id: 42 }] };
      if (QUESTION_SELECT.test(text)) return { rows: row ? [{ ...row }] : [] };
      if (QUESTION_UPDATE.test(text)) {
        applySet(text, params, row);
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
};

async function startServer(pool) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { oid: 'user-oid-1' }; next(); }); // stands in for middleware/auth
  app.use('/api', makeQuestions(pool));
  const server = await listenForFetch(app);
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function fetchYoutube(pool, questionId = 7) {
  const { server, url } = await startServer(pool);
  try {
    const res = await fetch(`${url}/api/questions/${questionId}/fetch-youtube`, { method: 'POST' });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

const row = (over = {}) => ({
  youtube_keywords: 'subnetting basics',
  question_text: 'What is a subnet mask?',
  youtube_link: null,
  short_youtube_video: null,
  blacklisted_video_ids: [],
  ...over,
});

const reset = () => {
  calls = [];
  behaviour.top = async () => null;
  behaviour.short = async () => null;
};

const TOP = 'https://www.youtube.com/watch?v=aaa';
const SHORT = 'https://www.youtube.com/watch?v=bbb';

test('both links cached: returns them with ZERO YouTube calls and no write', async () => {
  reset();
  const pool = fakePool(row({ youtube_link: TOP, short_youtube_video: SHORT }));
  const { status, body } = await fetchYoutube(pool);

  assert.equal(status, 200);
  assert.deepEqual(body, { youtube_link: TOP, short_youtube_video: SHORT });
  assert.deepEqual(calls, [], 'a cached question must not spend any YouTube quota');
  assert.equal(pool.update(), undefined, 'a cached question must not be written back');
});

// THE REGRESSION TEST FOR THE LIVE DATA LOSS.
// Reachable state, because the UI button renders only when youtube_link is falsy
// (QuestionsList.js:511,522): top missing, short present. Pre-fix, the handler
// called BOTH helpers and wrote both columns, so a null short result wiped a
// working short video for every user.
test('top missing, short cached: a failing top fetch never clobbers the cached short', async () => {
  reset();
  behaviour.top = async () => null; // transient error / no embeddable / all blacklisted
  const pool = fakePool(row({ youtube_link: null, short_youtube_video: SHORT }));
  const { status, body } = await fetchYoutube(pool);

  assert.equal(status, 200);
  assert.equal(body.short_youtube_video, SHORT, 'cached short video must survive');
  assert.equal(body.youtube_link, null);
  assert.equal(pool.row().short_youtube_video, SHORT, 'stored short video must survive');

  assert.deepEqual(
    calls.map((c) => c.kind),
    ['top'],
    'the short helper must not be called when the short link is already cached'
  );
  assert.equal(pool.update(), undefined, 'nothing was fetched, so nothing should be written');
});

test('top missing, short cached: a SUCCEEDING top fetch stores the top and leaves the short', async () => {
  reset();
  behaviour.top = async () => ({ link: TOP });
  const pool = fakePool(row({ youtube_link: null, short_youtube_video: SHORT }));
  const { body } = await fetchYoutube(pool);

  assert.deepEqual(body, { youtube_link: TOP, short_youtube_video: SHORT });
  assert.deepEqual(pool.row(), {
    ...row({ youtube_link: TOP, short_youtube_video: SHORT }),
  });
  assert.deepEqual(pool.update().params, [TOP, null, 7]);
});

// A concurrent writer landing between the SELECT and the UPDATE. adminVideos.js
// clears the column outright when it blacklists a video with no replacement, so
// echoing the pre-fetch snapshot back would silently undo that and put the
// condemned video live again. Only freshly-fetched values may be written.
test('a concurrent admin blacklist is not resurrected by the write-back', async () => {
  reset();
  const pool = fakePool(row({ youtube_link: null, short_youtube_video: SHORT }));
  behaviour.top = async () => {
    pool.mutate({ short_youtube_video: null }); // admin blacklists the short mid-flight
    return { link: TOP };
  };
  await fetchYoutube(pool);

  assert.equal(
    pool.row().short_youtube_video,
    null,
    'must not resurrect a video an admin cleared while the fetch was in flight'
  );
  assert.equal(pool.row().youtube_link, TOP, 'the freshly fetched top link must still be stored');
});

test('short missing, top cached: a failing short fetch never clobbers the cached top', async () => {
  reset();
  behaviour.short = async () => null;
  const pool = fakePool(row({ youtube_link: TOP, short_youtube_video: null }));
  const { body } = await fetchYoutube(pool);

  assert.equal(body.youtube_link, TOP, 'cached top video must survive');
  assert.equal(pool.row().youtube_link, TOP, 'stored top video must survive');
  assert.deepEqual(calls.map((c) => c.kind), ['short']);
});

test('neither cached: fetches both and stores both', async () => {
  reset();
  behaviour.top = async () => ({ link: TOP });
  behaviour.short = async () => ({ link: SHORT });
  const pool = fakePool(row());
  const { body } = await fetchYoutube(pool);

  assert.deepEqual(body, { youtube_link: TOP, short_youtube_video: SHORT });
  assert.deepEqual(calls.map((c) => c.kind).sort(), ['short', 'top']);
  assert.equal(pool.row().youtube_link, TOP);
  assert.equal(pool.row().short_youtube_video, SHORT);
});

test('neither cached and both fetches fail: nothing stored, no write issued', async () => {
  reset();
  const pool = fakePool(row());
  const { body } = await fetchYoutube(pool);

  assert.deepEqual(body, { youtube_link: null, short_youtube_video: null });
  assert.equal(pool.row().youtube_link, null);
  assert.equal(pool.update(), undefined, 'a write that changes nothing should not be issued');
});

test('the admin blacklist is passed through to both helpers', async () => {
  reset();
  const pool = fakePool(row({ blacklisted_video_ids: ['aaa', 'ccc'] }));
  await fetchYoutube(pool);

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.deepEqual(
      call.excludeIds,
      ['aaa', 'ccc'],
      `${call.kind} must not be able to re-store a video an admin blacklisted`
    );
  }
});

// blacklisted_video_ids is TEXT[] NOT NULL DEFAULT '{}' (migration
// 20260224000007_video_blacklist.js), so node-postgres yields [] and never null
// for a live row. The `|| []` in the handler is belt-and-braces for legacy rows;
// this pins the normal case.
test('an empty blacklist is passed through as an empty array', async () => {
  reset();
  const pool = fakePool(row({ blacklisted_video_ids: [] }));
  await fetchYoutube(pool);

  assert.equal(calls.length, 2);
  for (const call of calls) assert.deepEqual(call.excludeIds, []);
});

test('search falls back to the question text when keywords are absent', async () => {
  reset();
  const pool = fakePool(row({ youtube_keywords: null }));
  await fetchYoutube(pool);

  assert.equal(calls[0].searchQuery, 'What is a subnet mask?');
});

test('a missing or soft-deleted question 404s before any YouTube call', async () => {
  reset();
  const pool = fakePool(null);
  const { status } = await fetchYoutube(pool);

  assert.equal(status, 404);
  assert.deepEqual(calls, [], 'a 404 must not spend YouTube quota');
  assert.match(pool.queries.at(-1).text, /deleted_at IS NULL/);
});

test('a non-numeric question id 400s before touching the pool', async () => {
  reset();
  const pool = fakePool(row());
  const { server, url } = await startServer(pool);
  try {
    const res = await fetch(`${url}/api/questions/abc/fetch-youtube`, { method: 'POST' });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(pool.queries, []);
});
