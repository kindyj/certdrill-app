// Middleware to log AI endpoint requests and responses

function aiLogger(req, res, next) {
    const start = Date.now();
    const ip = req.ip || req.socket.remoteAddress;

    console.log(JSON.stringify({
        type: 'ai_request',
        timestamp: new Date().toISOString(),
        ip,
        method: req.method,
        path: req.originalUrl,
    }));

    res.on('finish', () => {
        console.log(JSON.stringify({
            type: 'ai_response',
            timestamp: new Date().toISOString(),
            ip,
            method: req.method,
            path: req.originalUrl,
            status: res.statusCode,
            durationMs: Date.now() - start,
        }));
    });

    next();
}

module.exports = aiLogger;
