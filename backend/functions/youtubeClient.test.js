const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const axios = require('axios');
const express = require('express');

// Every YouTube Data API request goes through functions/youtubeClient.js, whose
// timeout ends a request that never gets an answer. These tests point that client
// at a local stand-in for the API that can accept a request and never answer it,
// and check that each call site gives up instead of waiting forever.
//
// No result here depends on how fast this machine is. A request the stand-in
// will answer is sent with no time limit, and one it will not answer has the
// client's 15-second limit shortened (the value shipped is checked first, in its
// own test). A request that does not carry exactly that limit is refused. A
// request sent with axios itself rather than the client fails at once here, so
// nothing in this file reaches the network. TEST_LIMIT only stops a call that
// never settles from hanging the run.

// Set before the helpers load, so their dotenv call cannot replace it.
process.env.YOUTUBE_API_KEY = 'test-key';

const youtubeClient = require('./youtubeClient');
const fetchTopYouTubeVideo = require('./callYoutube');
const fetchTopYouTubeVideoShort = require('./callYoutubeShort');
const makeAdminVideosRouter = require('../routes/adminVideos');
const { listenForFetch } = require('./listenForFetch.testutil');

const SHIPPED_TIMEOUT_MS = youtubeClient.defaults.timeout;
const TEST_TIMEOUT_MS = 200;
const TEST_LIMIT = { timeout: 30_000 };
const YOUTUBE_ORIGIN = 'https://www.googleapis.com';
const SEARCH = '/youtube/v3/search';
const VIDEOS = '/youtube/v3/videos';

// The stand-in API. A path in `stalled` is accepted and never answered; any other
// path answers with one embeddable video. `sent` lists the paths the client was
// asked for, noted as each request leaves it, so a request that times out before
// it reaches the stand-in is listed too.
const stub = { stalled: new Set(), sent: [] };
let stubServer;

before(async () => {
  stubServer = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://stub');
    if (stub.stalled.has(pathname)) return;
    const body = pathname === SEARCH
      ? { items: [{ id: { videoId: 'vid1' }, snippet: { title: 'A video' } }] }
      : { items: [{ id: 'vid1', status: { embeddable: true } }] };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  });
  stubServer.listen(0, '127.0.0.1');
  await new Promise((resolve) => stubServer.once('listening', resolve));
  const stubOrigin = `http://127.0.0.1:${stubServer.address().port}`;

  youtubeClient.interceptors.request.use((config) => {
    if (!config.url.startsWith(`${YOUTUBE_ORIGIN}/youtube/v3/`)) {
      throw new Error(`unexpected YouTube URL: ${config.url}`);
    }
    const { pathname } = new URL(config.url);
    stub.sent.push(pathname);
    if (config.timeout !== SHIPPED_TIMEOUT_MS) {
      throw new Error(`request does not carry the client's time limit: ${config.timeout}`);
    }
    config.timeout = stub.stalled.has(pathname) ? TEST_TIMEOUT_MS : 0;
    config.url = stubOrigin + config.url.slice(YOUTUBE_ORIGIN.length);
    return config;
  });
  axios.interceptors.request.use(() => {
    throw new Error('request sent without the YouTube client');
  });
});

beforeEach(() => {
  stub.stalled.clear();
  stub.sent = [];
});

after(() => {
  stubServer.closeAllConnections();
  stubServer.close();
});

const loggedText = (consoleError) =>
  consoleError.mock.calls.map((call) => call.arguments.map(String).join(' ')).join('\n');

test('the YouTube client gives up on a request after 15 seconds', TEST_LIMIT, () => {
  assert.equal(SHIPPED_TIMEOUT_MS, 15000);
});

for (const [name, helper] of [
  ['fetchTopYouTubeVideo', fetchTopYouTubeVideo],
  ['fetchTopYouTubeVideoShort', fetchTopYouTubeVideoShort],
]) {
  test(`${name} returns the video the API answers with`, TEST_LIMIT, async () => {
    const video = await helper('subnetting');
    assert.deepEqual(video, { title: 'A video', link: 'https://www.youtube.com/watch?v=vid1' });
    assert.deepEqual(stub.sent, [SEARCH, VIDEOS]);
  });

  test(`${name} returns null when the search request gets no answer`, TEST_LIMIT, async (t) => {
    stub.stalled.add(SEARCH);
    const consoleError = t.mock.method(console, 'error', () => {});
    const video = await helper('subnetting');
    assert.equal(video, null);
    assert.deepEqual(stub.sent, [SEARCH]);
    assert.match(loggedText(consoleError), new RegExp(`timeout of ${TEST_TIMEOUT_MS}ms exceeded`));
  });

  test(`${name} returns null when the status request gets no answer`, TEST_LIMIT, async (t) => {
    stub.stalled.add(VIDEOS);
    const consoleError = t.mock.method(console, 'error', () => {});
    const video = await helper('subnetting');
    assert.equal(video, null);
    assert.deepEqual(stub.sent, [SEARCH, VIDEOS]);
    assert.match(loggedText(consoleError), new RegExp(`timeout of ${TEST_TIMEOUT_MS}ms exceeded`));
  });
}

// The real adminOnly runs against this pool, which answers its role check.
const fixNonEmbeddablePool = () => ({
  query: async (text) => {
    if (/FROM user_roles/.test(text)) return { rows: [{ '?column?': 1 }] };
    if (/SELECT id, youtube_keywords/.test(text)) {
      return {
        rows: [{
          id: 1,
          youtube_keywords: 'subnetting',
          youtube_link: 'https://www.youtube.com/watch?v=vid1',
          short_youtube_video: null,
          blacklisted_video_ids: [],
        }],
      };
    }
    throw new Error(`unexpected query: ${text}`);
  },
});

async function postFixNonEmbeddable() {
  const app = express();
  app.use((req, _res, next) => { req.auth = { oid: 'admin-oid' }; next(); });
  app.use('/api', makeAdminVideosRouter(fixNonEmbeddablePool()));
  const server = await listenForFetch(app);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/fix-non-embeddable`, {
      method: 'POST',
    });
    return { status: res.status, body: await res.json() };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('POST /admin/fix-non-embeddable reports the scan when the API answers', TEST_LIMIT, async () => {
  const { status, body } = await postFixNonEmbeddable();
  assert.equal(status, 200);
  assert.deepEqual(body, { scanned: 1, nonEmbeddableFound: 0, fixed: 0, failed: 0 });
  assert.deepEqual(stub.sent, [VIDEOS]);
});

test('POST /admin/fix-non-embeddable answers 500 when the status request gets no answer', TEST_LIMIT, async (t) => {
  stub.stalled.add(VIDEOS);
  const consoleError = t.mock.method(console, 'error', () => {});
  const { status } = await postFixNonEmbeddable();
  assert.equal(status, 500);
  assert.deepEqual(stub.sent, [VIDEOS]);
  const err = consoleError.mock.calls.map((call) => call.arguments[1]).find((arg) => arg instanceof Error);
  assert.equal(err?.code, 'ECONNABORTED');
  assert.match(err.message, new RegExp(`timeout of ${TEST_TIMEOUT_MS}ms exceeded`));
});
