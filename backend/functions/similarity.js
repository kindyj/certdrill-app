function cosineSimilarity(vecA, vecB) {
  // Mismatched dimensions can't be compared — vecB[idx] would be undefined and
  // the dot product would be NaN. Callers pass same-model embeddings, so a
  // mismatch means a bug upstream; treat as "not similar" (0) rather than
  // returning NaN, which would silently poison dedup comparisons.
  if (vecA.length !== vecB.length) return 0;
  const dotProduct = vecA.reduce((acc, val, idx) => acc + val * vecB[idx], 0);
  const magnitudeA = Math.sqrt(vecA.reduce((acc, val) => acc + val * val, 0));
  const magnitudeB = Math.sqrt(vecB.reduce((acc, val) => acc + val * val, 0));
  if (magnitudeA === 0 || magnitudeB === 0) return 0;
  return dotProduct / (magnitudeA * magnitudeB);
}

module.exports = cosineSimilarity;
