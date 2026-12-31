// httpUrl.js — a link from a model's answer, or null when it is not an http(s) address.

/** @returns {string|null} */
function httpUrl(value) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    return URL.canParse(text) && /^https?:$/.test(new URL(text).protocol) ? text : null;
}

module.exports = { httpUrl };
