const { STATUS_CODES } = require('http');

// The last middleware server.js registers. An error a handler throws, rejects (server.js
// requires express-async-errors so an async handler's rejection arrives here too) or passes
// to next() ends here as a JSON response, and the process keeps serving.
//
// The status is 500 unless the error is a 4xx marked `expose`, the http-errors convention
// that express.json() follows for a body it cannot parse. An error from an upstream API can
// carry that API's status (401, 429, ...); it is still our failure, so it stays a 500. The
// body never carries the error's message or stack.
module.exports = function errorHandler(err, req, res, next) {
    if (res.headersSent) {
        // Too late to answer: Express's default handler logs the error and closes the connection.
        return next(err);
    }
    const clientError = err?.expose === true && Number.isInteger(err.status) && err.status >= 400 && err.status < 500;
    const status = clientError ? err.status : 500;
    console.error(`[error] ${req.method} ${req.path} -> ${status}:`, err?.stack || err);
    res.status(status).json({ error: clientError ? STATUS_CODES[status] : 'Internal server error.' });
};
