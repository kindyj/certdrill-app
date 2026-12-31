// fillTemplate.js — fills the {{placeholders}} of a prompt template.

/**
 * Fills every {{name}} in `template` that `values` has, in one pass: text that is
 * put in is never searched again, so a "{{...}}" or a "$&" inside a stored question
 * or a typed name stays as written. A null or undefined value leaves nothing behind.
 * @param {string} template
 * @param {Object<string, *>} values
 * @returns {string}
 */
const fillTemplate = (template, values) => template.replace(
    /\{\{(\w+)\}\}/g,
    (placeholder, name) => (Object.hasOwn(values, name) ? String(values[name] ?? '') : placeholder)
);

module.exports = { fillTemplate };
