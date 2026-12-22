// Dot Round-2 review fixes (32-dot-round2-review.md). Each block names
// the finding it closes. The A3 barrier tests are the centerpiece: they
// block a writer between its compare-read and its PUT, which is the
// interleave Round 2's serial T6 could not express. They were written
// first and run RED against cf2d2a3 (see the register); every other
// block here pins a Dot counterexample that cf2d2a3 got wrong.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createService } from '../src/index.js';
import { createAtlassianClient, anchorIdFor } from '../src/atlassian.js';
import { evidencePattern, extractNumber, extractValue, parseNumberToken }
  from '../src/engine/normalize.js';
import { evaluateApproval } from '../src/engine/engine.js';
import { evaluatePredicate } from '../src/engine/predicates.js';
import { proposePremises } from '../src/engine/propose.js';

// --- rig (same fake shape as round2-fixes) --------------------------------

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
    now: () => '2026-12-21T12:00:00.000Z', log: () => {} });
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

// A store wrapper that can pause ONE write (or read) of the approval
// record until the test releases it — the barrier Dot's interleave
// needs. Everything else passes through and is counted.
function barrierStore(base) {
  const ctl = { setCalls: [], getCalls: 0,
                pauseSet: null, pauseGetAt: null,
                _release: null, _engaged: null };
  const store = {
    async get(k) {
      if (k.startsWith('approval:')) {
        ctl.getCalls += 1;
        if (ctl.pauseGetAt === ctl.getCalls) {
          ctl.pauseGetAt = null;
          ctl._engaged?.();
          await new Promise((r) => { ctl._release = r; });
        }
      }
      return base.get(k);
    },
    async set(k, v) {
      if (k.startsWith('approval:')) {
        ctl.setCalls.push(k);
        if (ctl.pauseSet) {
          ctl.pauseSet = false;
          ctl._engaged?.();
          await new Promise((r) => { ctl._release = r; });
        }
      }
      return base.set(k, v);
    },
    async delete(k) { return base.delete(k); },
  };
  ctl.armSetPause = () => { ctl.pauseSet = true;
    ctl.engaged = new Promise((r) => { ctl._engaged = r; }); };
  ctl.armGetPause = (at) => { ctl.pauseGetAt = at;
    ctl.engaged = new Promise((r) => { ctl._engaged = r; }); };
  ctl.release = () => { ctl._release?.(); ctl._release = null; };
  return { store, ctl };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

// --- ① A3: the changed-snapshot interleave (Dot §2) ------------------------
// A reads $900 (still valid, snapshot changed) and blocks just before
// its PUT. B reads $5,000 and records VOID. A is released. On cf2d2a3
// A's whole-object PUT landed last: stored=valid, chain=[capture], no
// warning anywhere — the VOID was silently lost. The fix: a
// no-transition evaluation never writes the authoritative record, so
// A has no PUT to land.

test('A3 barrier: changed-snapshot still-valid write cannot erase a recorded VOID', async () => {
  const client = makeClient({ evidence: specPage(500) });
  const base = makeStore();
  const { store, ctl } = barrierStore(base);
  const svc = createService({ client, store,
    now: () => '2026-12-21T12:00:00.000Z', log: () => {} });
  await signCap(svc);
  // A: spec now $900 — still valid, but the snapshot changed.
  client.state.evidence = specPage(900);
  ctl.armSetPause();
  const aPromise = svc.reevaluate({ issueKey: 'PAY-1' });
  // Give A a chance to reach its PUT; on the fixed code it never tries.
  await Promise.race([ctl.engaged, tick()]);
  // B: spec now $5,000 — records the VOID while A is (or would be)
  // held. B runs as a promise: on the fixed code A never takes the
  // armed set-pause, so the pause may be holding B's write instead —
  // release it either way before awaiting.
  client.state.evidence = specPage(5000);
  const bPromise = svc.reevaluate({ issueKey: 'PAY-1' });
  await tick();
  ctl.release();
  const b = await bPromise;
  const a = await aPromise;
  assert.equal(b.verdict, 'void');
  const stored = await svc._getApproval('PAY-1');
  assert.equal(stored.verdict, 'void',
    'the recorded VOID must survive a concurrent still-valid evaluation');
  assert.deepEqual(stored.auditChain.map((e) => e.event),
    ['capture', 'voided']);
  // Exactly one authoritative write after capture: B's. A wrote none.
  assert.equal(ctl.setCalls.length, 2,
    `expected capture + B's void write only, got ${ctl.setCalls.length} approval writes`);
  assert.equal(a.persistWarning, undefined);
});

test('A3 barrier control: unchanged snapshot also leaves the VOID standing', async () => {
  const { client, svc } = makeRig({ evidence: specPage(500) });
  await signCap(svc);
  client.state.evidence = specPage(5000);
  const b = await svc.reevaluate({ issueKey: 'PAY-1' });
  assert.equal(b.verdict, 'void');
  client.state.evidence = specPage(500);
  // A second look at the healed page records the heal — a transition,
  // which may write. Then void again and confirm a still-valid look at
  // the ORIGINAL snapshot leaves the record untouched.
  const heal = await svc.reevaluate({ issueKey: 'PAY-1' });
  assert.equal(heal.verdict, 'valid');
  client.state.evidence = specPage(5000);
  await svc.reevaluate({ issueKey: 'PAY-1' });
  const stored = await svc._getApproval('PAY-1');
  assert.deepEqual(stored.auditChain.map((e) => e.event),
    ['capture', 'voided', 'healed', 'voided']);
});

// Dot's second interleave: A reads $900 (still valid), pauses at its
// compare-read; B records VOID from $5,000. Released, A's retry
// evaluates its STALE $900 snapshot against B's record, sees "valid",
// and — on cf2d2a3 — lands a heal write: stored verdict valid again
// while the page still says $5,000, returned=valid, no warning. The
// fix: a retry may not land a verdict flip computed from a snapshot
// older than the record it would overwrite; it reports the conflict
// and the stored VOID stands until a fresh read says otherwise.
test('A3 barrier: a stale retry cannot heal a VOID it never saw', async () => {
  const client = makeClient({ evidence: specPage(500) });
  const base = makeStore();
  const { store, ctl } = barrierStore(base);
  const svc = createService({ client, store,
    now: () => '2026-12-21T12:00:00.000Z', log: () => {} });
  await signCap(svc);
  client.state.evidence = specPage(900); // A's live read: still valid
  ctl.armGetPause(ctl.getCalls + 2);     // pause the compare-read
  const aPromise = svc.reevaluate({ issueKey: 'PAY-1' });
  await Promise.race([ctl.engaged, tick()]);
  client.state.evidence = specPage(5000);
  // B as a promise, released before awaiting: on the fixed code A
  // never reaches a compare-read (it has nothing to write), so the
  // armed pause may be holding B's compare instead.
  const bPromise = svc.reevaluate({ issueKey: 'PAY-1' });
  await tick();
  ctl.release();
  const b = await bPromise;
  const a = await aPromise;
  assert.equal(b.verdict, 'void');
  const stored = await svc._getApproval('PAY-1');
  assert.equal(stored.verdict, 'void',
    'a stale still-valid retry must not heal the recorded VOID');
  assert.deepEqual(stored.auditChain.map((e) => e.event),
    ['capture', 'voided']);
  // A landed nothing: its outcome is the no-transition 'still-valid',
  // and the only authoritative writes are capture + B's void.
  assert.equal(a.event, 'still-valid');
  assert.equal(ctl.setCalls.length, 2,
    `expected capture + B's void write only, got ${ctl.setCalls.length} approval writes`);
});

// Guard: A loses its compare race to a REDECIDE that re-signs a wider
// bound. A's answer must be built from the record that actually won
// (bound 6000), not from the stale record A started with (bound 1000).
test('A3: a writer that loses a race returns the winning record, not its stale base', async () => {
  const client = makeClient({ evidence: specPage(500) });
  const base = makeStore();
  const { store, ctl } = barrierStore(base);
  const svc = createService({ client, store,
    now: () => '2026-12-21T12:00:00.000Z', log: () => {} });
  await signCap(svc);
  client.state.evidence = specPage(5000); // A's live read: VOID at bound 1000
  // A's persist does its compare-read one get after reevaluate's own
  // read. Pause there (counted from here; the bind already used gets).
  ctl.armGetPause(ctl.getCalls + 2);
  const aPromise = svc.reevaluate({ issueKey: 'PAY-1' });
  await Promise.race([ctl.engaged, tick()]);
  // B re-decides in the gap: same page, bound widened past the current
  // value (signable at 5000), so the stored record becomes a different
  // one whose verdict is valid.
  const rb = await svc.redecide({ issueKey: 'PAY-1', premises: [
    { id: 'p1', type: 'evidence-anchor',
      statement: 'refund cap <= 6000 (in spec#refund-policy)',
      binding: { anchorId: 'spec#refund-policy', mode: 'extract-threshold',
                 pattern: evidencePattern('refund cap'), op: '<=',
                 value: 6000, label: 'refund cap' } }] }, CTX);
  assert.equal(rb.error, undefined);
  assert.equal(rb.verdict, 'valid');
  ctl.release();
  const a = await aPromise;
  const stored = await svc._getApproval('PAY-1');
  assert.equal(a.verdict, stored.verdict,
    'the returned verdict must describe the stored record');
  const returnedBound = a.premises?.[0]?.statement ?? '';
  assert.equal(returnedBound, stored.premises[0].statement,
    'the returned premises must be the winning record\'s, not the stale base\'s');
});

// --- ② A7: the pattern is rebuilt from the label at signing ----------------
// Dot's repro: statement says "refund cap <= 1000", the pattern reads
// "budget" ($500), the real cap is $5,000 — cf2d2a3 signed it valid.
// With the pattern rebuilt from the label, the premise is false at
// signing and the bind is refused.

test('A7: a forged pattern cannot sign — the server rebuilds it from the label', async () => {
  const { svc } = makeRig({ evidence: {
    'spec#refund-policy': { text: '<p>The refund cap is $5000 per order. '
      + 'The budget is $500.</p>', accessible: true } } });
  const r = await svc.bindPremises({ issueKey: 'PAY-1', mode: 'confirm',
    premises: [
      { id: 'p1', type: 'evidence-anchor',
        statement: 'refund cap <= 1000 (in spec#refund-policy)',
        binding: { anchorId: 'spec#refund-policy', mode: 'extract-threshold',
                   pattern: evidencePattern('budget'), op: '<=',
                   value: 1000, label: 'refund cap' } }] }, CTX);
  assert.match(r.error ?? '', /premise capture failed|does not hold/);
  assert.equal(await svc._getApproval('PAY-1'), null);
});

test('A7: a binding whose pageId contradicts its anchorId is refused', async () => {
  const { svc } = makeRig({ evidence: specPage(500) });
  const r = await svc.bindPremises({ issueKey: 'PAY-1', mode: 'confirm',
    premises: [
      { id: 'p1', type: 'evidence-anchor',
        statement: 'refund cap <= 1000 (in confluence:1#refund-policy)',
        binding: { anchorId: 'confluence:1#refund-policy', pageId: '2',
                   mode: 'extract-threshold',
                   pattern: evidencePattern('refund cap'), op: '<=',
                   value: 1000, label: 'refund cap' } }] }, CTX);
  assert.match(r.error ?? '', /pageId .* disagrees with anchorId/);
});

// --- ② A6: the adapter never reads one page as another ----------------------

function fakeTransport({ issueFields, pages }) {
  const res = (body) => ({ ok: true, status: 200,
    async json() { return body; } });
  return {
    async requestJira(routeObj) {
      const url = routeObj.value_;
      if (url.includes('/remotelink')) return res([]);
      if (url.endsWith('/field')) return res([]);
      return res({ key: 'PAY-1', fields: issueFields });
    },
    async requestConfluence(routeObj) {
      const id = /pages\/(\d+)/.exec(routeObj.value_)[1];
      const html = pages[id];
      return res({ title: `Page ${id}`, version: { number: 1 },
                   body: { storage: { value: html } } });
    },
  };
}

const FULL_FIELDS = { summary: 'x', status: { name: 'Approved' },
  labels: [], issuelinks: [], description: null };

test('A6: anchor page 1 / binding page 2 — the anchor evidence is refused, not filled from page 2', async () => {
  const client = createAtlassianClient(fakeTransport({
    issueFields: FULL_FIELDS,
    pages: { 1: '<h2>Refund policy</h2><p>The refund cap is $5000 per order.</p>',
             2: '<h2>Refund policy</h2><p>The refund cap is $500 per order.</p>' },
  }));
  const approval = { premises: [
    { id: 'p1', type: 'evidence-anchor',
      statement: 'refund cap <= 1000 (in confluence:1#refund-policy)',
      binding: { anchorId: 'confluence:1#refund-policy', pageId: '2',
                 mode: 'extract-threshold',
                 pattern: evidencePattern('refund cap'), op: '<=',
                 value: 1000, label: 'refund cap' } }],
    evidencePages: ['1', '2'] };
  const { snapshot } = await client.fetchSnapshot('PAY-1', { approval });
  const ev = snapshot.evidence['confluence:1#refund-policy'];
  assert.equal(ev.accessible, false,
    'page 2 content must never be recorded under page 1\'s anchor');
});

// --- ⑤ A5: unknown is not empty, through the adapter ------------------------

test('A5: an issue payload without issuelinks/labels yields unknown, and absence premises cannot hold on it', async () => {
  const client = createAtlassianClient(fakeTransport({
    issueFields: { summary: 'x', status: { name: 'Approved' },
                   description: null },
    pages: {},
  }));
  const { snapshot } = await client.fetchSnapshot('PAY-1', {});
  assert.equal(snapshot.linkedIssues, undefined);
  assert.equal(snapshot.labels, undefined);
  assert.equal(snapshot.links, undefined);
  const r = evaluatePredicate(
    { id: 'px', type: 'state-assertion',
      statement: 'no new external dependency',
      binding: { kind: 'link-type-absent', value: 'depends-on-external' } },
    snapshot);
  assert.equal(r.holds, false);
  assert.equal(r.unreachable, true);
});

test('A5: present-but-empty arrays are a real empty set and do hold', async () => {
  const client = createAtlassianClient(fakeTransport({
    issueFields: FULL_FIELDS, pages: {} }));
  const { snapshot } = await client.fetchSnapshot('PAY-1', {});
  assert.deepEqual(snapshot.labels, []);
  assert.deepEqual(snapshot.linkedIssues, []);
  const r = evaluatePredicate(
    { id: 'px', type: 'state-assertion',
      statement: 'no new external dependency',
      binding: { kind: 'link-type-absent', value: 'depends-on-external' } },
    snapshot);
  assert.equal(r.holds, true);
});

test('A5: field-equals honors the conflicting-name marker like field-threshold', () => {
  const snap = { fields: { status: 'Approved', '__conflict:status': true },
    labels: [], links: [], linkedIssues: [], evidence: {} };
  const r = evaluatePredicate(
    { id: 'py', type: 'state-assertion', statement: 'status = Approved',
      binding: { kind: 'field-equals', field: 'status', value: 'Approved' } },
    snap);
  assert.equal(r.holds, false);
  assert.match(r.detail, /ambiguous/);
});

// --- ③ A1: Dot's two new leaks + Duet's negation regressions -----------------

test('A1: a currency-marked year-shaped number is an amount, not a year', () => {
  assert.equal(
    extractNumber('Refund cap $500. Refud cap $2027.', 'refund cap'), null);
});

test('A1: a trailing same-label negation without a number withdraws the bound', () => {
  assert.equal(extractNumber(
    'Refund cap $500; refund cap is now unlimited.', 'refund cap'), null);
});

test('A1: generic no/not after a stated value is prose, not negation', () => {
  assert.equal(extractNumber(
    'The refund cap is $500 per order, no exceptions.', 'refund cap'), 500);
  assert.equal(extractNumber(
    'The refund cap is $500 per order, not negotiable.', 'refund cap'), 500);
  const prem = { id: 'p1', type: 'evidence-anchor',
    statement: 'refund cap <= 1000 (in spec#x)', capturedValue: 500,
    binding: { anchorId: 'spec#x', mode: 'extract-threshold',
               pattern: evidencePattern('refund cap'), op: '<=',
               value: 1000, label: 'refund cap', currency: 'usd' } };
  const snap = { fields: {}, labels: [], links: [], linkedIssues: [],
    evidence: { 'spec#x': { text: 'The refund cap is $5,000 per order, '
      + 'no exceptions.', accessible: true } } };
  const r = evaluatePredicate(prem, snap);
  assert.equal(r.holds, false);
  assert.equal(r.currentValue, 5000, 'the exact diff survives the prose negation');
});

// --- ④ A4: currency counterexamples ------------------------------------------

const mkCapPremise = (currency) => ({
  id: 'p1', type: 'evidence-anchor',
  statement: 'refund cap <= 1000 (in spec#x)', capturedValue: 500,
  binding: { anchorId: 'spec#x', mode: 'extract-threshold',
             pattern: evidencePattern('refund cap'), op: '<=',
             value: 1000, label: 'refund cap',
             ...(currency ? { currency } : {}) } });
const snapText = (t) => ({ fields: {}, labels: [], links: [],
  linkedIssues: [], evidence: { 'spec#x': { text: t, accessible: true } } });

test('A4: "$-500" parses as -500, not -1500', () => {
  assert.equal(parseNumberToken('$-500'), -500);
});

test('A4: a value below the precision floor is not silently zero', () => {
  assert.equal(extractNumber('The fee is $0.0000000000004 per item.', 'fee'),
    4e-13);
});

test('A4: an explicit foreign-currency marker is never read as the signed currency', () => {
  let r = evaluatePredicate(mkCapPremise('usd'),
    snapText('The refund cap is ¥500 per order.'));
  assert.equal(r.holds, false, '¥500 must not pass as USD 500');
  r = evaluatePredicate(mkCapPremise('usd'),
    snapText('The refund cap is 500 CAD per order.'));
  assert.equal(r.holds, false, '"500 CAD" must not pass as USD 500');
});

test('A4: a currency-only change renders a currency diff, not "500 -> 500"', () => {
  const ev = evaluateApproval(
    { premises: [mkCapPremise('usd')], coverage: {} },
    snapText('The refund cap is €500 per order.'));
  assert.equal(ev.verdict, 'void');
  assert.equal(ev.voidReasons[0].change, '$500 -> €500');
});

test('A4: capture never overwrites a currency the binding already carries', async () => {
  const { svc } = makeRig({ evidence: {
    'spec#refund-policy': { text: '<p>The refund cap is €500 per order.</p>',
      accessible: true } } });
  const r = await svc.bindPremises({ issueKey: 'PAY-1', mode: 'confirm',
    premises: [
      { id: 'p1', type: 'evidence-anchor',
        statement: 'refund cap <= 1000 USD (in spec#refund-policy)',
        binding: { anchorId: 'spec#refund-policy', mode: 'extract-threshold',
                   pattern: evidencePattern('refund cap'), op: '<=',
                   value: 1000, label: 'refund cap', currency: 'usd' } }] }, CTX);
  assert.match(r.error ?? '', /premise capture failed|does not hold/,
    'signed in USD against a EUR text must be refused, not re-captured as EUR');
  assert.equal(await svc._getApproval('PAY-1'), null);
});

test('A4: the proposer shows the currency in the material to be signed', () => {
  const props = proposePremises(snapText('The refund cap is $500 per order.'));
  const ep = props.find((p) => p.type === 'evidence-anchor');
  assert.ok(ep, 'an evidence proposal exists');
  assert.equal(ep.binding.currency, 'usd');
  assert.match(ep.statement, /USD/);
});

// --- ② CG-57: the handler takes neither op nor evidence pages from callers ---

test('CG-57: a caller-supplied op cannot override the registered function, and caller evidencePageIds never reach the snapshot fetch', async () => {
  const { client, svc } = makeRig({ evidence: specPage(500) });
  await signCap(svc);
  const seenOpts = [];
  const orig = client.fetchSnapshot.bind(client);
  client.fetchSnapshot = async (k, opts) => {
    seenOpts.push(opts); return orig(k, opts);
  };
  const r = await svc.handler({
    functionKey: 'getVerdict',
    payload: { op: 'seedDemo', issueKey: 'PAY-1', evidencePageIds: ['999'] },
    context: { extension: { issue: { key: 'PAY-1' } },
               accountId: 'u-approver' } });
  assert.equal(r.seeded, undefined, 'the seedDemo op must not run');
  assert.equal(r.verdict, 'valid', 'getVerdict ran instead');
  assert.ok(seenOpts.length > 0);
  assert.ok(seenOpts.every((o) => o?.evidencePageIds === undefined),
    'caller evidencePageIds must be stripped before any fetch');
});
