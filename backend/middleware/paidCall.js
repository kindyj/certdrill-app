// Marks that a request has started a paid external call (an OpenAI model or embedding
// call). A route calls markPaidCallStarted(res) immediately before its first one.
//
// Once it is set, the request keeps its rate-limit hit (chargeUnlessFailed) and its
// daily-quota row (checkQuota) whatever status the response ends with. A 4xx or 5xx
// answered before the mark is still free.
function markPaidCallStarted(res) {
  res.locals.paidCallStarted = true;
}

function paidCallStarted(res) {
  return res.locals.paidCallStarted === true;
}

module.exports = { markPaidCallStarted, paidCallStarted };
