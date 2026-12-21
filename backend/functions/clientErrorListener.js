// clientErrorListener.js — handles 'error' events on a checked-out pool client.
//
// listenForClientErrors(client, label) attaches an 'error' handler that logs the
// event, and returns a function that removes it. Attach it right after
// pool.connect() and call the returned function before every client.release().

function listenForClientErrors(client, label) {
    const onError = (err) => {
        console.error(`[${label}] database connection error on a checked-out client:`, err && err.message);
    };
    client.on('error', onError);
    return () => client.removeListener('error', onError);
}

module.exports = { listenForClientErrors };
