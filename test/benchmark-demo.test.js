import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApproval, applyEvaluation } from '../src/engine/index.js';
import { runBenchmark } from '../benchmark/run.js';
import { demoApprovalInput, demoSteps } from '../fixtures/demo-scenario.js';

test('benchmark: every task verdict matches expectation', () => {
  const { rows, metrics } = runBenchmark();
  for (const r of rows) assert.ok(r.ok, `${r.id}: got ${r.verdict}`);
  assert.equal(metrics.passed, metrics.tasks);
  assert.ok(rows.filter((r) => r.category === 'opponents-can').length >= 3);
  assert.ok(rows.filter((r) => r.category === 'opponents-struggle').length >= 3);
  assert.ok(rows.filter((r) => r.category === 'both-fail').length >= 3);
});

// Regression framing only: both opponents are hand-modelled behaviours
// (stale dismissal, suspect-link flagging), not shipped products, and
// the rates use different denominators. This test guards the fixture
// expectations; it is not evidence of superiority over any real tool.
test('benchmark: fixture regression — VOID pointless re-review rate below both modelled opponents', () => {
  const { metrics } = runBenchmark();
  assert.ok(metrics.void.rate < metrics.suspect.rate);
  assert.ok(metrics.void.rate < metrics.stale.rate);
  // The one VOID pointless void is the moved-anchor fail-closed cost,
  // admitted in the both-fail set — not hidden.
  assert.equal(metrics.void.pointless, 1);
  assert.ok(metrics.misses >= 3);
});

test('benchmark: cross-artifact change is invisible to stale dismissal', () => {
  const { rows } = runBenchmark();
  const row = rows.find((r) => r.id === 'struggle-cross-artifact');
  assert.equal(row.stale, false);
  assert.equal(row.verdict, 'void');
  assert.match(row.voidReasons[0].change, /500 -> 5000/);
});

test('demo script beats fire in order', () => {
  const input = demoApprovalInput();
  let approval = createApproval(input);
  let snapshot = input.snapshot;
  assert.equal(approval.verdict, 'valid');
  for (const step of demoSteps) {
    snapshot = step.mutate(JSON.parse(JSON.stringify(snapshot)));
    const result = applyEvaluation(approval, snapshot, {
      at: '2026-12-20T09:00:00Z',
      changedBy: { accountId: 'user:editor', displayName: 'Editor' },
      sourceRef: 'confluence:spec#refund-policy',
    });
    approval = result.approval;
    assert.equal(approval.verdict, step.expect.verdict, step.name);
    assert.equal(result.event, step.expect.event, step.name);
  }
});
