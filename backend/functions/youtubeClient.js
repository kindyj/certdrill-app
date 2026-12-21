// The HTTP client for every YouTube Data API request. axios waits forever by
// default (its `timeout` is 0), so requests go through this instance, which
// gives up after 15 seconds, the same limit as the backend's other axios calls.
const axios = require('axios');

const youtubeClient = axios.create({ timeout: 15000 });

module.exports = youtubeClient;
