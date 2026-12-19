const { test } = require('node:test');
const assert = require('node:assert/strict');
const cosineSimilarity = require('./similarity');

// cosineSimilarity is the one genuinely pure function in the backend: no DB, no
// network, deterministic. These tests pin its behaviour — including the
// zero-magnitude guard that a naive rewrite would drop (and then divide by zero).

test('identical vectors -> 1', () => {
  assert.equal(cosineSimilarity([1, 2, 3], [1, 2, 3]), 1);
});

test('orthogonal vectors -> 0', () => {
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
});

test('opposite vectors -> -1', () => {
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1);
});

test('same direction, different magnitude -> 1', () => {
  assert.ok(Math.abs(cosineSimilarity([1, 2, 3], [2, 4, 6]) - 1) < 1e-12);
});

test('known non-trivial value', () => {
  // dot([1,2],[2,3]) = 8 ; |a||b| = sqrt(5)*sqrt(13) = sqrt(65)
  assert.ok(Math.abs(cosineSimilarity([1, 2], [2, 3]) - 8 / Math.sqrt(65)) < 1e-12);
});

test('zero vector -> 0 (guard: no NaN, no throw)', () => {
  assert.equal(cosineSimilarity([0, 0, 0], [1, 2, 3]), 0); // magnitudeA === 0
  assert.equal(cosineSimilarity([1, 2, 3], [0, 0, 0]), 0); // magnitudeB === 0
  assert.equal(cosineSimilarity([0, 0], [0, 0]), 0); // both zero
});

test('mismatched dimensions -> 0 (guard: no NaN)', () => {
  assert.equal(cosineSimilarity([1, 2, 3], [1, 2]), 0);
  assert.equal(cosineSimilarity([1, 2], [1, 2, 3]), 0);
});
