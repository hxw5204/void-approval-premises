// Round 2 regression tests (2026-12-21 upgrade adjudication): one test
// per correctness item the two reviewers reproduced against the old
// code. Mapping: T2 -> A1/A4 (normalize), T3 -> A5 (predicate typing +
// field conflicts), T4 -> A6 (anchor ambiguity), T5 -> A2/A7 (sign-time
// truth + server schema), T6 -> A3 (concurrent valid must not silently
// erase a VOID). Seed-tail cases from Dot's T9 live at the end.
//
// The fake site / app-properties backend are copied from
// cg6-fixes.test.js (test files stay standalone in this repo).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAtlassianClient, mapIssueFields } from '../src/atlassian.js';
import { createService, createMemoryStore, createAppPropertiesStore,
         encodePropertyKey } from '../src/index.js';
import { extractNumber, extractValue, anchorHash, evaluatePredicate,
         createApproval, statementFor, verifyAuditChain }
  from '../src/engine/index.js';
import { SPEC_V1 } from '../src/demo-scenario.js';

const res = (status, body) => ({ ok: status >= 200 && status < 300,
  status, json: async () => body });
const clone = (x) => JSON.parse(JSON.stringify(x));

// --- T2: extraction conflicts, negation, currency, precision ---------------

const section = (inner) => `<h2>Refund policy</h2><p>${inner}</p>`;
const bind500 = { anchorId: 'spec#refund-policy', mode: 'extract-threshold',
                  pattern: 'refund cap', op: '<=', value: 1000, label: 'refund cap' };
const snapWith = (text) => ({ fields: {}, linkedIssues: [], labels: [],
  links: [], evidence: { 'spec#refund-policy': { text, accessible: true } } });

test('T2/A1: a conflicting second value in the same section extracts nothing', () => {
  // Dot §1.1: first-match silently bound 500 while the same section
  // also stated 5000.
  assert.equal(extractNumber(section('Refund cap $500. Refund cap $5,000 applies instead.'), 'refund cap'), null);
  assert.equal(extractNumber(section('The refund cap is $500; the refund cap is $5,000 for gold members.'), 'refund cap'), null);
  const r = evaluatePredicate(
    { type: 'evidence-anchor', binding: bind500 },
    snapWith(section('Refund cap $500. Refund cap $5,000 applies instead.')));
  assert.equal(r.holds, false);
  assert.equal(r.unreachable, true);
});

test('T2/A1: negation after the value kills the candidate too', () => {
  assert.equal(extractNumber(section('The refund cap is $500, and is now unlimited.'), 'refund cap'), null);
  assert.equal(extractNumber(section('Refund cap $500 is no longer in effect.'), 'refund cap'), null);
  // ...while ordinary continuations still extract.
  assert.equal(extractNumber(section('The refund cap is $500 per order.'), 'refund cap'), 500);
  assert.equal(extractNumber(section('The refund cap is $500 in 2027.'), 'refund cap'), 500);
  assert.equal(extractNumber(section('The refund cap is $500 and refunds land within 5 business days.'), 'refund cap'), 500);
});

test('T2/A4: currency is part of the value; tiny amounts are not rounded to zero', () => {
  assert.equal(extractValue(section('The refund cap is €500.'), 'refund cap').currency, 'eur');
  assert.equal(extractValue(section('The refund cap is $500.'), 'refund cap').currency, 'usd');
  assert.notEqual(anchorHash('the refund cap is €500'),
                  anchorHash('the refund cap is $500'));
  assert.equal(extractNumber('the fee is $0.0000004', 'fee'), 0.0000004);
  assert.equal(extractNumber('the fee is $0', 'fee'), 0);
  // A signed dollar premise falsifies when the text switches to euros.
  const signed = { type: 'evidence-anchor',
    binding: { ...bind500, currency: 'usd' } };
  const r = evaluatePredicate(signed,
    snapWith(section('The refund cap is €500 per order.')));
  assert.equal(r.holds, false);
  assert.match(r.detail, /currency changed/);
});

// --- T3: type strictness -----------------------------------------------------

const fieldSnap = (fields) => ({ fields, linkedIssues: [], labels: [],
  links: [], evidence: {} });

test('T3/A5: only a finite number is a number; only a confirmed array is a set', () => {
  const ft = { type: 'field-threshold',
               binding: { field: 'budget', op: '<=', value: 1000 } };
  for (const bad of ['', [], true, NaN, '500', null]) {
    const r = evaluatePredicate(ft, fieldSnap({ budget: bad }));
    assert.equal(r.holds, false, JSON.stringify(bad));
    assert.equal(r.unreachable, true, JSON.stringify(bad));
  }
  assert.equal(evaluatePredicate(ft, fieldSnap({ budget: 0 })).holds, true);
  // Missing links/labels are unread, not empty.
  const noExt = { type: 'state-assertion',
    binding: { kind: 'link-type-absent', value: 'depends-on-external' } };
  const missing = evaluatePredicate(noExt,
    { fields: {}, linkedIssues: [], labels: [], evidence: {} });
  assert.equal(missing.holds, false);
  assert.equal(missing.unreachable, true);
  const confirmed = evaluatePredicate(noExt, fieldSnap({}));
  assert.equal(confirmed.holds, true);
  const subset = { type: 'set-equality',
    binding: { source: 'linkedIssues', mode: 'subset', expected: ['PAY-1'] } };
  const noSource = evaluatePredicate(subset,
    { fields: {}, labels: [], links: [], evidence: {} });
  assert.equal(noSource.unreachable, true);
});

test('T3/A5: two fields with one name mark the slug; evaluation fails closed', () => {
  const issue = { fields: {
    customfield_20001: 500, customfield_20002: 5000 } };
  const names = { customfield_20001: 'Refund Cap',
                  customfield_20002: 'Refund Cap' };
  const { fields, conflicts } = mapIssueFields(issue, names);
  assert.deepEqual(conflicts, ['refund_cap']);
  assert.equal(fields['__conflict:refund_cap'], true);
  const r = evaluatePredicate(
    { type: 'field-threshold',
      binding: { field: 'refund_cap', op: '<=', value: 1000 } },
    fieldSnap(fields));
  assert.equal(r.holds, false);
  assert.equal(r.unreachable, true);
  assert.match(r.detail, /ambiguous/);
});

// --- T4: anchor ambiguity ------------------------------------------------------

test('T4/A6: statement names the set it binds (source + mode)', () => {
  assert.equal(statementFor({ type: 'set-equality', binding: {
    source: 'linkedIssues', mode: 'subset', expected: ['PAY-2'] } }),
    'scope ⊆ {PAY-2}');
  assert.equal(statementFor({ type: 'set-equality', binding: {
    source: 'labels', expected: ['release'] } }), 'labels = {release}');
  assert.equal(statementFor({ type: 'set-equality', binding: {
    source: 'linkedIssues', expected: ['PAY-1', 'PAY-2'] } }),
    'scope = {PAY-1, PAY-2}');
});

test('T4/A6: duplicate section names and multi-page legacy anchors fail closed', async () => {
  const site = makeSite();
  site.issues.set('PAY-142', { key: 'PAY-142', fields: {
    summary: 'Release approval', status: { name: 'Approved' }, labels: [],
    issuelinks: [], subtasks: [] } });
  // One page, two sections with the same heading, different caps.
  site.pages.set('123', { id: '123', title: 'Spec', version: 1,
    html: '<h2>Refund policy</h2><p>The refund cap is $500.</p>'
        + '<h2>Refund policy</h2><p>The refund cap is $5,000.</p>' });
  const client = createAtlassianClient(site.transport);
  const dup = await client.fetchSnapshot('PAY-142', { evidencePageIds: ['123'] });
  const anchor = dup.snapshot.evidence['confluence:123#refund-policy'];
  assert.equal(anchor.accessible, false);
  assert.match(anchor.error, /ambiguous/);

  // Legacy anchor (no pageId in the signed record), section present on
  // two linked pages: no silent first-page binding.
  site.pages.set('124', { id: '124', title: 'Other spec', version: 1,
    html: '<h2>Refund policy</h2><p>The refund cap is $900.</p>' });
  site.pages.set('123', { id: '123', title: 'Spec', version: 2,
    html: '<h2>Refund policy</h2><p>The refund cap is $500.</p>' });
  const legacyApproval = { premises: [{ id: 'p1', type: 'evidence-anchor',
    statement: 'refund cap <= 1000 (in spec#refund-policy)',
    binding: { anchorId: 'spec#refund-policy', mode: 'extract-threshold',
               pattern: 'refund cap', op: '<=', value: 1000,
               label: 'refund cap' } }],
    evidencePages: ['123', '124'] };
  const legacy = await client.fetchSnapshot('PAY-142',
    { approval: legacyApproval });
  assert.equal(legacy.snapshot.evidence['spec#refund-policy'].accessible, false);
  assert.ok(legacy.meta.warnings.some((w) => /ambiguous/.test(w)),
    JSON.stringify(legacy.meta.warnings));
});

// --- T5: sign-time truth + server schema ---------------------------------------

const evPremise = (value) => ({ id: 'p1', type: 'evidence-anchor',
  statement: `refund cap <= ${value} (in spec#refund-policy)`,
  binding: { ...bind500, value } });

test('T5/A2: a premise already false at signing is refused, not born valid', () => {
  const moved = snapWith(section('The refund cap is $5,000 per order.'));
  assert.throws(
    () => createApproval({ approvalId: 'a1', issueKey: 'PAY-1',
      approver: { accountId: 'u1', displayName: 'U' },
      premises: [evPremise(1000)], snapshot: moved, at: 't0' }),
    /does not hold right now/);
  const ok = snapWith(section('The refund cap is $500 per order.'));
  const approval = createApproval({ approvalId: 'a2', issueKey: 'PAY-1',
    approver: { accountId: 'u1', displayName: 'U' },
    premises: [evPremise(1000)], snapshot: ok, at: 't0' });
  assert.equal(approval.verdict, 'valid');
  // The currency written at signing is frozen into the binding.
  assert.equal(approval.premises[0].binding.currency, 'usd');
});

// --- fake site + shared backend (copied from cg6-fixes) ------------------------

function makeSite() {
  const site = {
    calls: [],
    projects: [{ key: 'PAY' }],
    spaces: [{ id: '42', key: 'ENG', type: 'global' }],
    fieldMeta: [
      { id: 'customfield_10010', name: 'Budget' },
      { id: 'customfield_10011', name: 'Refund cap' },
    ],
    issues: new Map(),
    pages: new Map(),
    remoteLinks: new Map(),
    nextIssue: 1,
    nextPage: 1000,
  };
  const transport = {
    async requestJira(routeObj, init = {}) {
      const url = routeObj.value_;
      const method = init.method ?? 'GET';
      site.calls.push(`${method} jira ${url}`);
      const body = init.body ? JSON.parse(init.body) : null;
      let m;
      if (url.startsWith('/rest/api/3/issue/createmeta')) {
        return res(200, { projects: [{ issuetypes: [
          { id: '10001', name: 'Task', subtask: false }] }] });
      }
      if (method === 'GET' && (m = /^\/rest\/api\/3\/issue\/([^/?]+)\?/.exec(url))) {
        const issue = site.issues.get(decodeURIComponent(m[1]));
        if (!issue) return res(404, { errorMessages: ['not found'] });
        return res(200, clone(issue));
      }
      if ((m = /^\/rest\/api\/3\/issue\/([^/?]+)\/remotelink$/.exec(url))) {
        const key = decodeURIComponent(m[1]);
        if (method === 'GET') return res(200, clone(site.remoteLinks.get(key) ?? []));
        const list = site.remoteLinks.get(key) ?? [];
        list.push(body); site.remoteLinks.set(key, list);
        return res(201, { id: list.length });
      }
      if (url === '/rest/api/3/field') return res(200, site.fieldMeta);
      if (url.startsWith('/rest/api/3/project/search')) {
        return res(200, { values: site.projects });
      }
      if (method === 'GET' && (m = /^\/rest\/api\/3\/project\/([^/?]+)$/.exec(url))) {
        const key = decodeURIComponent(m[1]);
        return site.projects.some((p) => p.key === key)
          ? res(200, { key }) : res(404, { errorMessages: ['no project'] });
      }
      if (method === 'POST' && url === '/rest/api/3/issue') {
        const key = `${body.fields.project.key}-${site.nextIssue++}`;
        site.issues.set(key, { key, fields: {
          summary: body.fields.summary, labels: body.fields.labels ?? [],
          status: { name: 'To Do' }, issuelinks: [], subtasks: [] } });
        return res(201, { key });
      }
      if (method === 'POST' && url === '/rest/api/3/issueLink') {
        const inward = site.issues.get(body.inwardIssue.key);
        inward.fields.issuelinks.push({ type: { name: body.type.name },
          outwardIssue: { key: body.outwardIssue.key } });
        return res(201, {});
      }
      if (method === 'DELETE' && (m = /^\/rest\/api\/3\/issue\/([^/?]+)$/.exec(url))) {
        site.issues.delete(decodeURIComponent(m[1]));
        return res(204, {});
      }
      if (url === '/rest/api/3/serverInfo') {
        return res(200, { baseUrl: 'https://demo.atlassian.net' });
      }
      return res(404, { errorMessages: [`unhandled ${method} ${url}`] });
    },
    async requestConfluence(routeObj, init = {}) {
      const url = routeObj.value_;
      const method = init.method ?? 'GET';
      site.calls.push(`${method} confluence ${url}`);
      const body = init.body ? JSON.parse(init.body) : null;
      let m;
      if (method === 'GET' && (m = /^\/wiki\/api\/v2\/pages\/(\d+)\?/.exec(url))) {
        const page = site.pages.get(m[1]);
        if (!page) return res(404, { errors: [{ title: 'not found' }] });
        return res(200, { id: page.id, title: page.title,
          version: { number: page.version },
          body: { storage: { value: page.html } } });
      }
      if (method === 'DELETE' && (m = /^\/wiki\/api\/v2\/pages\/(\d+)$/.exec(url))) {
        site.pages.delete(m[1]);
        return res(204, {});
      }
      if (url.startsWith('/wiki/api/v2/spaces')) {
        return res(200, { results: site.spaces });
      }
      if (method === 'POST' && url === '/wiki/api/v2/pages') {
        const id = String(site.nextPage++);
        site.pages.set(id, { id, title: body.title,
          html: body.body.value, version: 1 });
        return res(200, { id, title: body.title });
      }
      return res(404, { errors: [{ title: `unhandled ${method} ${url}` }] });
    },
  };
  site.transport = transport;
  return site;
}

const PROPS = '/rest/forge/1/app/properties';

function makeAppPropertiesBackend() {
  const backend = { map: new Map(), calls: [], getStatus: null };
  backend.requestJira = async (routeObj, init = {}) => {
    const url = routeObj.value_;
    const method = init.method ?? 'GET';
    backend.calls.push(`${method} ${url}`);
    if (url === PROPS && method === 'GET') {
      return res(200, { keys: [...backend.map.keys()].map((key) => (
        { key, self: `https://demo.atlassian.net${PROPS}/${key}` })) });
    }
    if (!url.startsWith(`${PROPS}/`)) return res(404, {});
    const key = decodeURIComponent(url.slice(PROPS.length + 1));
    if (!/^[a-zA-Z0-9._-]+$/.test(key)) {
      return res(400, { errorMessages: [`invalid property key: ${key}`] });
    }
    if (method === 'GET') {
      if (backend.getStatus) return res(backend.getStatus, { errorMessages: ['boom'] });
      if (!backend.map.has(key)) return res(404, { errorMessages: ['no property'] });
      return res(200, { key, value: backend.map.get(key) });
    }
    if (method === 'PUT') {
      if (typeof init.body !== 'string' || init.body.length > 32768) {
        return res(400, { errorMessages: ['value too large'] });
      }
      JSON.parse(init.body);
      const existed = backend.map.has(key);
      backend.map.set(key, init.body);
      return res(existed ? 200 : 201, {});
    }
    if (method === 'DELETE') {
      return backend.map.delete(key) ? res(204, {}) : res(404, {});
    }
    return res(405, {});
  };
  backend.read = (key) => {
    const raw = backend.map.get(encodePropertyKey(key));
    return raw === undefined ? null : JSON.parse(raw);
  };
  backend.store = () => createAppPropertiesStore({ requestJira: backend.requestJira });
  return backend;
}

const canBrowse = { probeIssue: async () => ({ ok: true, status: 200 }),
                    probeProject: async () => ({ ok: true, status: 200 }) };
const approver = { accountId: 'user:approver' };
const specHtml = (text = SPEC_V1, extra = '') => '<h2>Refund policy</h2>'
  + text.split('\\n').map((l) => `<p>${l}</p>`).join('') + extra;
const FALSIFIED = SPEC_V1.replace('$500', '$5,000');

function installation(site, backend, extra = {}) {
  const service = createService({
    client: createAtlassianClient(site.transport), userClient: canBrowse,
    store: backend.store(), legacyStore: createMemoryStore(),
    now: () => '2026-12-20T09:00:00Z',
    log: () => {}, ...extra });
  return { service };
}

// --- T5 (service level): schema + confirm refusal ------------------------------

test('T5/A7: the service refuses drifted or malformed premise sets', async () => {
  const site = makeSite();
  const backend = makeAppPropertiesBackend();
  const { service } = installation(site, backend);
  // An unbound issue with a linked spec page (wiring-style fixture).
  for (const k of ['PAY-1', 'PAY-2', 'PAY-3']) {
    site.issues.set(k, { key: k, fields: { summary: k, labels: [],
      status: { name: 'Done' }, issuelinks: [], subtasks: [] } });
  }
  site.issues.set('PAY-142', { key: 'PAY-142', fields: {
    summary: 'Release approval: payments checkout v2',
    status: { name: 'Approved' }, labels: ['release'],
    customfield_10010: 800, customfield_10011: 500,
    issuelinks: ['PAY-1', 'PAY-2', 'PAY-3'].map((k) => ({
      type: { name: 'Relates' }, outwardIssue: { key: k } })),
    subtasks: [],
    description: { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Spec: ' },
      { type: 'text', text: 'checkout spec', marks: [{ type: 'link',
        attrs: { href: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/123/Spec' } }] },
    ] }] },
  } });
  site.pages.set('123', { id: '123', title: 'Payments checkout v2 — spec',
    html: specHtml(), version: 3 });
  site.remoteLinks.set('PAY-142', [{ relationship: 'specification',
    object: { url: 'https://demo.atlassian.net/wiki/pages/viewpage.action?pageId=123',
              title: 'Payments checkout v2 — spec' } }]);
  const key = 'PAY-142';

  // A statement that hides its binding's real source behind friendly
  // words: rendered statement says linkedIssues, binding says labels.
  const live = await service.getVerdict({ issueKey: key }, approver);
  const proposal = live.proposals.find((p) => p.type === 'set-equality');
  const drifted = { ...proposal,
    binding: { ...proposal.binding, source: 'labels' } };
  const r1 = await service.bindPremises({ issueKey: key, mode: 'confirm',
    proposals: [drifted], selectedIds: [drifted.id] }, approver);
  assert.match(r1.error, /statement does not match/);

  // Six premises: over the signed-set cap.
  const six = Array.from({ length: 6 }, (_, i) => ({
    id: `x${i}`, type: 'state-assertion',
    statement: 'no new external dependency',
    binding: { kind: 'link-type-absent', value: 'depends-on-external' } }));
  const r2 = await service.bindPremises({ issueKey: key, mode: 'confirm',
    proposals: six, selectedIds: six.map((p) => p.id) }, approver);
  assert.match(r2.error, /at most 5 premises/);

  // A bound value smuggled in as a string.
  const badValue = { id: 'y1', type: 'field-threshold',
    statement: 'budget <= 1000',
    binding: { field: 'budget', op: '<=', value: '1000' } };
  const r3 = await service.bindPremises({ issueKey: key, mode: 'confirm',
    proposals: [badValue], selectedIds: ['y1'] }, approver);
  assert.match(r3.error, /finite number/);
});

// --- T6: the concurrency barrier ----------------------------------------------

test('T6/A3: a stale still-valid evaluation cannot silently erase a VOID', async () => {
  const site = makeSite();
  const backend = makeAppPropertiesBackend();
  const A = installation(site, backend);
  // Installation B reads the same site through a transport that serves
  // the PRE-EDIT page — the stale snapshot of Dot's repro.
  let staleHtml = null;
  const staleTransport = {
    requestJira: site.transport.requestJira,
    async requestConfluence(routeObj, init = {}) {
      const out = await site.transport.requestConfluence(routeObj, init);
      if (staleHtml && (init.method ?? 'GET') === 'GET' && out.ok) {
        const body = await out.json();
        if (body?.body?.storage) body.body.storage.value = staleHtml;
        return res(200, body);
      }
      return out;
    },
  };
  const B = createService({
    client: createAtlassianClient(staleTransport), userClient: canBrowse,
    store: backend.store(), legacyStore: createMemoryStore(),
    now: () => '2026-12-20T09:00:00Z', log: () => {} });

  const seeded = await A.service.seedDemo({}, approver);
  assert.equal(seeded.seeded, true, JSON.stringify(seeded));
  const { issueKey, pageId } = seeded.created;
  const key = `approval:${issueKey}`;
  staleHtml = site.pages.get(String(pageId)).html;   // the $500 original

  // Order 1: B evaluates from the stale snapshot BEFORE the void lands.
  // Nothing transitioned and its snapshot matches the stored one, so
  // it must not write at all.
  const staleFirst = await B.reevaluate({ issueKey });
  assert.equal(staleFirst.event, 'still-valid');
  assert.equal(backend.read(key).auditChain.length, 1);

  // The falsifying edit lands; A records the void.
  site.pages.get(String(pageId)).html = specHtml(FALSIFIED);
  const voided = await A.service.onPageUpdated({ content: { id: String(pageId) } });
  assert.deepEqual(voided.results, [{ issueKey, verdict: 'void', event: 'voided' }]);
  let stored = backend.read(key);
  assert.equal(stored.verdict, 'void');
  assert.equal(stored.auditChain.length, 2);
  assert.equal(verifyAuditChain(stored), true);

  // Order 2: B evaluates from the stale snapshot AFTER the void. The
  // void may be answered by an attested heal — never by silence: the
  // voided entry stays in the chain and the chain still verifies.
  const staleSecond = await B.reevaluate({ issueKey });
  stored = backend.read(key);
  assert.equal(staleSecond.event, 'healed');
  assert.equal(stored.auditChain.filter((e) => e.event === 'voided').length, 1);
  assert.equal(stored.auditChain.length, 3);
  assert.equal(verifyAuditChain(stored), true);
});

// --- generality (R2): non-seed issue, different label and bound -----------------
// Not the demo path (refund cap / 1000 / seeded issue): bind → hold →
// cross → void → heal on an unrelated issue with its own threshold.
test('generality: non-seed issue with a different label and bound runs the full lifecycle', async () => {
  const site = makeSite();
  const backend = makeAppPropertiesBackend();
  const { service } = installation(site, backend);
  site.issues.set('OPS-42', { key: 'OPS-42', fields: {
    summary: 'Ops spend approval', status: { name: 'Approved' },
    labels: [], issuelinks: [], subtasks: [] } });
  const page = (amount) => ({ id: '777', title: 'Spend rules', version: 1,
    html: `<h2>Spend rules</h2><p>spend ceiling is $${amount} per order.</p>` });
  site.pages.set('777', page(120));
  site.remoteLinks.set('OPS-42', [{ relationship: 'specification',
    object: { url: 'https://demo.atlassian.net/wiki/pages/viewpage.action?pageId=777',
              title: 'Spend rules' } }]);
  const proposal = { id: 'g1', type: 'evidence-anchor',
    statement: 'spend ceiling <= 250 (in confluence:777#spend-rules)',
    binding: { anchorId: 'confluence:777#spend-rules', mode: 'extract-threshold',
      pattern: 'spend ceiling[^0-9$]{0,24}\\$?([0-9][0-9,]*)',
      op: '<=', value: 250, label: 'spend ceiling' } };
  const bound = await service.bindPremises({ issueKey: 'OPS-42',
    mode: 'confirm', proposals: [proposal], selectedIds: ['g1'] }, approver);
  assert.equal(bound.verdict, 'valid', JSON.stringify(bound)); // 120 ≤ 250
  assert.equal(bound.premises[0].holds, true);
  site.pages.set('777', page(300));
  const crossed = await service.getVerdict({ issueKey: 'OPS-42' }, approver);
  assert.equal(crossed.verdict, 'void');
  assert.match(crossed.premises[0].detail, /300/);
  site.pages.set('777', page(200));
  const healed = await service.getVerdict({ issueKey: 'OPS-42' }, approver);
  assert.equal(healed.verdict, 'valid');
  assert.deepEqual(healed.auditChain.map((e) => e.event),
    ['capture', 'voided', 'healed']);
});

// --- T9 (service parts): seed failure states ------------------------------------

test('T9: an unreadable seed marker is unknown, not absent — nothing is created', async () => {
  const site = makeSite();
  const backend = makeAppPropertiesBackend();
  backend.getStatus = 500;                       // every store read fails
  const { service } = installation(site, backend);
  const r = await service.seedDemo({}, approver);
  assert.equal(r.seeded, false);
  assert.equal(r.stage, 'seed-state-unknown');
  assert.equal(site.issues.size, 0);
  assert.equal(site.pages.size, 0);
});

test('T9: a failed approval write after creation rolls the artifacts back', async () => {
  const site = makeSite();
  const backend = makeAppPropertiesBackend();
  const realStore = backend.store();
  const failingStore = {
    ...realStore,
    async set(key, value) {
      if (key.startsWith('approval:')) throw new Error('store write exploded');
      return realStore.set(key, value);
    },
  };
  const { service } = installation(site, backend, { store: failingStore });
  const r = await service.seedDemo({}, approver);
  assert.equal(r.seeded, false);
  assert.equal(r.stage, 'store-seed-approval');
  assert.equal(site.issues.size, 0, 'orphan issues left behind');
  assert.equal(site.pages.size, 0, 'orphan page left behind');
});
