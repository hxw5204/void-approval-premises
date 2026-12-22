// Regression tests for the third hostile-audit wave:
// CG-29 (seed cross-identity probe + post-create rollback),
// CG-30 (unreachable voids persist true reasons, never a fabricated diff),
// CG-31 (reevaluate compare-and-set: no lost audit events),
// CG-32 (audit chain verification surfaced in the verdict payload),
// CG-33 (KVS probe failure is not latched; degradation is logged),
// CG-34 (updated / Rank bookkeeping fields never pollute snapshots),
// CG-35 (store list truncation is surfaced, never silent).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAtlassianClient } from '../src/atlassian.js';
import { createService, createMemoryStore, createKvsStore } from '../src/index.js';
import { verifyAuditChain, unattestedChanges } from '../src/engine/engine.js';
import { SPEC_V1 } from '../src/demo-scenario.js';

const res = (status, body) => ({ ok: status >= 200 && status < 300,
  status, json: async () => body });
const clone = (x) => JSON.parse(JSON.stringify(x));

// --- fake Atlassian site (trimmed wiring fake, with failure knobs) ---------

function makeSite() {
  const site = {
    calls: [],
    projects: [{ key: 'PAY' }],
    spaces: [{ id: '42', key: 'ENG', type: 'global' }],
    fieldMeta: [
      { id: 'customfield_10010', name: 'Budget' },
      { id: 'customfield_10011', name: 'Refund cap' },
      { id: 'customfield_10099', name: 'Rank' },
    ],
    issues: new Map(),
    pages: new Map(),
    remoteLinks: new Map(),
    nextIssue: 1,
    nextPage: 1000,
    pageStatus: 200,       // knob: Confluence page GET status
    issueGone: new Set(),  // knob: issue keys that 404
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
        const key = decodeURIComponent(m[1]);
        const issue = site.issues.get(key);
        if (!issue || site.issueGone.has(key)) {
          return res(404, { errorMessages: ['not found'] });
        }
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
        if (site.pageStatus !== 200) return res(site.pageStatus, { errors: [{ title: 'boom' }] });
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

const specHtml = (text = SPEC_V1) => '<h2>Refund policy</h2>'
  + text.split('\n').map((l) => `<p>${l}</p>`).join('');

function demoSite() {
  const site = makeSite();
  site.nextIssue = 200;
  for (const key of ['PAY-1', 'PAY-2', 'PAY-3']) {
    site.issues.set(key, { key, fields: { summary: key, labels: [],
      status: { name: 'Done' }, issuelinks: [], subtasks: [] } });
  }
  site.issues.set('PAY-142', { key: 'PAY-142', fields: {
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
  site.pages.set('123', { id: '123', title: 'Payments checkout v2 — spec',
    html: specHtml(), version: 3 });
  site.remoteLinks.set('PAY-142', [{ relationship: 'specification',
    object: { url: 'https://demo.atlassian.net/wiki/pages/viewpage.action?pageId=123',
              title: 'Payments checkout v2 — spec' } }]);
  return site;
}

const approver = { accountId: 'user:approver' };

async function bindAll(service, issueKey = 'PAY-142') {
  const proposed = await service.bindPremises({ issueKey, mode: 'propose' });
  assert.ok(proposed.proposals.length >= 3, JSON.stringify(proposed));
  const bound = await service.bindPremises({ issueKey, mode: 'confirm',
    selectedIds: proposed.proposals.map((p) => p.id) }, approver);
  assert.equal(bound.verdict, 'valid', JSON.stringify(bound));
  return bound;
}

// --- CG-29 -------------------------------------------------------------------

test('CG-29: seed probes the verifying identity before creating anything', async () => {
  const site = makeSite();
  // The app identity cannot browse PAY on this site.
  const appTransport = {
    ...site.transport,
    async requestJira(routeObj, init = {}) {
      if ((init.method ?? 'GET') === 'GET'
          && /^\/rest\/api\/3\/project\/PAY$/.test(routeObj.value_)) {
        return res(404, { errorMessages: ['no project'] });
      }
      return site.transport.requestJira(routeObj, init);
    },
  };
  const service = createService({
    client: createAtlassianClient(appTransport),
    seedClient: createAtlassianClient(site.transport),
    store: createMemoryStore(), now: () => '2026-12-20T09:00:00Z' });
  const r = await service.seedDemo({ issueKey: 'PAY-142' }, approver);
  assert.equal(r.seeded, false);
  assert.equal(r.stage, 'probe-project');
  assert.equal(site.issues.size, 0, 'nothing may be created before the probe passes');
  assert.equal(site.pages.size, 0);
});

test('CG-29: verify-stage failure after creation rolls the artifacts back', async () => {
  const site = makeSite();
  // The app identity reads every seeded issue as gone (verify fails
  // unreachable); creation happens as the user, who sees the real site.
  const appTransport = {
    ...site.transport,
    async requestJira(routeObj, init = {}) {
      const m = /^\/rest\/api\/3\/issue\/(PAY-\d+)\?/.exec(routeObj.value_);
      if ((init.method ?? 'GET') === 'GET' && m && site.issues.has(m[1])) {
        return res(404, { errorMessages: ['not found'] });
      }
      return site.transport.requestJira(routeObj, init);
    },
  };
  const service = createService({
    client: createAtlassianClient(appTransport),
    seedClient: createAtlassianClient(site.transport),
    store: createMemoryStore(), now: () => '2026-12-20T09:00:00Z' });
  const r = await service.seedDemo({ issueKey: 'PAY-142' }, approver);
  assert.equal(r.seeded, false);
  assert.equal(r.stage, 'verify-seed');
  assert.ok(Array.isArray(r.rolledBack) && r.rolledBack.length >= 5,
    JSON.stringify(r));
  assert.equal(site.issues.size, 0, 'seeded issues must be deleted, not orphaned');
  assert.equal(site.pages.size, 0, 'seeded page must be deleted, not orphaned');
});

// --- CG-30 -------------------------------------------------------------------

test('CG-30: unreachable void persists unreachable reasons, never a fabricated diff', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const service = createService({ client: createAtlassianClient(site.transport),
    store, now: () => '2026-12-20T09:00:00Z' });
  await bindAll(service);
  site.issues.delete('PAY-142');
  const r = await service.reevaluate({ issueKey: 'PAY-142' });
  assert.equal(r.verdict, 'void');
  const stored = await store.get('approval:PAY-142');
  assert.equal(stored.verdict, 'void');
  assert.ok(stored.voidReasons.length >= 3);
  for (const reason of stored.voidReasons) {
    assert.equal(reason.unreachable, true, JSON.stringify(reason));
    assert.match(reason.change, /unreachable/);
    assert.doesNotMatch(reason.change, /\{|->/);
  }
  assert.equal(verifyAuditChain(stored), true);
});

// --- CG-31 -------------------------------------------------------------------

function cloningStore() {
  const m = new Map();
  const cp = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  return {
    async get(k) { return cp(m.get(k)) ?? null; },
    async set(k, v) { m.set(k, cp(v)); },
    async delete(k) { m.delete(k); },
    async list(prefix) {
      return [...m.entries()].filter(([k]) => k.startsWith(prefix))
        .map(([key, value]) => ({ key, value: cp(value) }));
    },
  };
}

test('CG-31: concurrent reevaluate cannot lose the other writer\'s audit event', async () => {
  const site = demoSite();
  const inner = cloningStore();
  let armed = false;
  let getCount = 0;
  let fire = null;
  const store = {
    async get(k) {
      if (armed && k === 'approval:PAY-142') {
        getCount++;
        if (getCount === 2 && fire) { const f = fire; fire = null; await f(); }
      }
      return inner.get(k);
    },
    set: (k, v) => inner.set(k, v),
    delete: (k) => inner.delete(k),
    list: (p) => inner.list(p),
  };
  const service = createService({ client: createAtlassianClient(site.transport),
    store, now: () => '2026-12-20T09:00:00Z' });
  await bindAll(service);

  // Writer B lands during writer A's read-modify-write window: a
  // transient page failure appends a check-failed entry (verdict stays
  // valid). Writer A fetched a void-view snapshot (budget falsified)
  // before B landed and must void — on top of B's record, not over it.
  site.issues.get('PAY-142').fields.customfield_10010 = 900;
  fire = async () => {
    // B's own view: budget still 800 (A's falsified snapshot is already
    // fetched and held), but the evidence page fails transiently.
    site.issues.get('PAY-142').fields.customfield_10010 = 800;
    site.pageStatus = 500;
    const b = await service.reevaluate({ issueKey: 'PAY-142' });
    assert.equal(b.event, 'check-failed', JSON.stringify(b));
    site.pageStatus = 200;
    site.issues.get('PAY-142').fields.customfield_10010 = 900;
  };
  armed = true;
  const a = await service.reevaluate({ issueKey: 'PAY-142' });
  assert.equal(a.verdict, 'void', JSON.stringify(a));
  const stored = await inner.get('approval:PAY-142');
  assert.equal(stored.verdict, 'void');
  const events = stored.auditChain.map((e) => e.event);
  assert.ok(events.includes('check-failed'),
    `B's event was lost: ${events.join(',')}`);
  assert.ok(events.includes('voided'), events.join(','));
  assert.equal(verifyAuditChain(stored), true);
});

// --- CG-32 -------------------------------------------------------------------

test('CG-32: verdict payload reports audit chain verification', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const service = createService({ client: createAtlassianClient(site.transport),
    store, now: () => '2026-12-20T09:00:00Z' });
  await bindAll(service);
  const ok = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(ok.auditChainValid, true, JSON.stringify(ok));
  const stored = await store.get('approval:PAY-142');
  stored.auditChain[0].detail = 'forged entry';
  await store.set('approval:PAY-142', stored);
  const bad = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(bad.auditChainValid, false, JSON.stringify(bad));
});

// --- CG-33 -------------------------------------------------------------------

test('CG-33: KVS probe failure degrades loudly and recovers without a latch', async () => {
  let down = true;
  const backing = new Map();
  const fakeKvs = {
    async get(k) {
      if (down) throw new Error('no __forge_fetch__');
      return backing.get(k);
    },
    async set(k, v) {
      if (down) throw new Error('no __forge_fetch__');
      backing.set(k, v);
    },
    async delete(k) { backing.delete(k); },
    query() { throw new Error('query unused in this test'); },
  };
  const errors = [];
  const origError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    const store = createKvsStore(fakeKvs);
    await store.set('approval:PAY-1', { verdict: 'valid' });
    assert.equal(store.kind(), 'memory');
    assert.ok(errors.some((e) => /KVS probe failed/.test(e)),
      'degradation must be logged, not silent');
    down = false;
    await store.set('approval:PAY-2', { verdict: 'void' });
    assert.equal(store.kind(), 'kvs', 'probe must be retried, not latched');
    assert.deepEqual(backing.get('approval:PAY-2'), { verdict: 'void' });
    assert.ok(errors.some((e) => /KVS recovered/.test(e)),
      'recovery must be logged too');
  } finally {
    console.error = origError;
  }
});

// --- CG-34 -------------------------------------------------------------------

test('CG-34: updated / Rank churn never enters the snapshot', async () => {
  const site = makeSite();
  const issue = { key: 'PAY-142', fields: {
    summary: 'x', status: { name: 'Approved' }, labels: [],
    issuelinks: [], subtasks: [],
    updated: '2026-12-20T00:00:00.000Z',
    statuscategorychangedate: '2026-12-19T00:00:00.000Z',
    customfield_10010: 800, customfield_10099: '3',
  } };
  site.issues.set('PAY-142', issue);
  const client = createAtlassianClient(site.transport);
  const snap1 = (await client.fetchSnapshot('PAY-142')).snapshot;
  assert.equal(snap1.fields.budget, 800);
  for (const key of ['updated', 'statuscategorychangedate', 'rank',
                     'customfield_10099']) {
    assert.ok(!(key in snap1.fields), `${key} must be skipped`);
  }
  issue.fields.updated = '2026-12-21T00:00:00.000Z';
  issue.fields.customfield_10099 = '17';
  const snap2 = (await client.fetchSnapshot('PAY-142')).snapshot;
  assert.deepEqual(unattestedChanges({ premises: [] }, snap1, snap2), []);
});

// --- CG-35 -------------------------------------------------------------------
// Enumeration must never truncate silently. Since CG-46 enumeration is
// a single-key registry read (complete by construction); the remaining
// bound is per-invocation fan-out, whose remainder is reported by key.

const stubClient = {
  async fetchSnapshot(issueKey) {
    return { snapshot: { fields: {}, linkedIssues: [], labels: [],
                         links: [], evidence: {} },
             meta: { source: 'live', issueKey, evidencePages: [] } };
  },
  async probeProject() { return { ok: true, status: 200 }; },
  async probeIssue() { return { ok: true, status: 200 }; },
};

test('CG-35: page trigger enumerates the full registry, reports fan-out remainder', async () => {
  const store = createMemoryStore();
  const keys = Array.from({ length: 500 }, (_, i) => `PAY-${1000 + i}`);
  await store.set('index:page:777', { issueKeys: keys });
  const service = createService({ client: stubClient,
    store, now: () => '2026-12-20T09:00:00Z' });
  const r = await service.onPageUpdated({ content: { id: '777' } });
  assert.equal(r.processed, 50);
  assert.equal(r.unprocessed, 450);
  assert.deepEqual(r.unprocessedIssueKeys, keys.slice(50));
  assert.equal(r.indexTruncated, undefined);  // enumeration was complete
});

test('CG-35: listVoided checks every registered approval, no silent prefix', async () => {
  const store = createMemoryStore();
  const keys = Array.from({ length: 120 }, (_, i) => `PAY-${1000 + i}`);
  await store.set('index:project:PAY', { issueKeys: keys });
  await store.set('index:approvals', { issueKeys: keys });
  for (const key of keys) {
    await store.set(`approval:${key}`, { issueKey: key, verdict: 'valid',
      premises: [{ id: 'p1', type: 'field-threshold', statement: 'x',
                   binding: { field: 'Budget', op: '<=', value: 1 } }],
      auditChain: [] });
  }
  const service = createService({ client: stubClient,
    userClient: stubClient, store,
    now: () => '2026-12-20T09:00:00Z' });
  const r = await service.listVoidedApprovals({ projectKey: 'PAY' });
  assert.equal(r.checked.length, 120);
  assert.deepEqual(r.voided, []);
  assert.equal(r.truncated, undefined);
});
