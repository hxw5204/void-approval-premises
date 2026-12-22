// Regression tests for CG-47 (2026-12-17 live finding, corrected root
// cause of CG-46): Forge hosted storage (KVS) is partitioned per product
// installation. The panel and the issue trigger run in the Jira
// installation, the Confluence page trigger in the Confluence
// installation, and the two KVS namespaces cannot see each other — the
// page trigger read registry:0 while the issue trigger routed. Shared
// state therefore lives in Forge App Properties (site-scoped, reached
// by both installations via asApp requestJira); KVS is only the legacy
// migration source.
//
// The cross-installation tests model that exactly: ONE app-properties
// backend, TWO services (A = Jira installation, B = Confluence
// installation), each with its OWN legacy KVS double. The fake
// Atlassian site is the same trimmed wiring fake as cg5-fixes.test.js
// (copied, not imported: test files stay standalone).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAtlassianClient } from '../src/atlassian.js';
import { createService, createMemoryStore, createAppPropertiesStore,
         encodePropertyKey, decodePropertyKey, StoreError,
         StoreValueTooLargeError, APP_PROPERTY_MAX_CHARS } from '../src/index.js';
import { verifyAuditChain } from '../src/engine/index.js';
import { SPEC_V1 } from '../src/demo-scenario.js';

const res = (status, body) => ({ ok: status >= 200 && status < 300,
  status, json: async () => body });
const clone = (x) => JSON.parse(JSON.stringify(x));

// --- fake Atlassian site (trimmed wiring fake) --------------------------------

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

const specHtml = (text = SPEC_V1, extra = '') => '<h2>Refund policy</h2>'
  + text.split('\n').map((l) => `<p>${l}</p>`).join('') + extra;
const FALSIFIED = SPEC_V1.replace('$500', '$5,000');
const approver = { accountId: 'user:approver' };
const count = (approval, event) =>
  approval.auditChain.filter((e) => e.event === event).length;

// --- fake Forge App Properties backend ----------------------------------------
// One Map per SITE, shared by every installation of the app. Enforces
// what the real endpoint enforces or may enforce: values over 32,768
// chars are refused, and a property key outside [a-zA-Z0-9._-] (so any
// raw ':') is a 400 — if the store ever sent a logical key unencoded,
// every write here would fail.
// CG-48: GET returns `value` as a JSON STRING (the raw PUT body), the
// shape the live endpoint actually sends. The first version of this
// fake returned the parsed object, so 131 tests passed while v5.0.0
// live reads were blind. The fake must mimic the real shape; dual
// object-shape compatibility is covered by one explicit unit test.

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
      // CG-48: real endpoint hands the value back as a JSON string.
      return res(200, { key, value: backend.map.get(key) });
    }
    if (method === 'PUT') {
      if (init.headers?.['Content-Type'] !== 'application/json') {
        return res(415, { errorMessages: ['content type'] });
      }
      if (typeof init.body !== 'string' || init.body.length > 32768) {
        return res(400, { errorMessages: ['value too large'] });
      }
      JSON.parse(init.body);   // malformed JSON would throw, failing the test
      const existed = backend.map.has(key);
      backend.map.set(key, init.body);
      return res(existed ? 200 : 201, {});
    }
    if (method === 'DELETE') {
      return backend.map.delete(key) ? res(204, {}) : res(404, {});
    }
    return res(405, {});
  };
  // Test-side access by LOGICAL key, straight at the backend.
  backend.read = (key) => {
    const raw = backend.map.get(encodePropertyKey(key));
    return raw === undefined ? null : JSON.parse(raw);
  };
  backend.rawLength = (key) => backend.map.get(encodePropertyKey(key))?.length ?? 0;
  backend.place = (key, value) =>          // bypasses the cap on purpose
    backend.map.set(encodePropertyKey(key), JSON.stringify(value));
  backend.store = () => createAppPropertiesStore({ requestJira: backend.requestJira });
  return backend;
}

const canBrowse = { probeIssue: async () => ({ ok: true, status: 200 }),
                    probeProject: async () => ({ ok: true, status: 200 }) };

// One installation of the app: its own service + its own legacy KVS,
// on the site-wide shared backend.
function installation(site, backend, extra = {}) {
  const legacy = createMemoryStore();
  const lines = [];
  const service = createService({
    client: createAtlassianClient(site.transport), userClient: canBrowse,
    store: backend.store(), legacyStore: legacy,
    now: () => '2026-12-20T09:00:00Z',
    log: (evt, fields) => lines.push({ evt, ...fields }), ...extra });
  return { service, legacy, lines };
}

// --- (a) key encoding ---------------------------------------------------------

test('CG-47: property-key encoding is reversible and stays in [a-zA-Z0-9._-]', () => {
  const keys = ['approval:CLSD-9', 'index:page:3702785', 'seed:demo',
    'index:approvals', 'index:project:PAY', 'index:page:123:PAY-142',
    'under_score', 'dot.ted', 'a__b', '_5F', 'approval:ÜBER-1',
    'approval:项目-7', 'emoji:🚀', 'sp ace/slash%pct', ''];
  for (const key of keys) {
    const enc = encodePropertyKey(key);
    assert.match(enc, /^[a-zA-Z0-9._-]+$/, `${key} -> ${enc}`);
    assert.ok(enc.startsWith('void.'), enc);
    assert.ok(!enc.includes(':'), enc);
    assert.equal(decodePropertyKey(enc), key, `${key} -> ${enc}`);
  }
  // Distinct logical keys never collide.
  assert.equal(new Set(keys.map(encodePropertyKey)).size, keys.length);
  assert.equal(encodePropertyKey('approval:CLSD-9'), 'void.approval_3ACLSD-9');
  assert.equal(encodePropertyKey('a_b.c'), 'void.a__b_2Ec');
  // Keys this encoder could not have produced decode to null, not junk.
  for (const foreign of ['other.key', 'void.bad_Zz', 'void.trunc_3', 'void.a:b',
                         'void._3a', null, undefined]) {
    assert.equal(decodePropertyKey(foreign), null, String(foreign));
  }
});

// --- (b) app-properties store unit --------------------------------------------

test('CG-47/CG-48: store get — 404 is null, string and object values both parse, any other failure throws StoreError, never null', async () => {
  const calls = [];
  const lines = [];
  let reply = () => res(404, {});
  const store = createAppPropertiesStore({
    log: (evt, fields) => lines.push({ evt, ...fields }),
    requestJira: async (routeObj, init = {}) => {
      calls.push({ url: routeObj.value_, method: init.method ?? 'GET' });
      return reply();
    } });
  assert.equal(store.kind(), 'app-properties');
  assert.equal(await store.get('approval:PAY-1'), null);
  assert.deepEqual(calls, [{ url: `${PROPS}/void.approval_3APAY-1`, method: 'GET' }]);

  // Object-shaped value (docs shape): still accepted, no diagnostic.
  reply = () => res(200, { key: 'void.approval_3APAY-1', value: { issueKey: 'PAY-1' } });
  assert.deepEqual(await store.get('approval:PAY-1'), { issueKey: 'PAY-1' });
  assert.deepEqual(lines, []);

  // CG-48: string-shaped value (live shape) parses, and says so in logs.
  reply = () => res(200, { key: 'void.approval_3APAY-1',
                           value: '{"issueKey":"PAY-1"}' });
  assert.deepEqual(await store.get('approval:PAY-1'), { issueKey: 'PAY-1' });
  assert.deepEqual(lines, [{ evt: 'store.value-string', key: 'approval:PAY-1' }]);

  // Scalar values round-trip through the string shape too.
  reply = () => res(200, { key: 'void.seed_3Ademo', value: '1' });
  assert.equal(await store.get('seed:demo'), 1);

  // An unparseable string value is a typed StoreError, never silent null.
  reply = () => res(200, { key: 'void.approval_3APAY-1', value: 'not json{' });
  await assert.rejects(store.get('approval:PAY-1'), (e) =>
    e instanceof StoreError && e.status === 200 && e.op === 'get'
      && e.key === 'approval:PAY-1' && /unparseable string/.test(e.message));

  for (const status of [500, 503, 429, 401, 403]) {
    reply = () => res(status, {});
    await assert.rejects(store.get('approval:PAY-1'), (e) =>
      e instanceof StoreError && e.status === status && e.code === 'STORE_ERROR'
        && e.op === 'get' && e.key === 'approval:PAY-1');
  }
  // Transport itself throwing (network / no Forge runtime) is typed too.
  reply = () => { throw new Error('socket hang up'); };
  await assert.rejects(store.get('approval:PAY-1'), (e) =>
    e instanceof StoreError && e.status === null && /socket hang up/.test(e.message));
});

test('CG-47: store set — oversized value is a typed error and no PUT is issued', async () => {
  const calls = [];
  let status = 201;
  const store = createAppPropertiesStore({ requestJira: async (routeObj, init = {}) => {
    calls.push({ url: routeObj.value_, ...init });
    return res(status, {});
  } });
  assert.equal(APP_PROPERTY_MAX_CHARS, 32768);
  await assert.rejects(store.set('approval:PAY-1', 'x'.repeat(32768)), (e) =>
    e instanceof StoreValueTooLargeError && e instanceof StoreError
      && e.code === 'STORE_VALUE_TOO_LARGE' && e.chars === 32770
      && e.key === 'approval:PAY-1');
  assert.equal(calls.length, 0, 'no request may be issued for an oversized value');

  // Exactly at the cap is fine: 32,766 chars + two quotes.
  await store.set('approval:PAY-1', 'x'.repeat(32766));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].body.length, 32768);
  assert.equal(calls[0].headers['Content-Type'], 'application/json');
  assert.equal(calls[0].url, `${PROPS}/void.approval_3APAY-1`);

  // Scalar registry marker serializes as plain JSON.
  await store.set('index:page:123:PAY-1', 1);
  assert.equal(calls[1].body, '1');

  status = 500;
  await assert.rejects(store.set('seed:demo', { a: 1 }), (e) =>
    e instanceof StoreError && e.status === 500 && e.op === 'set');
  await assert.rejects(store.set('seed:demo', undefined), StoreError);
});

test('CG-47: store delete — 404 is success, other failures throw', async () => {
  let status = 204;
  const calls = [];
  const store = createAppPropertiesStore({ requestJira: async (routeObj, init = {}) => {
    calls.push(`${init.method} ${routeObj.value_}`);
    return res(status, {});
  } });
  await store.delete('seed:demo');
  status = 404;
  await store.delete('seed:demo');
  assert.deepEqual(calls, [`DELETE ${PROPS}/void.seed_3Ademo`,
                           `DELETE ${PROPS}/void.seed_3Ademo`]);
  status = 500;
  await assert.rejects(store.delete('seed:demo'), (e) =>
    e instanceof StoreError && e.status === 500 && e.op === 'delete');
});

test('CG-47: store list — decodes keys, filters by logical prefix, skips foreign keys', async () => {
  const backend = makeAppPropertiesBackend();
  const store = backend.store();
  await store.set('index:page:1', { issueKeys: ['PAY-1'] });
  await store.set('index:page:2', { issueKeys: ['PAY-2'] });
  await store.set('approval:PAY-1', { issueKey: 'PAY-1' });
  backend.map.set('someone.elses-key', '"x"');     // not ours: no void. prefix
  const listed = await store.list('index:page:');
  assert.deepEqual(listed.map((e) => e.key).sort(), ['index:page:1', 'index:page:2']);
  assert.deepEqual(listed.find((e) => e.key === 'index:page:2').value,
                   { issueKeys: ['PAY-2'] });
  assert.equal(listed.truncated, undefined);
  assert.equal((await store.list('')).length, 3);
  assert.deepEqual(await store.list('nothing:'), []);

  // More than 100 matches: capped, and it says so.
  for (let i = 0; i < 105; i++) await store.set(`bulk:${i}`, i);
  const bulk = await store.list('bulk:');
  assert.equal(bulk.length, 100);
  assert.equal(bulk.truncated, true);

  backend.map.clear();
  const failing = createAppPropertiesStore({ requestJira: async () => res(500, {}) });
  await assert.rejects(failing.list('index:'), (e) =>
    e instanceof StoreError && e.status === 500 && e.op === 'list');
});

// --- (c) cross-installation routing -------------------------------------------

test('CG-47: Confluence-installation page trigger routes what the Jira installation stored — void and heal exactly once, no panel read', async () => {
  const site = makeSite();
  const backend = makeAppPropertiesBackend();
  const A = installation(site, backend);   // Jira installation: panel, issue trigger
  const B = installation(site, backend);   // Confluence installation: page trigger

  const seeded = await A.service.seedDemo({}, approver);
  assert.equal(seeded.seeded, true, JSON.stringify(seeded));
  const { issueKey, pageId } = seeded.created;
  const projectKey = issueKey.split('-')[0];
  const key = `approval:${issueKey}`;
  // Everything shared went to the shared backend, nothing to either KVS.
  assert.deepEqual(await A.legacy.list(''), []);
  assert.deepEqual(await B.legacy.list(''), []);
  for (const prop of backend.map.keys()) assert.match(prop, /^[a-zA-Z0-9._-]+$/);
  assert.equal(backend.read(key).verdict, 'valid');
  assert.ok(backend.read(`index:page:${pageId}`).issueKeys.includes(issueKey));
  assert.ok(backend.read('seed:demo').seeded);
  const chainAtSeed = backend.read(key).auditChain.length;

  // Spec falsified; the page event arrives in the OTHER installation.
  site.pages.get(String(pageId)).html = specHtml(FALSIFIED);
  const t = await B.service.onPageUpdated(
    { eventType: 'avi:confluence:updated:page', content: { id: String(pageId) } });
  assert.deepEqual(t.results, [{ issueKey, verdict: 'void', event: 'voided' }]);
  const routed = B.lines.filter((l) => l.evt === 'trigger.page').at(-1);
  assert.equal(routed.routing, 'reevaluate');
  assert.equal(routed.routed, 1);
  let stored = backend.read(key);
  assert.equal(stored.verdict, 'void');
  assert.equal(stored.auditChain.length, chainAtSeed + 1);
  assert.equal(count(stored, 'voided'), 1);

  // Both read surfaces of B agree while void.
  const listed = await B.service.listVoidedApprovals({ projectKey });
  assert.deepEqual(listed.voided.map((x) => x.issueKey), [issueKey]);
  const checked = await B.service.checkApprovalValidity({ issueKey });
  assert.equal(checked.verdict, 'void');
  assert.equal(checked.auditChainValid, true);

  // Duplicate event: still exactly one void entry.
  const t2 = await B.service.onPageUpdated({ content: { id: String(pageId) } });
  assert.deepEqual(t2.results, [{ issueKey, verdict: 'void', event: 'still-void' }]);
  assert.equal(count(backend.read(key), 'voided'), 1);

  // Heal, again through B alone.
  site.pages.get(String(pageId)).html = specHtml();
  const t3 = await B.service.onPageUpdated({ content: { id: String(pageId) } });
  assert.deepEqual(t3.results, [{ issueKey, verdict: 'valid', event: 'healed' }]);
  const t4 = await B.service.onPageUpdated({ content: { id: String(pageId) } });
  assert.deepEqual(t4.results, [{ issueKey, verdict: 'valid', event: 'still-valid' }]);
  stored = backend.read(key);
  assert.equal(stored.verdict, 'valid');
  assert.equal(stored.auditChain.length, chainAtSeed + 2);
  assert.equal(count(stored, 'voided'), 1);
  assert.equal(count(stored, 'healed'), 1);
  assert.equal(verifyAuditChain(stored), true);
  assert.deepEqual((await B.service.listVoidedApprovals({ projectKey })).voided, []);

  // A sees the very record B wrote; KVS on both sides is still empty,
  // and no key ever reached the backend unencoded (it would have 400'd).
  assert.deepEqual(await A.service._getApproval(issueKey), stored);
  assert.deepEqual(await A.legacy.list(''), []);
  assert.deepEqual(await B.legacy.list(''), []);
  assert.equal([...A.lines, ...B.lines]
    .filter((l) => l.evt.startsWith('store.')).length, 0);
});

// --- (d) legacy KVS -> shared migration ---------------------------------------

test('CG-47: a pre-migration record in the Jira installation KVS migrates on one panel read, then the Confluence trigger routes it', async () => {
  const site = makeSite();
  const backend = makeAppPropertiesBackend();
  const A = installation(site, backend);
  const B = installation(site, backend);

  // Pre-CG-47 live state: seeded by a service whose store IS the Jira
  // installation's KVS. The shared backend has never been written.
  const pre = createService({ client: createAtlassianClient(site.transport),
    store: A.legacy, now: () => '2026-12-19T09:00:00Z', log: () => {} });
  const seeded = await pre.seedDemo({}, approver);
  assert.equal(seeded.seeded, true, JSON.stringify(seeded));
  const { issueKey, pageId, scopeIssueKeys } = seeded.created;
  const key = `approval:${issueKey}`;
  const legacyRecord = clone(await A.legacy.get(key));
  const chainAtSeed = legacyRecord.auditChain.length;
  assert.equal(backend.map.size, 0);

  // The live symptom, reproduced: B sees nothing at all.
  const t0 = await B.service.onPageUpdated({ content: { id: String(pageId) } });
  assert.equal(t0.skipped, true);
  assert.equal(B.lines.filter((l) => l.evt === 'trigger.page.scan').at(-1).registry, 0);
  assert.equal(backend.read(key), null);

  // One panel read in the Jira installation migrates and registers.
  const v = await A.service.getVerdict({ issueKey });
  assert.equal(v.verdict, 'valid');
  assert.equal(v.auditChainValid, true);
  assert.deepEqual(A.lines.filter((l) => l.evt === 'store.migrated'), [
    { evt: 'store.migrated', key }]);
  assert.deepEqual(backend.read(key), legacyRecord);
  assert.ok(backend.read('index:approvals').issueKeys.includes(issueKey));
  assert.ok(backend.read(`index:page:${pageId}`).issueKeys.includes(issueKey));

  // seed:demo migrates on the cold-start path: the panel on another
  // issue shows the seeded demo, not a second first-run seed offer.
  const issuesBefore = site.issues.size;
  const cold = await A.service.getVerdict({ issueKey: scopeIssueKeys[0] });
  assert.equal(cold.verdict, 'unbound');
  assert.equal(cold.firstRun, false);
  assert.equal(cold.seededDemo.issueKey, issueKey);
  assert.equal(backend.read('seed:demo').created.issueKey, issueKey);
  assert.ok(A.lines.some((l) => l.evt === 'store.migrated' && l.key === 'seed:demo'));
  const again = await A.service.seedDemo({}, approver);
  assert.equal(again.alreadySeeded, true);
  assert.equal(again.created.issueKey, issueKey);
  assert.equal(site.issues.size, issuesBefore, 'no second demo may be created');
  // A second read migrates nothing further.
  await A.service.getVerdict({ issueKey });
  assert.equal(A.lines.filter((l) => l.evt === 'store.migrated').length, 2);

  // Now the Confluence installation (its own KVS empty) routes.
  site.pages.get(String(pageId)).html = specHtml(FALSIFIED);
  const t = await B.service.onPageUpdated({ content: { id: String(pageId) } });
  assert.deepEqual(t.results, [{ issueKey, verdict: 'void', event: 'voided' }]);
  await B.service.onPageUpdated({ content: { id: String(pageId) } });
  const stored = backend.read(key);
  assert.equal(stored.auditChain.length, chainAtSeed + 1);
  assert.equal(count(stored, 'voided'), 1);
  assert.equal(verifyAuditChain(stored), true);
  // Legacy is a read-only migration source: never written after the move.
  assert.deepEqual(await A.legacy.get(key), legacyRecord);
  assert.deepEqual(await B.legacy.list(''), []);
});

test('CG-47: a legacy record too large to migrate is served unwritten and logged, never truncated', async () => {
  const site = makeSite();
  const backend = makeAppPropertiesBackend();
  const A = installation(site, backend);
  const pre = createService({ client: createAtlassianClient(site.transport),
    store: createMemoryStore(), now: () => '2026-12-19T09:00:00Z', log: () => {} });
  const seeded = await pre.seedDemo({}, approver);
  const { issueKey } = seeded.created;
  const key = `approval:${issueKey}`;
  const big = clone(await pre._getApproval(issueKey));
  big.confirmation.declined = Array.from({ length: 400 }, (_, i) => (
    { id: `d${i}`, statement: 'declined proposal padding '.repeat(4) }));
  assert.ok(JSON.stringify({ ...big, lastSnapshot: null }).length > APP_PROPERTY_MAX_CHARS);
  await A.legacy.set(key, big);

  const v = await A.service.getVerdict({ issueKey });
  assert.equal(v.verdict, 'valid');
  assert.equal(v.auditChain.length, big.auditChain.length);
  const oversized = A.lines.filter((l) => l.evt === 'store.migrate-oversized');
  assert.equal(oversized.length >= 1, true);
  assert.equal(oversized[0].key, key);
  assert.ok(oversized[0].chars > APP_PROPERTY_MAX_CHARS);
  assert.equal(backend.read(key), null, 'nothing partial may be written');
  assert.equal(A.lines.some((l) => l.evt === 'store.migrated'), false);
  assert.deepEqual(await A.legacy.get(key), big);
});

// --- (e) value cap ------------------------------------------------------------

test('CG-47: a huge evidence snapshot is stripped, the verdict and audit entry still persist under the cap', async () => {
  const site = makeSite();
  const backend = makeAppPropertiesBackend();
  const A = installation(site, backend);
  const seeded = await A.service.seedDemo({}, approver);
  const { issueKey, pageId } = seeded.created;
  const key = `approval:${issueKey}`;
  // A normal-sized snapshot is kept.
  const atSeed = backend.read(key);
  assert.ok(atSeed.lastSnapshot?.evidence, 'small snapshot must be kept');
  const chainAtSeed = atSeed.auditChain.length;

  // The spec page grows past the cap; the premise still holds.
  const filler = `<p>${'lorem ipsum dolor sit amet '.repeat(1600)}</p>`;
  assert.ok(filler.length > 40_000);
  site.pages.get(String(pageId)).html = specHtml(SPEC_V1, filler);
  const r = await A.service.reevaluate({ issueKey });
  assert.equal(r.event, 'still-valid');
  let stored = backend.read(key);
  // Re-contracted under Dot R2 A3 (was: snapshot stripped to null by
  // the still-valid write). A no-transition evaluation now writes
  // nothing at all, so the stored snapshot is still the seed-time
  // one and the record is byte-identical: the cap is safe because
  // the record never grows, not because a write stripped it. The
  // huge page itself is kept only as a size-guarded observation
  // under its own non-authoritative key.
  assert.deepEqual(stored.lastSnapshot, atSeed.lastSnapshot);
  assert.equal(stored.verdict, 'valid');
  assert.ok(backend.rawLength(key) <= APP_PROPERTY_MAX_CHARS);

  // Falsified on the same huge page: the void lands, exactly once.
  site.pages.get(String(pageId)).html = specHtml(FALSIFIED, filler);
  const r2 = await A.service.onPageUpdated({ content: { id: String(pageId) } });
  assert.deepEqual(r2.results, [{ issueKey, verdict: 'void', event: 'voided' }]);
  stored = backend.read(key);
  assert.equal(stored.lastSnapshot, null);
  assert.equal(stored.verdict, 'void');
  assert.equal(stored.premises.length, atSeed.premises.length);
  assert.deepEqual(stored.premises, atSeed.premises);
  assert.equal(stored.auditChain.length, chainAtSeed + 1);
  assert.equal(count(stored, 'voided'), 1);
  assert.equal(verifyAuditChain(stored), true);
  assert.ok(backend.rawLength(key) <= APP_PROPERTY_MAX_CHARS);
  assert.equal(A.lines.some((l) => l.evt === 'store.record-oversized'), false);

  // Back to a small page: the snapshot is kept again.
  site.pages.get(String(pageId)).html = specHtml();
  const r3 = await A.service.reevaluate({ issueKey });
  assert.equal(r3.event, 'healed');
  assert.ok(backend.read(key).lastSnapshot?.evidence);
});

test('CG-47: a record over the cap even without its snapshot is refused with a typed error; the stored record is untouched', async () => {
  const site = makeSite();
  const backend = makeAppPropertiesBackend();
  const A = installation(site, backend);
  const seeded = await A.service.seedDemo({}, approver);
  const { issueKey, pageId } = seeded.created;
  const key = `approval:${issueKey}`;
  // Hand-placed pathological record (the backend double is written
  // directly, bypassing the cap): signed content alone exceeds 32,768.
  const big = backend.read(key);
  big.confirmation.declined = Array.from({ length: 400 }, (_, i) => (
    { id: `d${i}`, statement: 'declined proposal padding '.repeat(4) }));
  assert.ok(JSON.stringify({ ...big, lastSnapshot: null }).length > APP_PROPERTY_MAX_CHARS);
  backend.place(key, big);

  site.pages.get(String(pageId)).html = specHtml(FALSIFIED);
  const typed = (e) => e instanceof StoreValueTooLargeError
    && e.code === 'STORE_VALUE_TOO_LARGE' && e.key === key
    && e.chars > APP_PROPERTY_MAX_CHARS;
  await assert.rejects(A.service.reevaluate({ issueKey }), typed);
  await assert.rejects(
    A.service.onPageUpdated({ content: { id: String(pageId) } }), typed);
  // Not silent success, not a truncated write: the record is exactly
  // what it was, audit chain included.
  assert.deepEqual(backend.read(key), big);
  assert.equal(backend.read(key).verdict, 'valid');
  assert.equal(verifyAuditChain(backend.read(key)), true);
  const logged = A.lines.filter((l) => l.evt === 'store.record-oversized');
  assert.equal(logged.length, 2);
  assert.equal(logged[0].issueKey, issueKey);
  assert.ok(logged[0].chars > APP_PROPERTY_MAX_CHARS);
  assert.equal(backend.calls.filter((c) =>
    c === `PUT ${PROPS}/${encodePropertyKey(key)}`).length, 1,
    'only the seed write may have reached the backend');
});

// --- (f) store-failure honesty ------------------------------------------------

test('CG-47: a failing shared store never masquerades as "unbound"', async () => {
  const site = makeSite();
  const backend = makeAppPropertiesBackend();
  const A = installation(site, backend);
  const B = installation(site, backend);
  const seeded = await A.service.seedDemo({}, approver);
  const { issueKey, pageId } = seeded.created;
  const before = backend.read(`approval:${issueKey}`);

  backend.getStatus = 500;
  const storeDown = (e) => e instanceof StoreError && e.status === 500
    && e.code === 'STORE_ERROR';
  await assert.rejects(A.service.getVerdict({ issueKey }), storeDown);
  await assert.rejects(A.service.handler({ payload: { op: 'getVerdict' },
    context: { extension: { issue: { key: issueKey } } } }), storeDown);
  await assert.rejects(A.service.checkApprovalValidity({ issueKey }), storeDown);
  await assert.rejects(B.service.checkApprovalValidity({ issueKey }), storeDown);
  await assert.rejects(A.service.reevaluate({ issueKey }), storeDown);
  await assert.rejects(A.service.onIssueUpdated({ issue: { key: issueKey } }), storeDown);
  await assert.rejects(
    B.service.onPageUpdated({ content: { id: String(pageId) } }), storeDown);
  await assert.rejects(B.service.listVoidedApprovals(
    { projectKey: issueKey.split('-')[0] }), storeDown);
  // A failed read is not a miss: no legacy fallback, no migration, no
  // write of any kind while the shared store is down.
  assert.equal([...A.lines, ...B.lines]
    .some((l) => l.evt.startsWith('store.migrat')), false);
  assert.equal([...A.lines, ...B.lines]
    .some((l) => l.routing === 'skipped:unbound'
      || l.routing === 'skipped:no-bound-approvals'), false);

  backend.getStatus = null;
  assert.deepEqual(backend.read(`approval:${issueKey}`), before);
  assert.equal((await A.service.getVerdict({ issueKey })).verdict, 'valid');
});
