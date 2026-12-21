// clientErrorListener.js — keeps a checked-out pool client's 'error' event handled.
//
// pg-pool removes its own 'error' listener from a client while it is checked out
// (it re-adds it on release). An 'error' event on an EventEmitter with no listener
// is thrown, so if the connection dies while code holds the client, the error would
// surface as an uncaughtException and server.js would exit the process. The query
// in flight rejects on its own; this only makes sure the event itself has a handler.
//
// Usage: attach right after pool.connect(), and call the returned function before
// every client.release().

function listenForClientErrors(client, label) {
    const onError = (err) => {
        console.error(`[${label}] database connection error on a checked-out client:`, err && err.message);
    };
    client.on('error', onError);
    return () => client.removeListener('error', onError);
}

module.exports = { listenForClientErrors };
