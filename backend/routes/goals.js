const express = require('express');
const resolveUser = require('../middleware/resolveUser');

module.exports = (pool) => {
  const router = express.Router();

  // POST — create or update a goal
  router.post('/addGoal', async (req, res) => {
    const { start_date, goal_date, topic } = req.body;
    try {
      const userId = await resolveUser(req, pool);
      await pool.query(
        `INSERT INTO goals (user_id, start_date, goal_date, topic) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, topic) DO UPDATE SET start_date = $2, goal_date = $3`,
        [userId, start_date, goal_date, topic]
      );
      return res.json({ message: 'Goal saved successfully.' });
    } catch (error) {
      console.error('Error saving goal:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // PATCH — extend exam date only
  router.patch('/goal/:topic', async (req, res) => {
    const topic = parseInt(req.params.topic, 10);
    const { goal_date } = req.body;
    if (!goal_date) return res.status(400).json({ error: 'goal_date is required.' });
    try {
      const userId = await resolveUser(req, pool);
      const result = await pool.query(
        'UPDATE goals SET goal_date = $1 WHERE topic = $2 AND user_id = $3 RETURNING goal_date, start_date',
        [goal_date, topic, userId]
      );
      if (!result.rows.length) return res.status(404).json({ error: 'Goal not found.' });
      return res.json(result.rows[0]);
    } catch (error) {
      console.error('Error extending goal:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // GET — fetch goal for a topic
  router.get('/goal/:topic', async (req, res) => {
    const topic = parseInt(req.params.topic, 10);
    try {
      const userId = await resolveUser(req, pool);
      const result = await pool.query(
        'SELECT goal_date, start_date FROM goals WHERE topic = $1 AND user_id = $2 LIMIT 1',
        [topic, userId]
      );
      return res.json(result.rows[0] || {});
    } catch (error) {
      console.error('Error fetching goal:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // DELETE — remove a goal for a topic
  router.delete('/goal/:topic', async (req, res) => {
    const topic = parseInt(req.params.topic, 10);
    try {
      const userId = await resolveUser(req, pool);
      await pool.query(
        'DELETE FROM goals WHERE topic = $1 AND user_id = $2',
        [topic, userId]
      );
      return res.json({ message: 'Goal deleted successfully.' });
    } catch (error) {
      console.error('Error deleting goal:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  return router;
};
