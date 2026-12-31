// subtopicForGeneration.js — which subtopic a topic's next question is generated for.

// The linked subtopics a new question could be served through, emptiest first.
// A link at its `max_questions` is left out: the topic would not serve one more
// question from it, so generating there would never bring the topic nearer its
// target.
const NEXT_SUBTOPIC_SQL = `
    SELECT s.id, s.name, s.description, (ts.max_questions - COUNT(q.id))::int AS room
    FROM topic_subtopics ts
    JOIN subtopics s ON s.id = ts.subtopic_id
    LEFT JOIN questions q ON q.subtopic_id = s.id AND q.deleted_at IS NULL
    WHERE ts.topic_id = $1
    GROUP BY s.id, ts.max_questions
    HAVING ts.max_questions IS NULL OR COUNT(q.id) < ts.max_questions
    ORDER BY COUNT(q.id), s.id
    LIMIT 1`;

/**
 * @param {object} pool - pg Pool
 * @param {number|string} topicId
 * @returns {Promise<{id: number, name: string, description: string, room: number|null}|null>} the linked
 *   subtopic with the fewest live questions, or null when the topic has no linked
 *   subtopic with room: its question is then generated for the topic alone. `room` is how
 *   many more questions the link serves, null for no limit
 */
async function pickSubtopicForGeneration(pool, topicId) {
    const { rows } = await pool.query(NEXT_SUBTOPIC_SQL, [topicId]);
    return rows[0] || null;
}

module.exports = { pickSubtopicForGeneration };
