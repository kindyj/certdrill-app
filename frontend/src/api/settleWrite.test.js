import { settleWrite } from './settleWrite';
import { reply, networkError, timeoutError } from '../testing/dom.testutil';

const FAILURE = 'Your answer was not saved.';

test('a 2xx response is saved and carries the parsed body', async () => {
  await expect(settleWrite(reply(201, { userAnswerId: 42 }), FAILURE))
    .resolves.toEqual({ ok: true, status: 201, data: { userAnswerId: 42 } });
  await expect(settleWrite(reply(200, { message: 'Saved.' }), FAILURE))
    .resolves.toEqual({ ok: true, status: 200, data: { message: 'Saved.' } });
});

test('a 2xx response whose body is not a JSON object is still saved, with an empty object as its data', async () => {
  await expect(settleWrite(reply(204), FAILURE))
    .resolves.toEqual({ ok: true, status: 204, data: {} });
  for (const body of [null, 'Created', 42]) {
    await expect(settleWrite(reply(200, body), FAILURE))
      .resolves.toEqual({ ok: true, status: 200, data: {} });
  }
});

test('a 500 is not saved, and the server error text is not shown', async () => {
  await expect(settleWrite(reply(500, { error: 'Database query error' }), FAILURE))
    .resolves.toEqual({
      ok: false,
      status: 500,
      data: { error: 'Database query error' },
      message: 'Your answer was not saved. Please try again.',
    });
});

test('a 400, 401, 403 or 404 is not saved', async () => {
  for (const status of [400, 401, 403, 404]) {
    const result = await settleWrite(reply(status, { error: 'Something specific' }), FAILURE);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(status);
    expect(result.message).toBe('Your answer was not saved. Please try again.');
  }
});

test('a 429 shows the server text that says when to come back', async () => {
  const result = await settleWrite(
    reply(429, { error: 'Too many requests. Please try again in about 3 minutes.' }),
    FAILURE,
  );
  expect(result.ok).toBe(false);
  expect(result.message).toBe('Your answer was not saved. Too many requests. Please try again in about 3 minutes.');
});

test('the server text is shown without the space around it', async () => {
  const result = await settleWrite(reply(429, { error: '  Try again in about 3 minutes.\n' }), FAILURE);
  expect(result.message).toBe('Your answer was not saved. Try again in about 3 minutes.');
});

test('a 503 shows the server text', async () => {
  const result = await settleWrite(reply(503, { error: 'This feature is paused right now.' }), FAILURE);
  expect(result.ok).toBe(false);
  expect(result.message).toBe('Your answer was not saved. This feature is paused right now.');
});

test('a 429 or 503 without usable server text falls back to try again', async () => {
  for (const body of [undefined, {}, { error: '' }, { error: '   ' }, { error: 42 }, { message: 'Success-shaped body' }]) {
    const result = await settleWrite(reply(429, body), FAILURE);
    expect(result.ok).toBe(false);
    expect(result.message).toBe('Your answer was not saved. Please try again.');
  }
  const html = await settleWrite(reply(503), FAILURE);
  expect(html).toEqual({ ok: false, status: 503, data: null, message: 'Your answer was not saved. Please try again.' });
});

test('a request that gets no response is not saved', async () => {
  await expect(settleWrite(networkError(), FAILURE))
    .resolves.toEqual({ ok: false, status: null, data: null, message: 'Your answer was not saved. Please try again.' });
});

test('a request that times out says so', async () => {
  await expect(settleWrite(timeoutError(), FAILURE))
    .resolves.toEqual({
      ok: false,
      status: null,
      data: null,
      message: 'Your answer was not saved. The request timed out. Please try again.',
    });
});

test('a request that rejects with no reason is not saved, and the helper still does not reject', async () => {
  for (const reason of [undefined, null]) {
    await expect(settleWrite(Promise.reject(reason), FAILURE))
      .resolves.toEqual({ ok: false, status: null, data: null, message: 'Your answer was not saved. Please try again.' });
  }
});
