// Regression tests for the 2026-12-16 shortcoming burn-down:
//   CG-04 transient fetch failures (429 / 5xx / network) must never
//         become a persisted void; permanent ones (404/410) still do.
//   CG-06 listVoided / page-trigger fan-out is bounded: stored verdict
//         first, concurrency caps, unprocessed remainder reported.
//   CG-12 evidence-page truncation is explicit in snapshot meta.
// Same fake-transport style as wiring.test.js; nothing touches a
// live site.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAtlassianClient } from '../src/atlassian.js';
import { createService, createMemoryStore } from '../src/index.js';
import { createApproval, evaluateApproval, applyEvaluation,
         verifyAuditChain } from '../src/engine/engine.js';
import { SPEC_V1 } from '../src/demo-scenario.js';

const res = (status, body) => ({ ok: status >= 200 && status < 300,
  status, json: async () => body });
const clone = (x) => JSON.parse(JSON.stringify(x));

// --- fake Atlassian site with programmable failures -------------------------

function makeFake() {
  const fake = {
    calls: [],
    issues: new Map(),
    pages: new Map(),
    fieldMeta: [
      { id: 'customfield_10010', name: 'Budget' },
      { id: 'customfield_10011', name: 'Refund cap' },
    ],
    remoteLinks: new Map(),
    projects: new Set(['PAY', 'BIG']),
    pageOutcomes: new Map(),    // pageId -> [status | 'throw' | 'ok', ...]
    issueOverrides: new Map(),  // issueKey -> status | 'throw'
    pageDelayMs: 0,
    pageCalls: 0,
    inFlight: 0,
    maxInFlight: 0,
  };
  const nextOutcome = (key) => {
    const arr = fake.pageOutcomes.get(key);
    if (!arr?.length) return null;
    return arr.length > 1 ? arr.shift() : arr[0];
  };
  fake.transport = {
    async requestJira(routeObj, init = {}) {
      const url = routeObj.value_;
      const method = init.method ?? 'GET';
      fake.calls.push(`${method} jira ${url}`);
      let m;
      if (url === '/rest/api/3/field') return res(200, fake.fieldMeta);
      if (method === 'GET' && (m = /^\/rest\/api\/3\/project\/([^/?]+)$/.exec(url))) {
        const key = decodeURIComponent(m[1]);
        return fake.projects.has(key)
          ? res(200, { key }) : res(404, { errorMessages: ['no project'] });
      }
      if (method === 'GET' && (m = /^\/rest\/api\/3\/issue\/([^/?]+)\?/.exec(url))) {
        const key = decodeURIComponent(m[1]);
        const ov = fake.issueOverrides.get(key);
        if (ov === 'throw') throw new Error('socket hang up');
        if (typeof ov === 'number') return res(ov, { errorMessages: ['boom'] });
        const issue = fake.issues.get(key);
        return issue ? res(200, clone(issue)) : res(404, { errorMessages: ['not found'] });
      }
      if ((m = /^\/rest\/api\/3\/issue\/([^/?]+)\/remotelink$/.exec(url))) {
        const key = decodeURIComponent(m[1]);
        if (method === 'GET') return res(200, clone(fake.remoteLinks.get(key) ?? []));
        return res(201, { id: 1 });
      }
      return res(404, { errorMessages: [`unhandled ${method} ${url}`] });
    },
    async requestConfluence(routeObj, init = {}) {
      const url = routeObj.value_;
      const method = init.method ?? 'GET';
      fake.calls.push(`${method} confluence ${url}`);
      let m;
      if (method === 'GET' && (m = /^\/wiki\/api\/v2\/pages\/(\d+)\?/.exec(url))) {
        fake.pageCalls++;
        fake.inFlight++;
        fake.maxInFlight = Math.max(fake.maxInFlight, fake.inFlight);
        try {
          if (fake.pageDelayMs) {
            await new Promise((r) => setTimeout(r, fake.pageDelayMs));
          }
          const outcome = nextOutcome(m[1]);
          if (outcome === 'throw') throw new Error('ECONNRESET');
          if (typeof outcome === 'number') {
            return res(outcome, { errors: [{ title: `http ${outcome}` }] });
          }
          const page = fake.pages.get(m[1]);
          if (!page) return res(404, { errors: [{ title: 'not found' }] });
          return res(200, { id: page.id, title: page.title,
            version: { number: page.version ?? 1 },
            body: { storage: { value: page.html } } });
        } finally { fake.inFlight--; }
      }
      return res(404, { errors: [{ title: `unhandled ${method} ${url}` }] });
    },
  };
  return fake;
}

const specHtml = (text = SPEC_V1) => '<h2>Refund policy</h2>'
  + text.split('\n').map((l) => `<p>${l}</p>`).join('');

// The demo scenario as live artifacts (same shape as wiring.test.js).
function demoFake() {
  const fake = makeFake();
  for (const key of ['PAY-1', 'PAY-2', 'PAY-3']) {
    fake.issues.set(key, { key, fields: { summary: key, labels: [],
      status: { name: 'Done' }, issuelinks: [], subtasks: [] } });
  }
  fake.issues.set('PAY-142', { key: 'PAY-142', fields: {
    summary: 'Release approval: payments checkout v2',
    status: { name: 'Approved' }, labels: ['release'],
    customfield_10010: 800, customfield_10011: 500,
    issuelinks: ['PAY-1', 'PAY-2', 'PAY-3'].map((key) => ({
      type: { name: 'Relates' }, outwardIssue: { key } })),
    subtasks: [],
    description: { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Spec: ' },
      { type: 'text', text: 'checkout spec', marks: [{ type: 'link',
        attrs: { href: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/123/Spec' } }] },
    ] }] },
  } });
  fake.pages.set('123', { id: '123', title: 'Payments checkout v2 — spec',
    html: specHtml(), version: 3 });
  fake.remoteLinks.set('PAY-142', [{ relationship: 'specification',
    object: { url: 'https://demo.atlassian.net/wiki/pages/viewpage.action?pageId=123',
              title: 'Payments checkout v2 — spec' } }]);
  return fake;
}

function serviceFor(fake, store = createMemoryStore()) {
  const client = createAtlassianClient(fake.transport, { pageRetryDelaysMs: [0, 0] });
  return createService({ client, store, now: () => '2026-12-20T09:00:00Z' });
}

// Identity rides in the resolver context, never the payload (CG-23).
const approver = { accountId: 'user:approver' };

async function bindAll(service, issueKey = 'PAY-142') {
  const proposed = await service.bindPremises({ issueKey, mode: 'propose' });
  assert.ok(proposed.proposals.length >= 3, JSON.stringify(proposed));
  const bound = await service.bindPremises({ issueKey, mode: 'confirm',
    selectedIds: proposed.proposals.map((p) => p.id) }, approver);
  assert.equal(bound.verdict, 'valid', JSON.stringify(bound));
  return bound;
}

// --- CG-04: transient vs permanent -------------------------------------------

test('CG-04: page 404 is permanent — voids and persists (control case)', async () => {
  const fake = demoFake();
  const service = serviceFor(fake);
  await bindAll(service);
  fake.pageOutcomes.set('123', [404]);
  fake.pageCalls = 0;

  const v = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(v.verdict, 'void');
  const anchor = v.premises.find((p) => p.type === 'evidence-anchor');
  assert.equal(anchor.unreachable, true);
  assert.ok(!anchor.transient);
  assert.equal(fake.pageCalls, 1);            // permanent: no retry

  // CG-43: the read that saw the flip persisted it; a later
  // reevaluate finds it already void and appends nothing more.
  assert.equal(v.event, 'voided');
  assert.equal(v.persistedOnRead, true);
  const r = await service.reevaluate({ issueKey: 'PAY-142' });
  assert.equal(r.event, 'still-void');
  const stored = await service._getApproval('PAY-142');
  assert.equal(stored.verdict, 'void');
  assert.equal(stored.auditChain.filter((e) => e.event === 'voided').length, 1);
});

for (const [name, outcome] of [['429', 429], ['500', 500], ['network throw', 'throw']]) {
  test(`CG-04: page ${name} is transient — check-failed, never a void`, async () => {
    const fake = demoFake();
    const service = serviceFor(fake);
    await bindAll(service);
    fake.pageOutcomes.set('123', [outcome]);
    fake.pageCalls = 0;

    const v = await service.getVerdict({ issueKey: 'PAY-142' });
    assert.equal(v.verdict, 'check-failed', JSON.stringify(v));
    const anchor = v.premises.find((p) => p.type === 'evidence-anchor');
    assert.equal(anchor.transient, true);
    assert.equal(fake.pageCalls, 3);          // bounded retry: 1 + 2

    // The stored verdict is untouched by a read-only check...
    let stored = await service._getApproval('PAY-142');
    assert.equal(stored.verdict, 'valid');
    assert.ok(!stored.auditChain.some((e) => e.event === 'voided'));

    // ...and by a persisting re-evaluation: only a check-failed note.
    const r = await service.reevaluate({ issueKey: 'PAY-142' });
    assert.equal(r.event, 'check-failed');
    assert.equal(r.verdict, 'check-failed');
    stored = await service._getApproval('PAY-142');
    assert.equal(stored.verdict, 'valid');
    assert.equal(stored.voidReasons.length, 0);
    assert.ok(!stored.auditChain.some((e) => e.event === 'voided'));
    assert.equal(stored.auditChain.at(-1).event, 'check-failed');
    assert.equal(verifyAuditChain(stored), true);

    const listed = await service.listVoidedApprovals({ projectKey: 'PAY' });
    assert.deepEqual(listed.voided, []);
  });
}

test('CG-04: bounded retry recovers — 429, 429, then the page answers', async () => {
  const fake = demoFake();
  const service = serviceFor(fake);
  await bindAll(service);
  fake.pageOutcomes.set('123', [429, 429, 'ok']);
  fake.pageCalls = 0;
  const v = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(v.verdict, 'valid');
  assert.equal(fake.pageCalls, 3);
});

test('CG-04: issue fetch 500 is check-failed; issue 404 still voids', async () => {
  const fake = demoFake();
  const service = serviceFor(fake);
  await bindAll(service);

  fake.issueOverrides.set('PAY-142', 500);
  let v = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(v.verdict, 'check-failed');
  assert.equal(v.storedVerdict, 'valid');
  const r = await service.reevaluate({ issueKey: 'PAY-142' });
  assert.equal(r.event, 'check-failed');
  let stored = await service._getApproval('PAY-142');
  assert.equal(stored.verdict, 'valid');
  assert.ok(!stored.auditChain.some((e) => e.event === 'voided'));

  fake.issueOverrides.set('PAY-142', 404);
  v = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(v.verdict, 'void');
  assert.equal(v.event, 'voided');          // CG-43: persisted on read
  const r2 = await service.reevaluate({ issueKey: 'PAY-142' });
  assert.equal(r2.event, 'still-void');
  stored = await service._getApproval('PAY-142');
  assert.equal(stored.verdict, 'void');
});

test('CG-04 engine: all-transient is check-failed; any permanent failure voids', () => {
  const snap = (evidence) => ({ fields: {}, linkedIssues: [], labels: [],
    links: [], evidence });
  const approval = createApproval({
    approvalId: 'a1', issueKey: 'X-1',
    approver: { accountId: 'u1', displayName: 'U1' },
    premises: [
      { id: 'p1', type: 'evidence-anchor', statement: 'spec A holds',
        binding: { anchorId: 'confluence:1', mode: 'hash' } },
      { id: 'p2', type: 'evidence-anchor', statement: 'spec B holds',
        binding: { anchorId: 'confluence:2', mode: 'hash' } },
    ],
    proposedCount: 2,
    snapshot: snap({ 'confluence:1': { text: 'alpha', accessible: true },
                     'confluence:2': { text: 'beta', accessible: true } }),
    at: '2026-12-20T00:00:00Z',
  });
  const transientSnap = snap({
    'confluence:1': { accessible: false, transient: true, error: 'page fetch 429' },
    'confluence:2': { text: 'beta', accessible: true } });
  assert.equal(evaluateApproval(approval, transientSnap).verdict, 'check-failed');

  const { approval: next, event } = applyEvaluation(approval, transientSnap,
    { at: '2026-12-20T01:00:00Z', changedBy: { accountId: 'u2' } });
  assert.equal(event, 'check-failed');
  assert.equal(next.verdict, 'valid');            // unchanged
  assert.equal(next.auditChain.at(-1).event, 'check-failed');
  assert.equal(verifyAuditChain(next), true);

  const mixedSnap = snap({
    'confluence:1': { accessible: false, transient: true, error: 'page fetch 429' },
    'confluence:2': { text: 'beta, edited in substance', accessible: true } });
  assert.equal(evaluateApproval(approval, mixedSnap).verdict, 'void');
});

// --- CG-12: explicit truncation ----------------------------------------------

test('CG-12: evidence truncation is explicit — total, flag, warning', async () => {
  const fake = demoFake();
  for (let n = 200; n <= 211; n++) {
    fake.pages.set(String(n), { id: String(n), title: `P${n}`,
      html: `<p>page ${n}</p>`, version: 1 });
  }
  const client = createAtlassianClient(fake.transport, { pageRetryDelaysMs: [0, 0] });
  const extra = Array.from({ length: 12 }, (_, i) => String(200 + i));
  const { meta } = await client.fetchSnapshot('PAY-142', { evidencePageIds: extra });
  assert.equal(meta.evidenceTotal, 13);           // page 123 + 12 extra
  assert.equal(meta.evidenceTruncated, true);
  assert.equal(meta.evidencePages.length, 10);
  assert.ok(meta.warnings.some((w) => /truncated: 13 discovered/.test(w)));

  const small = await client.fetchSnapshot('PAY-142', { evidencePageIds: ['200', '201'] });
  assert.equal(small.meta.evidenceTotal, 3);
  assert.equal(small.meta.evidenceTruncated, false);
  assert.ok(!small.meta.warnings.some((w) => /truncated/.test(w)));
});

// --- CG-06: bounded fan-out ----------------------------------------------------

function budgetApproval(issueKey, { voidNow = false } = {}) {
  const snapshot = { fields: { budget: 100 }, linkedIssues: [], labels: [],
    links: [], evidence: {} };
  const a = createApproval({
    approvalId: `appr_${issueKey.toLowerCase()}`, issueKey,
    approver: { accountId: 'user:approver', displayName: 'Approver' },
    premises: [{ id: 'p1', type: 'field-threshold', statement: 'budget <= 1000',
      binding: { field: 'budget', op: '<=', value: 1000 } }],
    proposedCount: 1, snapshot, at: '2026-12-20T00:00:00Z',
  });
  if (voidNow) {
    a.verdict = 'void';
    a.voidedAt = '2026-12-20T01:00:00Z';
    a.voidReasons = [{ premiseId: 'p1', statement: 'budget <= 1000',
      change: '100 -> 5000', detail: 'budget: 5000 <= 1000', unreachable: false }];
  }
  return a;
}

const budgetIssue = (key, budget) => ({ key, fields: {
  summary: key, labels: [], status: { name: 'Approved' },
  issuelinks: [], subtasks: [], customfield_10010: budget } });

test('CG-06: listVoided is stored-first — 50 approvals, only stored voids fetched live', async () => {
  const fake = makeFake();
  const store = createMemoryStore();
  const service = serviceFor(fake, store);
  const voidKeys = ['BIG-48', 'BIG-49', 'BIG-50'];
  const allKeys = [];
  for (let n = 1; n <= 50; n++) {
    const key = `BIG-${n}`;
    allKeys.push(key);
    const isVoid = voidKeys.includes(key);
    fake.issues.set(key, budgetIssue(key, isVoid ? 5000 : 100));
    await store.set(`approval:${key}`, budgetApproval(key, { voidNow: isVoid }));
    await store.set(`index:project:BIG:${key}`, 1);
  }
  // Registry values are the enumeration source (CG-46), as putApproval
  // would have written them.
  await store.set('index:project:BIG', { issueKeys: allKeys });
  await store.set('index:approvals', { issueKeys: allKeys });
  const listed = await service.listVoidedApprovals({ projectKey: 'BIG' });
  assert.deepEqual(listed.voided.map((v) => v.issueKey).sort(), voidKeys);
  assert.equal(listed.checked.length, 50);
  assert.deepEqual([...listed.liveChecked].sort(), voidKeys);
  const issueGets = fake.calls
    .filter((c) => /^GET jira \/rest\/api\/3\/issue\/BIG-\d+\?/.test(c));
  assert.equal(issueGets.length, 3);   // stored-valid approvals never fetched
});

const PAGE_HTML = '<p>Spec body: the refund cap is 500.</p>';

async function pageBoundService(count, { delayMs = 0 } = {}) {
  const fake = makeFake();
  fake.pageDelayMs = delayMs;
  fake.pages.set('999', { id: '999', title: 'Shared spec', html: PAGE_HTML, version: 1 });
  const store = createMemoryStore();
  const service = serviceFor(fake, store);
  const keys = [];
  for (let n = 1; n <= count; n++) {
    const key = `BIG-${n}`;
    keys.push(key);
    fake.issues.set(key, budgetIssue(key, 100));
    const a = createApproval({
      approvalId: `appr_big_${n}`, issueKey: key,
      approver: { accountId: 'user:approver', displayName: 'Approver' },
      premises: [{ id: 'p1', type: 'evidence-anchor', statement: 'spec holds',
        binding: { anchorId: 'confluence:999', mode: 'hash' } }],
      proposedCount: 1,
      snapshot: { fields: {}, linkedIssues: [], labels: [], links: [],
        evidence: { 'confluence:999': { text: PAGE_HTML, accessible: true } } },
      at: '2026-12-20T00:00:00Z',
    });
    a.evidencePages = ['999'];
    await store.set(`approval:${key}`, a);
    await store.set(`index:page:999:${key}`, 1);
  }
  // Registry values are the enumeration source (CG-46).
  await store.set('index:page:999', { issueKeys: keys });
  await store.set('index:approvals', { issueKeys: keys });
  return { fake, service, keys };
}

test('CG-06: page trigger — 20 approvals on one page, concurrency bounded, none missed', async () => {
  const { fake, service } = await pageBoundService(20, { delayMs: 10 });
  const r = await service.onPageUpdated({ content: { id: '999',
    version: { by: { accountId: 'user:editor', displayName: 'Editor' } } } });
  assert.equal(r.results.length, 20);
  assert.equal(r.processed, 20);
  assert.equal(r.unprocessed, undefined);
  assert.ok(r.results.every((x) => x.verdict === 'valid'));
  assert.ok(fake.maxInFlight <= 5, `max in-flight page fetches: ${fake.maxInFlight}`);
  assert.ok(fake.maxInFlight >= 2, 'fan-out is actually concurrent');
});

test('CG-06: page trigger beyond the per-invocation budget reports the remainder', async () => {
  const { service, keys } = await pageBoundService(55);
  const r = await service.onPageUpdated({ content: { id: '999' } });
  assert.equal(r.results.length, 50);
  assert.equal(r.processed, 50);
  assert.equal(r.unprocessed, 5);
  assert.deepEqual(r.unprocessedIssueKeys, keys.slice(50));
});
