const express = require('express');
const getEmbeddings = require('../functions/getEmbeddingsFromOpenAI');
const cosineSimilarity = require('../functions/similarity');
const { markPaidCallStarted } = require('../middleware/paidCall');

module.exports = (_pool) => {
  const router = express.Router();

  // POST — compute cosine similarity between two text strings
  router.post('/compute-similarity', async (req, res) => {
    const { text1, text2 } = req.body;
    if (!text1 || !text2) {
      return res.status(400).json({ error: 'Both text1 and text2 are required.' });
    }
    try {
      markPaidCallStarted(res);
      const [embedding1, embedding2] = await Promise.all([
        getEmbeddings(text1),
        getEmbeddings(text2),
      ]);
      const similarity = cosineSimilarity(embedding1, embedding2);
      res.json({ similarity });
    } catch (error) {
      if (error.status === 429) {
        return res.status(429).json({ error: 'OpenAI rate limit reached. Please try again shortly.' });
      }
      console.error('Error in /api/compute-similarity:', error.message);
      res.status(500).json({ error: 'Failed to compute similarity.' });
    }
  });

  return router;
};
