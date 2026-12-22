// PM-review fixes: premise-confirm friction tax, deterministic
// brittleness ($1,000 formats), cold-start demo, accountability avoidance.
// Each test names the attack it closes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApproval, evaluateApproval, extractNumber, parseNumberToken,
         normalizeText, anchorHash, proposePremises, classifyPremise,
         evidencePattern, verifyAuditChain } from '../src/engine/index.js';
import { createService, createMemoryStore } from '../src/index.js';
import { demoSnapshot, demoApprovalInput, SPEC_V1 } from '../src/demo-scenario.js';
import { classifyProposal, defaultSelection, selectionMeter,
         confirmAllSafeSelection, isFirstRun, seededVerdict }
  from '../static/void-panel/src/panel-logic.js';

const LEGACY = 'refund cap[^0-9$]{0,24}\\$?([0-9][0-9,]*)';
const spec = (value) => `Refund policy. The refund cap is ${value} per order.`;

// --- brittleness: number formats -------------------------------------------

test('brittleness: every $1,000 format extracts as 1000, legacy pattern included', () => {
  const variants = ['$1,000', '$1000', '1000', '1,000', '$1,000.00',
    'USD 1,000', '1,000 USD', '$1k', '$1K', '$1.0k', '1 thousand',
    'one thousand dollars', '$ 1,000', '1 000', "1'000", '１,０００',
    '1000 dollars', '1.000,00', '1.000'];
  for (const v of variants) {
    assert.equal(extractNumber(spec(v), LEGACY), 1000, `legacy: ${v}`);
    assert.equal(extractNumber(spec(v), evidencePattern('refund cap')), 1000,
      `new: ${v}`);
  }
  assert.equal(extractNumber(spec('$1,000.50'), LEGACY), 1000.5);
  assert.equal(extractNumber(spec('five hundred dollars'), LEGACY), 500);
  assert.equal(extractNumber(spec('-$500'), LEGACY), -500);
  assert.equal(extractNumber(spec('($500)'), LEGACY), -500);
});

test('brittleness: $1.5k no longer truncates to 1 and hides a crossing', () => {
  // The old capture read "1" out of "$1.5k": a cap raised past its bound
  // stayed green. That was a silent miss, the worst failure mode here.
  const approval = createApproval(demoApprovalInput()); // cap <= 1000
  const s = demoSnapshot();
  s.evidence['spec#refund-policy'].text = SPEC_V1.replace('$500', '$1.5k');
  const r = evaluateApproval(approval, s);
  assert.equal(r.verdict, 'void');
  assert.match(r.voidReasons[0].change, /500 -> 1500/);
});

test('brittleness: reformatting the same value stays silent, hash mode too', () => {
  const approval = createApproval(demoApprovalInput());
  for (const v of ['$500.00', '500 USD', '$0.5k', 'five hundred dollars',
                   '５００', '500.0']) {
    const s = demoSnapshot();
    s.evidence['spec#refund-policy'].text = SPEC_V1.replace('$500', v);
    assert.equal(evaluateApproval(approval, s).verdict, 'valid', v);
  }
  assert.equal(anchorHash('Refund cap is $500.'),
    anchorHash('refund cap is 500.00 dollars.'));
  assert.equal(anchorHash('within 5 business days'),
    anchorHash('within five business days'));
  assert.notEqual(anchorHash('Refund cap is $500.'),
    anchorHash('Refund cap is $501.'));
});

test('brittleness: ambiguous and unrelated numbers are not guessed', () => {
  assert.equal(parseNumberToken('2m'), null);        // meters vs millions
  assert.equal(parseNumberToken('$2m'), 2000000);
  assert.equal(parseNumberToken('1.2.3'), null);
  // Versions, dates, issue keys pass through normalization untouched.
  assert.equal(normalizeText('v1.2.3 on 2026-12-19 for PAY-142'),
    'v1.2.3 on 2026-12-19 for pay-142');
  // A number in the next sentence is not the bound value.
  assert.equal(extractNumber(
    'Refund cap policy reviewed. In 2026 it changes.', LEGACY), null);
  // Deleted value still fails closed.
  assert.equal(extractNumber(
    'Refund policy. Refunds at manager discretion.', LEGACY), null);
  // The first number after the label wins, not a later budget figure.
  assert.equal(extractNumber(
    'Refund cap is $500 per order; budget is $9,999.', LEGACY), 500);
});

// --- friction tax: tiers, one-click safe, coverage meter --------------------

test('friction: proposer tiers — fact-bound safe, churn-bound review', () => {
  const proposals = proposePremises(demoSnapshot());
  const byType = Object.fromEntries(proposals.map((p) => [p.statement, p]));
  assert.equal(proposals.find((p) => p.type === 'evidence-anchor')
    .confirmTier, 'safe');
  assert.equal(proposals.find((p) => p.type === 'state-assertion')
    .confirmTier, 'safe');
  assert.equal(proposals.find((p) => p.type === 'set-equality')
    .confirmTier, 'review');
  assert.ok(proposals.filter((p) => p.type === 'field-threshold')
    .every((p) => p.confirmTier === 'review'));
  assert.ok(Object.values(byType).every((p) => p.tierReason));
  // Unknown shapes are never safe by default.
  assert.equal(classifyPremise({ type: 'mystery', binding: {} }).tier, 'review');
  assert.equal(classifyPremise({ type: 'evidence-anchor',
    binding: { mode: 'hash' } }).tier, 'review');
});

test('friction: panel logic mirrors backend tiers and defaults to safe only', () => {
  const proposals = proposePremises(demoSnapshot());
  for (const p of proposals) {
    assert.equal(classifyProposal({ raw: p }).tier, p.confirmTier, p.statement);
    // Legacy proposals without a stamped tier classify the same way.
    const { confirmTier, tierReason, ...legacy } = p;
    assert.equal(classifyProposal({ raw: legacy }).tier, p.confirmTier,
      `legacy ${p.statement}`);
  }
  const selected = defaultSelection(proposals);
  assert.deepEqual([...selected].sort(),
    proposals.filter((p) => p.confirmTier === 'safe').map((p) => p.id).sort());
  const meter = selectionMeter(proposals, [...selected]);
  assert.equal(meter.selected, 2);
  assert.equal(meter.total, 5);
  assert.deepEqual(meter.unguarded.sort(), proposals
    .filter((p) => p.confirmTier === 'review').map((p) => p.statement).sort());
  assert.deepEqual(confirmAllSafeSelection(proposals).selectedIds.sort(),
    [...selected].sort());
});

// --- accountability: confirmation record -------------------------------------

function stubService() {
  const state = { specText: SPEC_V1, seedCalls: 0 };
  const client = {
    async fetchSnapshot(issueKey) {
      const snapshot = demoSnapshot();
      snapshot.evidence = {
        'confluence:123#refund-policy': { text: state.specText, accessible: true },
        'spec#refund-policy': { text: state.specText, accessible: true },
      };
      return { snapshot, meta: { source: 'stub', issueKey,
        evidencePages: [{ pageId: '123' }], warnings: [] } };
    },
    async seedDemoArtifacts() {
      state.seedCalls++;
      return { ok: true, created: { issueKey: 'PAY-200', pageId: '123',
        scopeIssueKeys: ['PAY-1', 'PAY-2', 'PAY-3'], remoteLink: 'created' } };
    },
  };
  const service = createService({ client, store: createMemoryStore(),
    now: () => '2026-12-20T09:00:00Z' });
  return { service, state };
}
// Identity rides in the resolver context, never the payload (CG-23).
const approver = { accountId: 'user:approver' };

test('accountability: confirm-all-safe signs safe tier, names the rest', async () => {
  const { service } = stubService();
  const { proposals } = await service.bindPremises(
    { issueKey: 'PAY-142', mode: 'propose' });
  const safeIds = proposals.filter((p) => p.confirmTier === 'safe')
    .map((p) => p.id);
  const bound = await service.bindPremises({ issueKey: 'PAY-142',
    mode: 'confirm', confirmMode: 'confirm-all-safe',
    selectedIds: safeIds, proposals }, approver);
  assert.equal(bound.verdict, 'valid', JSON.stringify(bound));
  assert.equal(bound.confirmation.mode, 'confirm-all-safe');
  assert.equal(bound.confirmation.by, 'user:approver');
  assert.equal(bound.coverage.bound, safeIds.length);
  assert.equal(bound.coverage.proposed, proposals.length);
  assert.deepEqual(bound.coverage.unguarded.sort(), proposals
    .filter((p) => p.confirmTier === 'review').map((p) => p.statement).sort());
  const approval = await service._getApproval('PAY-142');
  assert.match(approval.auditChain[0].detail, /via confirm-all-safe/);
  assert.match(approval.auditChain[0].detail, /left unguarded:.*budget/);
  assert.ok(verifyAuditChain(approval));
});

test('accountability: claiming confirm-all-safe while signing review records manual', async () => {
  const { service } = stubService();
  const { proposals } = await service.bindPremises(
    { issueKey: 'PAY-142', mode: 'propose' });
  const bound = await service.bindPremises({ issueKey: 'PAY-142',
    mode: 'confirm', confirmMode: 'confirm-all-safe', // the lie
    selectedIds: proposals.map((p) => p.id), proposals }, approver);
  assert.equal(bound.confirmation.mode, 'manual');
  assert.deepEqual(bound.coverage.unguarded, []);
});

// --- cold start: demo seed first-run verdict ---------------------------------

test('cold start: first run flagged, seed verdict visible without navigating', async () => {
  const { service, state } = stubService();
  const before = await service.getVerdict({ issueKey: 'PAY-999' });
  assert.equal(before.verdict, 'unbound');
  assert.equal(before.firstRun, true);
  assert.equal(before.seededDemo, null);
  assert.ok(isFirstRun(before));

  const seeded = await service.seedDemo({}, { accountId: 'user:approver' });
  assert.equal(seeded.seeded, true, JSON.stringify(seeded));
  assert.equal(seeded.firstRunVerdict.verdict, 'valid');
  assert.equal(seeded.seededDemo.issueKey, 'PAY-200');
  // Seed coverage is honest: field thresholds it does not bind are named.
  assert.ok(seeded.firstRunVerdict.coverage.unguarded
    .some((s) => /budget/.test(s)), JSON.stringify(seeded.firstRunVerdict.coverage));

  // Another unguarded issue now carries the demo's live verdict inline.
  const after = await service.getVerdict({ issueKey: 'PAY-999' });
  assert.equal(after.firstRun, false);
  assert.equal(seededVerdict(after).verdict, 'valid');

  // Editing the demo spec voids the inline verdict — it is evaluated
  // live, not replayed from seed time.
  state.specText = SPEC_V1.replace('$500', '$5,000');
  const voided = await service.getVerdict({ issueKey: 'PAY-999' });
  assert.equal(seededVerdict(voided).verdict, 'void');

  // Re-seeding is idempotent and returns the fresh (void) verdict.
  const again = await service.seedDemo({}, { accountId: 'user:approver' });
  assert.equal(again.alreadySeeded, true);
  assert.equal(again.firstRunVerdict.verdict, 'void');
  assert.equal(state.seedCalls, 1);
});
