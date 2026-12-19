const { rateLimit, MemoryStore } = require('express-rate-limit');
const { paidCallStarted } = require('./paidCall');

// Builds an express-rate-limit limiter that counts every request it admits, and gives the
// hit back only when the response finishes with a status of 400 or more before the route
// started a paid call (see paidCall.js). Every other admitted request keeps its hit.
//
// The key given back is the one this limiter counted, read from req.rateLimit at
// admission, before any later middleware can replace that property.
function chargeUnlessFailed(options) {
  const store = new MemoryStore();
  const limiter = rateLimit({ ...options, store, skipFailedRequests: false });

  return function chargeUnlessFailedLimiter(req, res, next) {
    limiter(req, res, (err) => {
      if (err) return next(err);
      const { key } = req.rateLimit;
      res.once('finish', () => {
        if (res.statusCode >= 400 && !paidCallStarted(res)) store.decrement(key);
      });
      return next();
    });
  };
}

module.exports = { chargeUnlessFailed };
