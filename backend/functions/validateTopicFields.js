// Shared validation for the six editable topic fields.
//
// Both the admin PATCH handler (routes/adminTopics.js) and the topic-merge
// endpoint (routes/adminTopicsMerge.js) write these columns. They used to carry
// separate rules — PATCH validated, merge only whitelisted the field *names* —
// so merge accepted a negative expected_exam_questions or a 10 MB name. Keeping
// the rules here means the two write paths cannot drift apart again.

const ALLOWED_TOPIC_FIELDS = ['name', 'vendor', 'examnumber', 'expected_exam_questions', 'official_url', 'lab_guide_viable'];

// Returns an error string, or null when every field present in `fields` is valid.
// Absent fields are skipped — both callers support partial updates.
function validateTopicFields(fields) {
    const { name, vendor, examnumber, expected_exam_questions, official_url, lab_guide_viable } = fields;

    if (name !== undefined) {
        if (typeof name !== 'string' || name.trim().length === 0) return 'name must be a non-empty string.';
        if (name.length > 200) return 'name too long (max 200).';
    }
    if (vendor !== undefined) {
        if (typeof vendor !== 'string') return 'vendor must be a string.';
        if (vendor.length > 100) return 'vendor too long (max 100).';
    }
    if (examnumber !== undefined) {
        if (typeof examnumber !== 'string') return 'examnumber must be a string.';
        if (examnumber.length > 50) return 'examnumber too long (max 50).';
    }
    if (expected_exam_questions !== undefined) {
        // Rejects true/[]/{}/'12abc' — parseInt alone would coerce several of these.
        if (typeof expected_exam_questions !== 'number' && typeof expected_exam_questions !== 'string') {
            return 'expected_exam_questions must be a non-negative integer.';
        }
        const n = Number(expected_exam_questions);
        if (!Number.isInteger(n) || n < 0) return 'expected_exam_questions must be a non-negative integer.';
        if (n > 10000) return 'expected_exam_questions too large (max 10000).';
    }
    if (official_url !== undefined && official_url !== null) {
        if (typeof official_url !== 'string') return 'official_url must be a string or null.';
        if (official_url.length > 2048) return 'official_url too long (max 2048).';
    }
    if (lab_guide_viable !== undefined) {
        if (typeof lab_guide_viable !== 'boolean') return 'lab_guide_viable must be a boolean.';
    }

    return null;
}

// Coerce a validated field to the form the column expects.
function normalizeTopicField(field, value) {
    if (field === 'name') return value.trim();
    if (field === 'expected_exam_questions') return Number(value);
    if (field === 'official_url') return value ?? null;
    return value;
}

module.exports = { ALLOWED_TOPIC_FIELDS, validateTopicFields, normalizeTopicField };
