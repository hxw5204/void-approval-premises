// Closeout fix batch (36-closeout-fix-report.md). Four findings Phoenix
// verified on head 9a34be3 before this batch was dispatched:
//   ① A1 — isYearToken judged by shape alone: a four-digit threshold
//      restated in value position was skipped as "a year", so a section
//      that stated two different caps extracted the first one silently.
//   ② A4 — compound dollar symbols (C$, A$, …) fell into the bare-$
//      branch and read as USD; ₹ was not in the table at all and the
//      number read as unmarked; the 1e-12 grid silently moved values
//      that sit between grid points (1.5e-12 -> 2e-12) and rendered
//      1e-21 as 0.
//   ③ A3 — getVerdict rendered its payload from the ORIGINAL live
//      snapshot after persistIfFlipped had persisted a flip computed
//      from a retried attempt's fresher snapshot: one payload, two
//      generations.
//   ④ N1 — the seed wrote its premise statement as "(in spec#…)",
//      which the panel's spec-link rule (it needs a pageId) can never
//      link; JUDGES.md told judges to click a link the seeded issue
//      does not have.
// Tests were written first; the ones marked RED in the report failed
// on 9a34be3 for exactly the stated reason.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createService } from '../src/index.js';
import { currencyCode, evidencePattern, extractNumber, extractValue,
         normalizeText } from '../src/engine/normalize.js';
import { evaluatePredicate } from '../src/engine/predicates.js';

// --- rig (same fake shape as dot-r2-fixes) --------------------------------

function makeClient({ fields = {}, labels = [], links = [], linkedIssues = [],
                      evidence = {}, status = 'Approved' } = {}) {
  const state = { fields: { status, ...fields }, labels, links, linkedIssues,
                  evidence };
  const client = {
    state,
    async fetchSnapshot(issueKey) {
      return { snapshot: structuredClone({ fields: state.fields,
                 labels: state.labels, links: state.links,
                 linkedIssues: state.linkedIssues, evidence: state.evidence }),
               meta: { source: 'fake', issueKey,
                       evidencePages: [{ pageId: '4242', title: 'Spec',
                                         version: 1, accessible: true }],
                       warnings: [] } };
    },
    async probeIssue() { return { ok: true }; },
    async probeProject() { return { ok: true }; },
  };
  return client;
}

const specPage = (cap) => ({ 'spec#refund-policy':
  { text: `<h2>Refund Policy</h2><p>The refund cap is $${cap} per order.</p>`,
    accessible: true } });

function makeStore() {
  const map = new Map();
  return { map,
    async get(k) { const v = map.get(k); return v === undefined ? null : structuredClone(v); },
    async set(k, v) { map.set(k, structuredClone(v)); },
    async delete(k) { map.delete(k); } };
}

function makeRig(clientOpts) {
  const client = makeClient(clientOpts);
  const store = makeStore();
  const svc = createService({ client, store,
    now: () => '2026-12-22T12:00:00.000Z', log: () => {} });
  return { client, store, svc };
}

const CTX = { accountId: 'u-approver' };
const signCap = async (svc, value = 1000) => svc.bindPremises(
  { issueKey: 'PAY-1', mode: 'confirm', premises: [
    { id: 'p1', type: 'evidence-anchor',
      statement: `refund cap <= ${value} (in spec#refund-policy)`,
      binding: { anchorId: 'spec#refund-policy', mode: 'extract-threshold',
                 pattern: evidencePattern('refund cap'), op: '<=',
                 value, label: 'refund cap' } }] }, CTX);

// --- ① A1: year vs value is a question of role, not shape ------------------

test('A1-closeout: a true date still dates the sentence, not the cap', () => {
  assert.equal(extractNumber('The refund cap is $500 in 2027.', 'refund cap'),
    500);
  assert.equal(extractNumber('The refund cap in 2027 is $500.', 'refund cap'),
    500);
});

test('A1-closeout: a four-digit threshold in value position is a value', () => {
  assert.equal(extractNumber('The cap is 2000 units.', 'cap'), 2000);
  assert.equal(extractNumber('The limit is 2027 items.', 'limit'), 2027);
});

test('A1-closeout: a restated four-digit threshold disagrees like any value', () => {
  assert.equal(extractNumber(
    'Refund cap $500. The refund cap is 2000 units.', 'refund cap'), null);
  assert.equal(extractNumber(
    'Refund cap $500. The refund cap is 2027.', 'refund cap'), null);
});

test('A1-closeout: the same value in three writings agrees', () => {
  const pat = evidencePattern('refund cap');
  assert.deepEqual(extractValue('The refund cap is $2,027 per order.', pat),
    { value: 2027, currency: 'usd' });
  assert.deepEqual(extractValue('The refund cap is 2027 dollars per order.', pat),
    { value: 2027, currency: 'usd' });
  assert.deepEqual(extractValue(
    'The refund cap is two thousand twenty-seven dollars per order.', pat),
    { value: 2027, currency: 'usd' });
  assert.equal(extractNumber(
    'Refund cap $2,027 per order; the refund cap is 2027 dollars.',
    'refund cap'), 2027);
});

test('A1-closeout: Dot\'s currency-marked year counterexample stays closed', () => {
  assert.equal(
    extractNumber('Refund cap $500. Refud cap $2027.', 'refund cap'), null);
});

// --- ② A4: compound symbols, the rupee, unknown markers, precision ---------

test('A4-closeout: compound dollar symbols name their own currency', () => {
  assert.equal(currencyCode('C$500'), 'cad');
  assert.equal(currencyCode('A$500'), 'aud');
  assert.equal(currencyCode('NZ$500'), 'nzd');
  assert.equal(currencyCode('HK$500'), 'hkd');
  assert.equal(currencyCode('S$500'), 'sgd');
  assert.equal(currencyCode('R$500'), 'brl');
  assert.equal(currencyCode('$500'), 'usd');
  assert.equal(currencyCode('US$500'), 'usd');
});

test('A4-closeout: a C$ cap extracts as CAD and falsifies a USD binding', () => {
  const pat = evidencePattern('refund cap');
  assert.deepEqual(extractValue('The refund cap is C$500 per order.', pat),
    { value: 500, currency: 'cad' });
  const prem = { id: 'p1', type: 'evidence-anchor',
    statement: 'refund cap <= 1000 (in spec#x)', capturedValue: 500,
    binding: { anchorId: 'spec#x', mode: 'extract-threshold', pattern: pat,
               op: '<=', value: 1000, label: 'refund cap', currency: 'usd' } };
  const snap = { fields: {}, labels: [], links: [], linkedIssues: [],
    evidence: { 'spec#x': { text: 'The refund cap is C$500 per order.',
                            accessible: true } } };
  const r = evaluatePredicate(prem, snap);
  assert.equal(r.holds, false, 'C$500 must not pass as USD 500');
  assert.deepEqual(r.currencyChange, { from: 'usd', to: 'cad' });
});

test('A4-closeout: the rupee is a marked foreign currency, never unmarked', () => {
  assert.equal(currencyCode('₹500'), 'inr');
  assert.equal(currencyCode('500 rupees'), 'inr');
  assert.deepEqual(
    extractValue('The fee is ₹500 per item.', evidencePattern('fee')),
    { value: 500, currency: 'inr' });
});

test('A4-closeout: an unknown or ambiguous marker is indeterminate', () => {
  // ₪ (ILS) is not in the recognized table: it must surface as a
  // foreign marker ('xcur'), never as an unmarked number that could
  // pass against a USD or unmarked binding.
  assert.deepEqual(
    extractValue('The refund cap is ₪500 per order.',
      evidencePattern('refund cap')),
    { value: 500, currency: 'xcur' });
  // "pesos" names several currencies; ambiguous is foreign, not USD.
  assert.deepEqual(
    extractValue('The refund cap is 500 pesos per order.',
      evidencePattern('refund cap')),
    { value: 500, currency: 'xcur' });
});

test('A4-closeout: precision — author precision is kept, noise is absorbed', () => {
  // The standing regression: below the old floor, not zero.
  assert.equal(extractNumber('The fee is $0.0000000000004 per item.', 'fee'),
    4e-13);
  // Between grid points the old 1e-12 rounding silently moved the
  // value (1.5e-12 -> 2e-12; 1.0000000000005 -> 1.000000000001).
  assert.equal(extractNumber('The fee is $0.0000000000015 per item.', 'fee'),
    1.5e-12);
  assert.equal(extractNumber('The fee is $1.0000000000005 per item.', 'fee'),
    1.0000000000005);
  // Scale arithmetic noise still canonicalizes ($1.1k is 1100).
  assert.equal(normalizeText('The budget is $1.1k.'), 'the budget is 1100usd.');
  // Beyond the declared bound (20 fractional digits) the value is
  // indeterminate — extraction refuses, it does not render 0.
  assert.equal(
    extractNumber('The fee is $0.000000000000000000001 per item.', 'fee'),
    null);
});

// --- ③ A3: the read path speaks with one generation -------------------------

test('A3-closeout: a read that persists a retried flip renders that attempt', async () => {
  const base = makeStore();
  // Pause the first approval read after the panel's snapshot fetch —
  // that read is persistEvaluation's pre-write compare. While it is
  // paused, a concurrent writer lands a VOID and the spec heals; the
  // read's retry then evaluates the healed snapshot against the
  // winner's record and lands a heal. The payload must be built from
  // THAT attempt (valid, 500, chain 3), not from the stale snapshot
  // the panel fetched first (void, 5000).
  let armed = false; let pauseUsed = false;
  let releasePause; let engaged;
  const pausePromise = new Promise((r) => { releasePause = r; });
  const engagedPromise = new Promise((r) => { engaged = r; });
  const store = {
    async get(k) {
      if (armed && !pauseUsed && k === 'approval:PAY-1') {
        pauseUsed = true; engaged(); await pausePromise;
      }
      return base.get(k);
    },
    async set(k, v) { return base.set(k, v); },
    async delete(k) { return base.delete(k); },
  };
  const client = makeClient({ evidence: specPage(500) });
  const rawFetch = client.fetchSnapshot.bind(client);
  client.fetchSnapshot = async (...a) => {
    const r = await rawFetch(...a); armed = true; return r;
  };
  const svc = createService({ client, store,
    now: () => '2026-12-22T12:00:00.000Z', log: () => {} });
  await signCap(svc);
  client.state.evidence = specPage(5000);

  const pending = svc.getVerdict({ issueKey: 'PAY-1' }, CTX);
  await engagedPromise;
  const client2 = makeClient({ evidence: specPage(5000) });
  const svc2 = createService({ client: client2, store: base,
    now: () => '2026-12-22T12:00:00.000Z', log: () => {} });
  await svc2.reevaluate({ issueKey: 'PAY-1' }, CTX);   // lands 'voided'
  client.state.evidence = specPage(500);               // spec heals
  releasePause();
  const payload = await pending;

  const stored = await svc._getApproval('PAY-1');
  assert.equal(stored.verdict, 'valid');
  assert.equal(stored.auditChain.length, 3, 'capture + voided + healed');
  assert.equal(payload.verdict, 'valid',
    'payload must not mix the retried record with the stale snapshot');
  assert.equal(payload.premises[0].currentValue, 500);
  assert.equal(payload.generation?.chainLength, 3);
  assert.equal(payload.generation?.head, stored.auditChain.at(-1).hash);
});

test('A3-closeout: a quiet read still carries its generation', async () => {
  const { svc } = makeRig({ evidence: specPage(500) });
  await signCap(svc);
  const payload = await svc.getVerdict({ issueKey: 'PAY-1' }, CTX);
  const stored = await svc._getApproval('PAY-1');
  assert.equal(payload.verdict, 'valid');
  assert.equal(payload.generation?.chainLength, stored.auditChain.length);
  assert.equal(payload.generation?.head, stored.auditChain.at(-1).hash);
});

// --- ④ N1: the seeded premise carries the anchor it binds -------------------

test('N1-closeout: the seed writes the confluence anchor form it binds', async () => {
  const client = makeClient({
    linkedIssues: ['PAY-1001', 'PAY-1002'],
    evidence: { 'confluence:4242#refund-policy':
      { text: '<p>The refund cap is $500 per order.</p>', accessible: true } } });
  client.seedDemoArtifacts = async () => ({ ok: true, created: {
    issueKey: 'PAY-1000', pageId: '4242', projectKey: 'PAY',
    pageTitle: 'Payments checkout v2 — spec',
    scopeIssueKeys: ['PAY-1001', 'PAY-1002'] } });
  const store = makeStore();
  const svc = createService({ client, store,
    now: () => '2026-12-22T12:00:00.000Z', log: () => {} });
  const r = await svc.seedDemo({}, CTX);
  assert.equal(r.seeded, true, JSON.stringify(r));
  const approval = await svc._getApproval('PAY-1000');
  const p1 = approval.premises[0];
  assert.equal(p1.binding.anchorId, 'confluence:4242#refund-policy');
  assert.equal(p1.statement,
    'refund cap <= 1000 (in confluence:4242#refund-policy)');
  // The panel's link rule, verbatim from static/void-panel/src/main.js:
  assert.equal(/\(in confluence:(\d+)#/.exec(p1.statement)?.[1], '4242');
});
