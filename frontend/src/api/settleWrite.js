// Decides whether an authFetch write was accepted, in one place for every write site.
//
// fetch resolves for any HTTP status and rejects only when no response arrives, so a
// 400, 429 or 500 comes back as a resolved promise. A caller that treats "it did not
// throw" as "it saved" tells the user their work was kept when it was not.

const TRY_AGAIN = 'Please try again.';
const TIMED_OUT = 'The request timed out. Please try again.';

// For 429 and 503 the server's `error` text tells the user when to come back. For other
// statuses it names our own failure ("Database query error") and is no help to them.
const STATUSES_WITH_ADVICE = new Set([429, 503]);

function adviceFor(status, body) {
  const serverText = typeof body?.error === 'string' ? body.error.trim() : '';
  if (STATUSES_WITH_ADVICE.has(status) && serverText) return serverText;
  return TRY_AGAIN;
}

/**
 * Waits for an authFetch write and reports whether the server accepted it. Never rejects.
 *
 * @param {Promise<Response>} request  the authFetch(...) call itself, not yet awaited
 * @param {string} failure  the first sentence the user sees when it fails,
 *   for example "Your answer was not saved."
 * @returns {Promise<object>} one of
 *   { ok: true,  status, data }           a 2xx response; data is the parsed JSON body,
 *                                         or {} when the body is not a JSON object, so a
 *                                         caller can read fields from it
 *   { ok: false, status, data, message }  any other status; data is the parsed JSON body,
 *                                         or null when the body is not JSON
 *   { ok: false, status: null, data: null, message }  no response (network error, timeout)
 */
export async function settleWrite(request, failure) {
  let res;
  try {
    res = await request;
  } catch (err) {
    const advice = err?.name === 'AbortError' ? TIMED_OUT : TRY_AGAIN;
    return { ok: false, status: null, data: null, message: `${failure} ${advice}` };
  }
  const data = await res.json().catch(() => null);
  if (res.ok) return { ok: true, status: res.status, data: data !== null && typeof data === 'object' ? data : {} };
  return { ok: false, status: res.status, data, message: `${failure} ${adviceFor(res.status, data)}` };
}
