import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApproval, applyEvaluation, evaluateApproval, redecide,
         verifyAuditChain, auditCsv, unattestedChanges, sha256Hex,
         normalizeText, anchorHash, proposePremises }
  from '../src/engine/index.js';
import { demoApprovalInput, demoSnapshot, SPEC_V1 }
  from '../fixtures/demo-scenario.js';

const clone = (x) => JSON.parse(JSON.stringify(x));
const meta = { at: '2026-12-20T09:00:00Z',
  changedBy: { accountId: 'user:editor', displayName: 'Editor' },
  sourceRef: 'confluence:spec#refund-policy' };
const fresh = () => createApproval(demoApprovalInput());

test('sha256 matches standard vectors', () => {
  assert.equal(sha256Hex(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('normalization: formatting silent, substance not', () => {
  const a = anchorHash('Refund cap is $500.');
  assert.equal(a, anchorHash('<p><strong>Refund</strong>  cap\nis $500.</p>'));
  assert.equal(a, anchorHash('refund cap is $500.'));
  assert.notEqual(a, anchorHash('Refund cap is $5,000.'));
  assert.notEqual(a, anchorHash('Refund cap is $500 per week.'));
  assert.equal(normalizeText('“quoted” — dash'), '"quoted" - dash');
});

// The five acts from the tech design.
test('act 1: typo in spec stays silent', () => {
  const s = demoSnapshot();
  s.evidence['spec#refund-policy'].text = SPEC_V1.replace('business', 'buisness');
  const { approval, event } = applyEvaluation(fresh(), s, meta);
  assert.equal(approval.verdict, 'valid');
  assert.equal(event, 'still-valid');
});

test('act 2: refund cap crossing voids with exact diff', () => {
  const s = demoSnapshot();
  s.evidence['spec#refund-policy'].text = SPEC_V1.replace('$500', '$5,000');
  const { approval, event } = applyEvaluation(fresh(), s, meta);
  assert.equal(event, 'voided');
  assert.equal(approval.verdict, 'void');
  assert.equal(approval.voidReasons.length, 1);
  assert.match(approval.voidReasons[0].change, /500 -> 5000/);
  assert.equal(approval.voidReasons[0].changedBy.displayName, 'Editor');
});

test('act 3: rollback heals, history retained', () => {
  const bad = demoSnapshot();
  bad.evidence['spec#refund-policy'].text = SPEC_V1.replace('$500', '$5,000');
  const voided = applyEvaluation(fresh(), bad, meta).approval;
  const { approval, event } = applyEvaluation(voided, demoSnapshot(), meta);
  assert.equal(event, 'healed');
  assert.equal(approval.verdict, 'valid');
  assert.deepEqual(approval.auditChain.map((e) => e.event),
    ['capture', 'voided', 'healed']);
  assert.ok(verifyAuditChain(approval));
});

test('act 4: evidence deleted fails closed, never silently valid', () => {
  const s = demoSnapshot();
  delete s.evidence['spec#refund-policy'];
  const { approval } = applyEvaluation(fresh(), s, meta);
  assert.equal(approval.verdict, 'void');
  assert.equal(approval.voidReasons[0].unreachable, true);
  assert.match(approval.voidReasons[0].change, /unreachable/);
});

test('act 5: no confirmed premises means unbound, said out loud', () => {
  const input = demoApprovalInput();
  const approval = createApproval({ ...input, premises: [], proposedCount: 5 });
  assert.equal(approval.verdict, 'unbound');
  assert.deepEqual(approval.coverage,
    { bound: 0, proposed: 5, safe: 0, review: 0, unguarded: [] });
  const s = demoSnapshot();
  s.fields.budget = 999999;
  assert.equal(evaluateApproval(approval, s).verdict, 'unbound');
});

test('each predicate type: holds and falsifies', () => {
  const base = demoSnapshot();
  const mk = (premise) => createApproval({ ...demoApprovalInput(),
    premises: [premise], proposedCount: 1 });

  // field-threshold
  let a = mk({ id: 'p1', type: 'field-threshold', statement: 'budget <= 1000',
    binding: { field: 'budget', op: '<=', value: 1000 } });
  assert.equal(evaluateApproval(a, base).verdict, 'valid');
  assert.equal(evaluateApproval(a, { ...clone(base),
    fields: { ...base.fields, budget: 1001 } }).verdict, 'void');
  const missing = clone(base); delete missing.fields.budget;
  assert.equal(evaluateApproval(a, missing).voidReasons[0].unreachable, true);

  // set-equality: order free, growth and shrinkage both falsify
  a = mk({ id: 'p1', type: 'set-equality', statement: 'scope',
    binding: { source: 'linkedIssues', expected: ['PAY-1', 'PAY-2', 'PAY-3'] } });
  assert.equal(evaluateApproval(a, { ...clone(base),
    linkedIssues: ['PAY-3', 'PAY-2', 'PAY-1'] }).verdict, 'valid');
  assert.equal(evaluateApproval(a, { ...clone(base),
    linkedIssues: ['PAY-1', 'PAY-2', 'PAY-3', 'PAY-4'] }).verdict, 'void');

  // state-assertion
  a = mk({ id: 'p1', type: 'state-assertion', statement: 'no external dep',
    binding: { kind: 'link-type-absent', value: 'depends-on-external' } });
  assert.equal(evaluateApproval(a, base).verdict, 'valid');
  assert.equal(evaluateApproval(a, { ...clone(base),
    links: [{ type: 'depends-on-external', target: 'EXT-1' }] }).verdict, 'void');

  // evidence-anchor hash mode: formatting silent, wording voids
  a = mk({ id: 'p1', type: 'evidence-anchor', statement: 'spec unchanged',
    binding: { anchorId: 'spec#refund-policy', mode: 'hash' } });
  const fmt = clone(base);
  fmt.evidence['spec#refund-policy'].text =
    SPEC_V1.split('\n').map((l) => `<p>${l}</p>`).join('');
  assert.equal(evaluateApproval(a, fmt).verdict, 'valid');
  const worded = clone(base);
  worded.evidence['spec#refund-policy'].text =
    SPEC_V1.replace('original payment method', 'store credit');
  assert.equal(evaluateApproval(a, worded).verdict, 'void');
});

test('extract-threshold: bound value deleted from text fails closed', () => {
  const s = demoSnapshot();
  s.evidence['spec#refund-policy'].text =
    'Refund policy. Refunds at manager discretion.';
  const { approval } = applyEvaluation(fresh(), s, meta);
  assert.equal(approval.verdict, 'void');
  assert.equal(approval.voidReasons[0].unreachable, true);
});

test('redecide captures fresh premises, keeps the void in history', () => {
  const bad = demoSnapshot();
  bad.evidence['spec#refund-policy'].text = SPEC_V1.replace('$500', '$5,000');
  const voided = applyEvaluation(fresh(), bad, meta).approval;
  const input = demoApprovalInput();
  const premises = input.premises.map((p) => p.id === 'p1'
    ? { ...p, statement: 'refund cap <= 6000 (in spec#refund-policy)',
        binding: { ...p.binding, value: 6000 } } : p);
  const next = redecide(voided, { premises, proposedCount: 5,
    snapshot: bad, at: '2026-12-20T10:00:00Z' });
  assert.equal(next.verdict, 'valid');
  assert.deepEqual(next.auditChain.map((e) => e.event),
    ['capture', 'voided', 'redecide']);
  assert.ok(verifyAuditChain(next));
  assert.match(auditCsv(next), /redecide/);
});

test('audit chain detects tampering', () => {
  const a = fresh();
  a.auditChain[0].detail = 'rewritten history';
  assert.equal(verifyAuditChain(a), false);
});

test('unattested changes are named, watched ones are not', () => {
  const before = demoSnapshot();
  before.evidence['spec#retention'] = { text: 'Logs 30 days.', accessible: true };
  const approval = createApproval({ ...demoApprovalInput(), snapshot: before });
  const after = clone(before);
  after.evidence['spec#retention'].text = 'Logs forever.';
  after.fields.budget = 900; // no budget premise in demo set
  assert.deepEqual(unattestedChanges(approval, before, after).sort(),
    ['evidence.spec#retention', 'fields.budget']);
});

test('proposer: at most 5, finds the refund cap inside the spec', () => {
  const proposals = proposePremises(demoSnapshot());
  assert.ok(proposals.length <= 5 && proposals.length >= 3);
  const anchor = proposals.find((p) => p.type === 'evidence-anchor');
  assert.equal(anchor.binding.mode, 'extract-threshold');
  assert.equal(anchor.binding.value, 500);
  assert.ok(proposals.some((p) => p.type === 'set-equality'));
  assert.ok(proposals.some((p) => p.type === 'field-threshold'));
});
