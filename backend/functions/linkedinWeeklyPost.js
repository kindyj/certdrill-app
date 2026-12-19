const axios = require('axios');

const LINKEDIN_API = 'https://api.linkedin.com/v2/ugcPosts';
const MAX_LENGTH = 3000;

function buildPostText(q) {
    const lines = [];

    // Header
    const header = q.examnumber
        ? `📚 Question of the Week from CertDrill.com — ${q.topic_name} (${q.examnumber})`
        : `📚 Question of the Week from CertDrill.com — ${q.topic_name}`;
    lines.push(header, '');

    // Question
    lines.push(q.question_text, '');

    // Options (if present) — stored as JSON array
    if (q.options && q.options.trim()) {
        try {
            const opts = JSON.parse(q.options);
            const labels = ['A', 'B', 'C', 'D', 'E'];
            lines.push(...opts.map((o, i) => `${labels[i] || i + 1}) ${o}`), '');
        } catch {
            lines.push(q.options.trim(), '');
        }
    }

    // Answer
    lines.push(`💡 Answer: ${q.correct_answer}`, '');

    // Explanation
    if (q.explanation && q.explanation.trim()) {
        lines.push(q.explanation.trim(), '');
    }

    // Incorrect answer explanations — stored as JSON array
    if (q.incorrect_explanations && q.incorrect_explanations.trim()) {
        try {
            const incorrects = JSON.parse(q.incorrect_explanations);
            lines.push('❌ Why the others are wrong:');
            lines.push(...incorrects.map((e, i) => `${i + 1}. ${e}`), '');
        } catch {
            lines.push(q.incorrect_explanations.trim(), '');
        }
    }

    // Example
    if (q.example && q.example.trim()) {
        lines.push(`📌 Example: ${q.example.trim()}`, '');
    }

    // Resources section
    const resources = [];
    if (q.youtube_link && q.youtube_link.trim()) resources.push(`• 📹 YouTube: ${q.youtube_link.trim()}`);
    if (q.docs_url && q.docs_url.trim()) resources.push(`• 📄 Docs: ${q.docs_url.trim()}`);
    resources.push('• Hands-on lab guides');
    resources.push('• Hundreds of practice questions');

    lines.push('🎓 On CertDrill you\'ll also find:');
    lines.push(...resources, '');

    // CTA
    lines.push('👉 Study at certdrill.com', '');

    // Hashtags
    const tags = [];
    if (q.examnumber) tags.push(`#${q.examnumber.replace(/[^a-zA-Z0-9]/g, '')}`);
    if (q.vendor && q.vendor.trim()) tags.push(`#${q.vendor.replace(/[^a-zA-Z0-9]/g, '')}`);
    tags.push('#CertDrill', '#CertificationExam', '#StudyTips');
    lines.push(tags.join(' '));

    let text = lines.join('\n');

    // Truncate gracefully if over limit
    if (text.length > MAX_LENGTH) {
        text = text.slice(0, MAX_LENGTH - 3) + '...';
    }

    return text;
}

async function linkedinWeeklyPost(pool) {
    const token = process.env.LINKEDIN_ACCESS_TOKEN;
    const personUrn = process.env.LINKEDIN_PERSON_URN;

    if (!token || !personUrn) {
        console.log('[linkedin-cron] Skipping — LINKEDIN_ACCESS_TOKEN or LINKEDIN_PERSON_URN not set');
        return;
    }

    try {
        // Pick the richest unposted question from Certifications
        const { rows } = await pool.query(`
            SELECT q.*, t.name AS topic_name, t.examnumber, t.vendor,
              (CASE WHEN q.explanation            IS NOT NULL AND q.explanation            <> '' THEN 1 ELSE 0 END +
               CASE WHEN q.example                IS NOT NULL AND q.example                <> '' THEN 1 ELSE 0 END +
               CASE WHEN q.youtube_link           IS NOT NULL AND q.youtube_link           <> '' THEN 1 ELSE 0 END +
               CASE WHEN q.docs_url               IS NOT NULL AND q.docs_url               <> '' THEN 1 ELSE 0 END +
               CASE WHEN q.incorrect_explanations IS NOT NULL AND q.incorrect_explanations <> '' THEN 1 ELSE 0 END
              ) AS richness_score
            FROM questions q
            JOIN topics t ON t.id = q.topic_id
            JOIN groups g ON g.id = t.group_id
            JOIN domains d ON d.id = g.domain_id
            WHERE d.name = 'Certifications'
              AND q.linkedin_posted_at IS NULL
              AND t.deleted_at IS NULL
              AND q.deleted_at IS NULL   -- issue #61: never post a soft-deleted question publicly
            ORDER BY richness_score DESC, RANDOM()
            LIMIT 1
        `);

        if (rows.length === 0) {
            console.log('[linkedin-cron] No unposted Certification questions found');
            return;
        }

        const q = rows[0];
        const text = buildPostText(q);

        await axios.post(
            LINKEDIN_API,
            {
                author: personUrn,
                lifecycleState: 'PUBLISHED',
                specificContent: {
                    'com.linkedin.ugc.ShareContent': {
                        shareCommentary: { text },
                        shareMediaCategory: 'NONE',
                    },
                },
                visibility: {
                    'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC',
                },
            },
            {
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                    'X-Restli-Protocol-Version': '2.0.0',
                    'LinkedIn-Version': '202210',
                },
                timeout: 15000,
            }
        );

        await pool.query('UPDATE questions SET linkedin_posted_at = NOW() WHERE id = $1', [q.id]);
        console.log(`[linkedin-cron] Posted question #${q.id} "${q.topic_name}" (richness: ${q.richness_score}/5)`);

    } catch (err) {
        const status = err.response?.status;
        const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
        console.error(`[linkedin-cron] Failed: HTTP ${status ?? 'N/A'} — ${detail}`);
    }
}

module.exports = linkedinWeeklyPost;
