// Reads the JSON body of an authFetch GET, in one place for every read site.
//
// fetch resolves for any HTTP status, so a 404 or 500 comes back as a resolved promise
// whose body is `{ error: ... }`. A caller that parses it without checking the status shows
// that error body as if it were the data it asked for.

/**
 * Waits for an authFetch read and returns its parsed JSON body. Rejects when the server
 * answered with an error status, when no response arrived (network error, timeout) and when
 * the body is not JSON, so a caller's one `catch` is where it shows that nothing loaded.
 *
 * @param {Promise<Response>|Response} request  the authFetch(...) call itself, or its
 *   response when the caller has looked at the status first
 * @returns {Promise<*>} the parsed body of a 2xx response
 */
export async function readJson(request) {
  const res = await request;
  if (!res.ok) throw new Error(`Failed to load: the server answered ${res.status}.`);
  return res.json();
}
