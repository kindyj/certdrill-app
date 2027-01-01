import { readJson } from './readJson';
import { reply, networkError, timeoutError } from '../testing/dom.testutil';

test('a 2xx answer gives its parsed body, whatever its shape', async () => {
  expect(await readJson(reply(200, { completions: ['docs'] }))).toEqual({ completions: ['docs'] });
  expect(await readJson(reply(200, [1, 2]))).toEqual([1, 2]);
  expect(await readJson(reply(200, []))).toEqual([]);
});

test.each([400, 401, 403, 404, 429, 500, 503])('a %i answer rejects with its status and never gives the error body', async (status) => {
  await expect(readJson(reply(status, { error: 'Database query error' })))
    .rejects.toThrow(`Failed to load: the server answered ${status}.`);
});

test('no response, a timeout and a body that is not JSON all reject', async () => {
  await expect(readJson(networkError())).rejects.toThrow('Failed to fetch');
  await expect(readJson(timeoutError())).rejects.toThrow('The operation was aborted.');
  await expect(readJson(reply(200))).rejects.toThrow('Unexpected token');
});
