/**
 * Delete a question from the database
 * @param {object} pool - PostgreSQL database connection pool
 * @returns {Express.Router} - An Express router handling the delete operation
 */

const { listenForClientErrors } = require('../functions/clientErrorListener');

function deleteQuestion(pool) {
    const router = require('express').Router({ mergeParams: true });

    router.delete('/', async (req, res) => {
        const adminOids = (process.env.ADMIN_OIDS || '').split(',').map(s => s.trim()).filter(Boolean);
        const callerOid = req.auth?.oid || req.auth?.sub;
        if (!callerOid || !adminOids.includes(callerOid)) {
            return res.status(403).json({ success: false, message: 'Admin access required.' });
        }

        const questionId = parseInt(req.params.questionId, 10);

        let client;
        let detachErrorListener = () => {};
        try {
            client = await pool.connect();
        } catch (error) {
            console.error('Error acquiring a database client to delete question:', error);
            return res.status(500).json({ success: false, message: 'Error deleting question' });
        }
        try {
            detachErrorListener = listenForClientErrors(client, 'delete-question');
            await client.query('BEGIN');
            await client.query('DELETE FROM user_answers WHERE question_id = $1', [questionId]);
            const result = await client.query('DELETE FROM questions WHERE id = $1 RETURNING *', [questionId]);
            await client.query('COMMIT');

            if (result.rowCount > 0) {
                return res.status(200).json({
                    success: true,
                    message: 'Question deleted successfully',
                    deletedQuestion: result.rows[0],
                });
            } else {
                return res.status(404).json({
                    success: false,
                    message: 'No question found with the given ID',
                });
            }
        } catch (error) {
            // A failed ROLLBACK is logged, and the original error still gets its 500.
            await client.query('ROLLBACK').catch(rollbackError =>
                console.error('Error rolling back question delete:', rollbackError));
            console.error('Error deleting question:', error);
            return res.status(500).json({
                success: false,
                message: 'Error deleting question',
                error: error.message,
            });
        } finally {
            detachErrorListener();
            client.release();
        }
    });

    return router;
}

// Export the function
module.exports = deleteQuestion;