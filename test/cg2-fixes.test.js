// Fresh-audit fixes CG-23..CG-25: identity, key scoping, client trust.
// Each test names the attack it closes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proposePremises, classifyPremise } from '../src/engine/index.js';
import { statementFor } from '../src/engine/propose.js';
import { createService, createMemoryStore } from '../src/index.js';
import { demoSnapshot, SPEC_V1 } from '../src/demo-scenario.js';

// Stub client: one demo snapshot for every key, access probes programmable.
function stubService({ issueAccess = true, projectAccess = true,
                       userClient } = {}) {
  const state = { fetched: [], probedIssues: [], probedProjects: [] };
  const client = {
    async fetchSnapshot(issueKey) {
      state.fetched.push(issueKey);
      const snapshot = demoSnapshot();
      snapshot.evidence = {
        'spec#refund-policy': { text: SPEC_V1, accessible: true },
      };
      return { snapshot, meta: { source: 'stub', issueKey,
        evidencePages: [{ pageId: '123' }], warnings: [] } };
    },
    async probeIssue(issueKey) {
      state.probedIssues.push(issueKey);
      return issueAccess ? { ok: true, status: 200 } : { ok: false, status: 404 };
    },
    async probeProject(projectKey) {
      state.probedProjects.push(projectKey);
      return projectAccess ? { ok: true, status: 200 } : { ok: false, status: 404 };
    },
  };
  const service = createService({ client, store: createMemoryStore(),
    now: () => '2026-12-20T09:00:00Z', ...(userClient ? { userClient } : {}) });
  return { service, state };
}

async function bindAll(service, context = { accountId: 'user:approver' }) {
  const { proposals } = await service.bindPremises(
    { issueKey: 'PAY-142', mode: 'propose' });
  const bound = await service.bindPremises({ issueKey: 'PAY-142',
    mode: 'confirm', proposals, selectedIds: proposals.map((p) => p.id) },
  context);
  return { proposals, bound };
}

// --- CG-23: identity only from resolver context -----------------------------

test('CG-23: a forged payload approver is ignored; context identity is recorded', async () => {
  const { service } = stubService();
  const { proposals } = await service.bindPremises(
    { issueKey: 'PAY-142', mode: 'propose' });
  const bound = await service.bindPremises({ issueKey: 'PAY-142',
    mode: 'confirm', proposals, selectedIds: proposals.map((p) => p.id),
    approver: { accountId: 'user:mallory', displayName: 'Original Approver' } },
  { accountId: 'user:approver' });
  assert.equal(bound.verdict, 'valid', JSON.stringify(bound));
  const stored = await service._getApproval('PAY-142');
  assert.equal(stored.approver.accountId, 'user:approver');
  assert.equal(stored.approver.displayName, 'user:approver'); // no client name
  assert.equal(stored.confirmation.by, 'user:approver');
});

test('CG-23: bind with only a payload approver and no context identity is refused', async () => {
  const { service } = stubService();
  const { proposals } = await service.bindPremises(
    { issueKey: 'PAY-142', mode: 'propose' });
  const r = await service.bindPremises({ issueKey: 'PAY-142', mode: 'confirm',
    proposals, selectedIds: ['p1'],
    approver: { accountId: 'user:approver' } }, {});
  assert.match(r.error, /approver accountId required \(resolver context\)/);
  assert.equal(await service._getApproval('PAY-142'), null);
});

test('CG-23: redecide cannot be done by forging the original approver in the payload', async () => {
  const { service } = stubService();
  const { proposals } = await bindAll(service);
  const r = await service.redecide({ issueKey: 'PAY-142', proposals,
    selectedIds: ['p1'], approver: { accountId: 'user:approver' } },
  { accountId: 'user:mallory' });
  assert.match(r.error, /only the original approver/);
  const stored = await service._getApproval('PAY-142');
  assert.deepEqual(stored.auditChain.map((e) => e.event), ['capture']);
});

test('CG-23: redecide with no context identity is refused', async () => {
  const { service } = stubService();
  const { proposals } = await bindAll(service);
  const r = await service.redecide({ issueKey: 'PAY-142', proposals,
    selectedIds: ['p1'], approver: { accountId: 'user:approver' } }, {});
  assert.match(r.error, /re-decider identity required \(resolver context\)/);
});

test('CG-23: the original approver (from context) can still re-decide', async () => {
  const { service } = stubService();
  const { proposals } = await bindAll(service);
  const r = await service.redecide({ issueKey: 'PAY-142', proposals,
    selectedIds: ['p1'] }, { accountId: 'user:approver' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.deepEqual(r.auditChain.map((e) => e.event), ['capture', 'redecide']);
});

// --- CG-24: keys pinned at the resolver; actions probe caller access ---------

test('CG-24: panel op ignores a payload issueKey and uses the context issue', async () => {
  const { service, state } = stubService();
  await bindAll(service);
  state.fetched.length = 0;
  const v = await service.handler({
    context: { accountId: 'user:viewer', extension: { issue: { key: 'PAY-142' } } },
    payload: { op: 'getVerdict', issueKey: 'PAY-1' } });
  assert.equal(v.issueKey, 'PAY-142');
  assert.equal(v.verdict, 'valid');
  assert.ok(!state.fetched.includes('PAY-1'), state.fetched.join(','));
});

test('CG-24: panel op with no context issue errors even if payload names one', async () => {
  const { service, state } = stubService();
  for (const op of ['getVerdict', 'bindPremises', 'redecide', 'reevaluate']) {
    const r = await service.handler({ context: { accountId: 'user:viewer' },
      payload: { op, issueKey: 'PAY-142' } });
    assert.equal(r.error, 'issueKey required', `${op}: ${JSON.stringify(r)}`);
  }
  assert.deepEqual(state.fetched, []);
});

test('CG-24: checkApprovalValidity on an issue the caller cannot browse errors, no verdict', async () => {
  const denied = { probeIssue: async () => ({ ok: false, status: 404 }),
                   probeProject: async () => ({ ok: true, status: 200 }) };
  const { service, state } = stubService({ userClient: denied });
  await bindAll(service);
  state.fetched.length = 0;
  const r = await service.checkApprovalValidity({ issueKey: 'PAY-142' },
    { accountId: 'user:outsider' });
  assert.match(r.error, /cannot check PAY-142: the calling user cannot browse it/);
  assert.equal(r.verdict, undefined);
  assert.equal(r.premises, undefined);
  assert.deepEqual(state.fetched, []);          // no app-identity read at all
  // Round 2 exposure cleanup: the action op is no longer reachable
  // through the panel resolver at all — unknown op, service only.
  const h = await service.handler({ context: { accountId: 'user:outsider' },
    payload: { op: 'checkApprovalValidity', issueKey: 'PAY-142' } });
  assert.match(h.error, /unknown op: checkApprovalValidity/);
});

test('CG-24: checkApprovalValidity with access returns the verdict', async () => {
  const { service, state } = stubService();
  await bindAll(service);
  const r = await service.checkApprovalValidity({ inputs: { issueKey: 'PAY-142' } });
  assert.equal(r.verdict, 'valid');
  assert.deepEqual(state.probedIssues, ['PAY-142']);
});

test('CG-24: listVoidedApprovals on a project the caller cannot browse errors with voided []', async () => {
  const { service, state } = stubService({ projectAccess: false });
  await bindAll(service);
  const r = await service.listVoidedApprovals({ projectKey: 'PAY' },
    { accountId: 'user:outsider' });
  assert.deepEqual(r.voided, []);
  assert.match(r.error, /cannot list PAY: the calling user cannot browse that project/);
  assert.equal(r.checked, undefined);
  assert.deepEqual(state.probedProjects, ['PAY']);
});

// --- CG-25: server derives tiers and statements -----------------------------

test('CG-25: a confirmTier forged to safe on a field-threshold premise is not trusted', async () => {
  const { service } = stubService();
  const { proposals } = await service.bindPremises(
    { issueKey: 'PAY-142', mode: 'propose' });
  const threshold = proposals.find((p) => p.type === 'field-threshold');
  assert.ok(threshold, 'demo snapshot proposes a field-threshold premise');
  const forged = proposals.map((p) => ({ ...p, confirmTier: 'safe',
    tierReason: 'trust me' }));
  // Sign every server-safe premise plus the forged threshold.
  const selectedIds = proposals
    .filter((p) => classifyPremise(p).tier === 'safe').map((p) => p.id)
    .concat(threshold.id);
  const bound = await service.bindPremises({ issueKey: 'PAY-142',
    mode: 'confirm', confirmMode: 'confirm-all-safe',
    proposals: forged, selectedIds }, { accountId: 'user:approver' });
  assert.equal(bound.verdict, 'valid', JSON.stringify(bound));
  assert.equal(bound.coverage.safe, selectedIds.length - 1);
  assert.ok(bound.coverage.review >= 1);
  assert.notEqual(bound.confirmation.mode, 'confirm-all-safe');
  const stored = await service._getApproval('PAY-142');
  const signed = stored.premises.find((p) => p.id === threshold.id);
  assert.equal(signed.confirmTier, 'review');   // re-stamped by the server
  assert.notEqual(signed.tierReason, 'trust me');
});

test('CG-25: a statement edited away from its binding is refused', async () => {
  const { service } = stubService();
  const { proposals } = await service.bindPremises(
    { issueKey: 'PAY-142', mode: 'propose' });
  const anchor = proposals.find((p) => p.type === 'evidence-anchor'
    && p.binding.mode === 'extract-threshold');
  assert.equal(anchor.binding.value, 500);
  const edited = proposals.map((p) => (p.id === anchor.id
    ? { ...p, statement: 'refund cap <= 999999' } : p));
  const r = await service.bindPremises({ issueKey: 'PAY-142', mode: 'confirm',
    proposals: edited, selectedIds: [anchor.id] },
  { accountId: 'user:approver' });
  assert.match(r.error, /statement does not match its binding/);
  assert.equal(await service._getApproval('PAY-142'), null);
});

test('CG-25: every generated proposal renders to its own statement', () => {
  const snaps = [demoSnapshot()];
  const withEvidence = demoSnapshot();
  withEvidence.evidence = {
    'spec#refund-policy': { text: SPEC_V1, accessible: true },
    'confluence:7#notes': { text: 'No numbers here, only prose.', accessible: true },
    'confluence:8#budget': { text: 'Total budget is $12,500.', accessible: true },
  };
  snaps.push(withEvidence);
  snaps.push({ fields: { seats: 40, quota: 3 }, linkedIssues: ['A-1'],
    labels: [], links: [], evidence: {} });
  let n = 0;
  for (const s of snaps) {
    for (const p of proposePremises(s, { max: 20 })) {
      assert.equal(statementFor(p), p.statement, JSON.stringify(p));
      n++;
    }
  }
  assert.ok(n >= 8, `checked ${n} proposals`);
});

test('CG-25: statementFor covers every state-assertion kind', () => {
  const sa = (binding) => statementFor({ type: 'state-assertion', binding });
  assert.equal(sa({ kind: 'link-type-absent', value: 'depends-on-external' }),
    'no new external dependency');
  assert.equal(sa({ kind: 'link-type-absent', value: 'blocks' }), 'no blocks links');
  assert.equal(sa({ kind: 'label-absent', value: 'breaking' }), 'no breaking label');
  assert.equal(sa({ kind: 'label-present', value: 'qa-signed' }), 'qa-signed label present');
  assert.equal(sa({ kind: 'field-equals', field: 'status', value: 'Approved' }),
    'status = Approved');
  assert.equal(statementFor({ type: 'evidence-anchor',
    binding: { anchorId: 'confluence:1#x', mode: 'hash' } }),
  'confluence:1#x unchanged in substance');
});

// ---- CG-28: extract-threshold fails closed on negation / competing values.
import { extractNumber, evidencePattern, createApproval, evaluateApproval }
  from '../src/engine/index.js';
import { demoApprovalInput } from '../src/demo-scenario.js';
import { mapIssueLinks } from '../src/atlassian.js';

const LEGACY_CAP = 'refund cap[^0-9$]{0,24}\\$?([0-9][0-9,]*)';
const NEGATED_OR_COMPETING = [
  'There is no refund cap (was $500).',
  'The refund cap is unlimited (previously $500).',
  'Refund cap: $500, or $50,000 for enterprise',
];

for (const sentence of NEGATED_OR_COMPETING) {
  test(`CG-28: "${sentence}" extracts null (both pattern forms)`, () => {
    assert.equal(extractNumber(sentence, evidencePattern('refund cap')), null);
    assert.equal(extractNumber(sentence, LEGACY_CAP), null);
  });
}

test('CG-28: plain "refund cap is $500 per order" still extracts 500', () => {
  const s = 'The refund cap is $500 per order.';
  assert.equal(extractNumber(s, evidencePattern('refund cap')), 500);
  assert.equal(extractNumber(s, LEGACY_CAP), 500);
});

function evalWithSpec(text) {
  const approval = createApproval(demoApprovalInput());
  const snap = demoSnapshot();
  snap.evidence = { 'spec#refund-policy': { text, accessible: true } };
  const r = evaluateApproval(approval, snap);
  return { r, reason: r.voidReasons.find((v) => v.premiseId === 'p1') };
}

test('CG-28: cap made unlimited -> void as unreachable, not valid', () => {
  const { r, reason } = evalWithSpec('The refund cap is unlimited (previously $500).');
  assert.equal(r.verdict, 'void');
  assert.ok(reason, 'refund-cap premise is a void reason');
  assert.equal(reason.unreachable, true);
});

test('CG-28: $5,000 still voids by falsification (500 -> 5000), not unreachable', () => {
  const { r, reason } = evalWithSpec('The refund cap is $5,000 per order.');
  assert.equal(r.verdict, 'void');
  assert.equal(reason.unreachable, false);
  assert.equal(reason.change, '500 -> 5000');
});

// ---- CG-26: only outward-from-this, cross-project dependencies count.
const BLOCKS = { name: 'Blocks', outward: 'blocks', inward: 'is blocked by' };
const DEPENDS = { name: 'Depends', outward: 'depends on', inward: 'is depended on by' };
const extDeps = (link) => mapIssueLinks({ key: 'PAY-142',
  fields: { issuelinks: [link] } }).links
  .filter((l) => l.type === 'depends-on-external').map((l) => l.target);

test('CG-26: Blocks inward cross-project (EXT-9 blocks us) is a dependency', () => {
  assert.deepEqual(extDeps({ type: BLOCKS, inwardIssue: { key: 'EXT-9' } }), ['EXT-9']);
});
test('CG-26: Blocks outward cross-project (we block EXT-9) is not', () => {
  assert.deepEqual(extDeps({ type: BLOCKS, outwardIssue: { key: 'EXT-9' } }), []);
});
test('CG-26: Blocks inward same-project is not external', () => {
  assert.deepEqual(extDeps({ type: BLOCKS, inwardIssue: { key: 'PAY-7' } }), []);
});
test('CG-26: Depends outward cross-project (we depend on EXT-9) is a dependency', () => {
  assert.deepEqual(extDeps({ type: DEPENDS, outwardIssue: { key: 'EXT-9' } }), ['EXT-9']);
});
test('CG-26: Depends inward cross-project (EXT-9 depends on us) is not', () => {
  assert.deepEqual(extDeps({ type: DEPENDS, inwardIssue: { key: 'EXT-9' } }), []);
});
test('CG-26: raw links and linkedIssues still recorded in both directions', () => {
  const r = mapIssueLinks({ key: 'PAY-142', fields: { issuelinks: [
    { type: BLOCKS, outwardIssue: { key: 'EXT-9' } },
    { type: DEPENDS, inwardIssue: { key: 'EXT-10' } }] } });
  assert.deepEqual(r.linkedIssues, ['EXT-9', 'EXT-10']);
  assert.deepEqual(r.links, [
    { type: 'blocks', target: 'EXT-9', rawType: 'Blocks' },
    { type: 'depends', target: 'EXT-10', rawType: 'Depends' }]);
});
