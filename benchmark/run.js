// Runs the benchmark task set against the engine and two opponent models.
// Prints the table the demo shows and the two numbers the pitch is allowed
// to quote: pointless re-review rate and premise coverage. Nothing else.

import { createApproval, applyEvaluation, changedPaths, unattestedChanges }
  from '../src/engine/index.js';
import { tasks, benchmarkPremises, benchmarkSnapshot } from './tasks.js';

const clone = (x) => JSON.parse(JSON.stringify(x));

// Stale dismissal watches the approved issue itself; suspect links watch
// linked artifacts too. Both fire on any change they can see.
const staleTriggers = (paths) =>
  paths.some((p) => !p.startsWith('evidence.'));
const suspectTriggers = (paths) => paths.length > 0;

export function runBenchmark() {
  const rows = tasks.map((task) => {
    const before = task.setup ? task.setup(benchmarkSnapshot()) : benchmarkSnapshot();
    const approval = createApproval({
      approvalId: `bench_${task.id}`, issueKey: 'PAY-142',
      approver: { accountId: 'user:approver', displayName: 'Approver' },
      premises: task.premises ? task.premises() : benchmarkPremises(),
      proposedCount: 5, snapshot: before, at: '2026-12-19T15:00:00Z',
    });
    const after = task.mutate(clone(before));
    const { approval: next, event } = applyEvaluation(approval, after, {
      at: '2026-12-20T09:00:00Z',
      changedBy: { accountId: 'user:editor', displayName: 'Editor' },
      sourceRef: 'benchmark',
    });
    const paths = changedPaths(before, after);
    return {
      id: task.id, category: task.category, name: task.name,
      verdict: next.verdict, expectVerdict: task.expectVerdict,
      ok: next.verdict === task.expectVerdict, event,
      stale: staleTriggers(paths), suspect: suspectTriggers(paths),
      miss: Boolean(task.miss), pointlessVoid: Boolean(task.pointlessVoid),
      unattested: unattestedChanges(approval, before, after),
      voidReasons: next.voidReasons,
    };
  });

  // A re-review is pointless when it fires although no signed premise was
  // falsified (verdict valid) — or, for VOID's own fail-closed cost, when
  // it voids over a moved anchor with identical content.
  const premiseFalsified = (r) => r.verdict === 'void' && !r.pointlessVoid;
  const rate = (fires) => {
    const fired = rows.filter(fires);
    const pointless = fired.filter((r) => !premiseFalsified(r)).length;
    return { fired: fired.length, pointless,
             rate: fired.length ? pointless / fired.length : 0 };
  };
  const metrics = {
    tasks: rows.length,
    passed: rows.filter((r) => r.ok).length,
    stale: rate((r) => r.stale),
    suspect: rate((r) => r.suspect),
    void: rate((r) => r.verdict === 'void'),
    misses: rows.filter((r) => r.miss).length,
  };
  return { rows, metrics };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { rows, metrics } = runBenchmark();
  for (const r of rows) {
    console.log(
      `${r.ok ? 'PASS' : 'FAIL'} [${r.category}] ${r.name}\n` +
      `     VOID=${r.verdict} stale=${r.stale ? 'fires' : 'silent'} ` +
      `suspect=${r.suspect ? 'fires' : 'silent'}` +
      (r.unattested.length ? ` unattested=${r.unattested.join(',')}` : '') +
      (r.voidReasons.length
        ? `\n     diff: ${r.voidReasons.map((v) => `${v.statement} [${v.change}]`).join('; ')}`
        : ''));
  }
  const pct = (x) => `${(x * 100).toFixed(0)}%`;
  console.log(`\n${metrics.passed}/${metrics.tasks} tasks match expected verdict`);
  console.log(`pointless re-review rate: stale dismissal ${pct(metrics.stale.rate)} ` +
    `(${metrics.stale.pointless}/${metrics.stale.fired}), ` +
    `suspect links ${pct(metrics.suspect.rate)} ` +
    `(${metrics.suspect.pointless}/${metrics.suspect.fired}), ` +
    `VOID ${pct(metrics.void.rate)} (${metrics.void.pointless}/${metrics.void.fired})`);
  console.log(`honest misses (both-fail): ${metrics.misses}`);
}
