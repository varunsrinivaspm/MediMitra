import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runEvaluation } from './evaluate.mjs';
import { runJourney } from './runner.mjs';

test('retrieval handles long history, ambiguity and patient isolation', () => {
  const { summary } = runEvaluation();
  assert.equal(summary.retrieval, summary.known);
  assert.equal(summary.negativePass, summary.negative);
  assert.equal(summary.foreign, 0);
});

test('synthetic referral journey completes through real local services', { timeout: 60000 }, async () => {
  const result = await runJourney();
  assert.equal(result.checks.length, 13);
  assert.ok(result.checks.every(check => check.passed));
  assert.ok(result.booking.dueAt);
});
