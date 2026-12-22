// Plays the demo scenario through the engine, scene by scene, so the
// order of verdicts and events is proven locally before any live run.

import { createApproval, applyEvaluation } from '../src/engine/index.js';
import { demoApprovalInput, demoSteps } from '../fixtures/demo-scenario.js';

const input = demoApprovalInput();
let approval = createApproval(input);
let snapshot = input.snapshot;

console.log(`Scene 1: ${input.issueKey} approved, verdict=${approval.verdict}`);
for (const p of approval.premises) console.log(`  premise: ${p.statement}`);

for (const step of demoSteps) {
  snapshot = step.mutate(JSON.parse(JSON.stringify(snapshot)));
  const result = applyEvaluation(approval, snapshot, {
    at: '2026-12-20T09:00:00Z',
    changedBy: { accountId: 'user:editor', displayName: 'Editor' },
    sourceRef: 'confluence:spec#refund-policy',
  });
  approval = result.approval;
  console.log(`Scene ${step.scene}: ${step.name} -> ${approval.verdict} (${result.event})`);
  console.log(`  cue: "${step.cue}"`);
  for (const r of approval.voidReasons) {
    console.log(`  diff: ${r.statement} [${r.change}] by ${r.changedBy.displayName}`);
  }
}
