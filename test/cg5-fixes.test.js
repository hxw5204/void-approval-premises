// Regression tests for CG-46 (2026-12-17 live finding): the page
// trigger's diagnostic scan read listed:0/records:0 while the approval
// record existed. CG-46 diagnosed a broken @forge/kvs prefix query;
// that was wrong. Corrected root cause (CG-47): KVS is partitioned per
// product installation, and the scan ran in the Confluence
// installation's empty namespace — see cg6-fixes.test.js. What CG-46
// built still holds and is what these tests guard: enumeration runs on
// single-key registry values read via get() — index:approvals,
// index:project:{key}, index:page:{pageId}, each { issueKeys } — and no
// production path reads via store.list. Every test below runs on a
// store double whose list() always returns [], so any path that still
// enumerated by prefix would see an empty world and fail here.
// The fake Atlassian site is the same trimmed wiring fake as
// cg4-fixes.test.js (copied, not imported: test files stay standalone).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAtlassianClient } from '../src/atlassian.js';
import { createService, createMemoryStore } from '../src/index.js';
import { verifyAuditChain, sha256Hex } from '../src/engine/index.js';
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

const quiet = () => {};
const serviceOn = (site, store = createMemoryStore(), extra = {}) =>
  createService({ client: createAtlassianClient(site.transport), store,
    now: () => '2026-12-20T09:00:00Z', log: quiet, ...extra });
const setCap = (site, text) => {
  site.pages.get('123').html = specHtml(SPEC_V1.replace('$500', text));
};
const count = (approval, event) =>
  approval.auditChain.filter((e) => e.event === event).length;

// The pre-CG-42 append formula, reproduced exactly: hash over
// JSON.stringify({ ...entry, prevHash }) in append order, with entry
// literals written { event, at, actor, detail }.
function legacyChain(entries) {
  const chain = [];
  for (const e of entries) {
    const body = { event: e.event, at: e.at, actor: e.actor, detail: e.detail,
                   prevHash: chain.at(-1)?.hash ?? 'genesis' };
    body.hash = sha256Hex(JSON.stringify(body));
    chain.push(body);
  }
  return chain;
}
// A store round-trip that hands keys back in another order (Forge KVS
// does not promise key order): hash first, everything else reversed.
const shuffled = (entry) => {
  const out = { hash: entry.hash };
  for (const k of Object.keys(entry).filter((k) => k !== 'hash').reverse()) {
    out[k] = entry[k];
  }
  return out;
};
const LEGACY_ENTRIES = [
  { event: 'capture', at: '2026-12-16T10:00:00Z', actor: 'user:a',
    detail: '3 premises confirmed via seed-demo' },
  { event: 'voided', at: '2026-12-16T10:05:00Z', actor: 'user:b',
    detail: 'refund cap <= 1000 (in spec#refund-policy) [500 -> 5000]' },
  { event: 'healed', at: '2026-12-16T10:07:00Z', actor: 'user:b',
    detail: 'premises hold again (rollback); void history retained' },
  { event: 'voided', at: '2026-12-16T10:09:00Z', actor: 'user:b',
    detail: 'refund cap <= 1000 (in spec#refund-policy) [500 -> 5000]' },
  { event: 'healed', at: '2026-12-16T10:11:00Z', actor: 'user:b',
    detail: 'premises hold again (rollback); void history retained' },
];

// --- CG-46 store double ------------------------------------------------------
// get/set work, prefix enumeration returns nothing. Every CG-46 test
// runs on this double; if any production path still enumerated via
// list(), it would see an empty world and these tests would fail.
// (Not a model of live KVS — the live empty scan was CG-47.)
function listBrokenStore(inner = createMemoryStore()) {
  return {
    get: (k) => inner.get(k),
    set: (k, v) => inner.set(k, v),
    delete: (k) => inner.delete(k),
    list: async () => [],
    inner,
  };
}
const registryOf = async (store, key) =>
  (await store.inner.get(key))?.issueKeys ?? [];

test('CG-46: fresh seed routes void and heal by trigger alone, list() broken, no panel read', async () => {
  const site = makeSite();
  const store = listBrokenStore();
  const lines = [];
  const service = serviceOn(site, store,
    { log: (evt, fields) => lines.push({ evt, ...fields }) });
  const seeded = await service.seedDemo({}, approver);
  assert.equal(seeded.seeded, true, JSON.stringify(seeded));
  const { issueKey, pageId } = seeded.created;
  // putApproval registered the approval everywhere enumeration looks.
  assert.ok((await registryOf(store, 'index:approvals')).includes(issueKey));
  assert.ok((await registryOf(store, `index:page:${pageId}`)).includes(issueKey));
  const chainAtSeed = (await store.inner.get(`approval:${issueKey}`))
    .auditChain.length;

  site.pages.get(String(pageId)).html =
    specHtml(SPEC_V1.replace('$500', '$5,000'));
  const t = await service.onPageUpdated(
    { eventType: 'avi:confluence:updated:page', content: { id: String(pageId) } });
  assert.deepEqual(t.results,
    [{ issueKey, verdict: 'void', event: 'voided' }]);
  const page = lines.filter((l) => l.evt === 'trigger.page').at(-1);
  assert.equal(page.routing, 'reevaluate');
  assert.equal(page.routed, 1);
  const re = lines.filter((l) => l.evt === 'reevaluate').at(-1);
  assert.equal(re.origin, 'trigger.page');
  assert.equal(re.appended, 1);
  let after = await store.inner.get(`approval:${issueKey}`);
  assert.equal(after.auditChain.length, chainAtSeed + 1);
  assert.equal(count(after, 'voided'), 1);

  // Repeat trigger: still exactly one void entry.
  const t2 = await service.onPageUpdated({ content: { id: String(pageId) } });
  assert.deepEqual(t2.results,
    [{ issueKey, verdict: 'void', event: 'still-void' }]);
  after = await store.inner.get(`approval:${issueKey}`);
  assert.equal(after.auditChain.length, chainAtSeed + 1);

  // Heal also routes by trigger alone, exactly once. No getVerdict
  // (panel read) anywhere in this test.
  site.pages.get(String(pageId)).html = specHtml();
  const t3 = await service.onPageUpdated({ content: { id: String(pageId) } });
  assert.deepEqual(t3.results,
    [{ issueKey, verdict: 'valid', event: 'healed' }]);
  after = await store.inner.get(`approval:${issueKey}`);
  assert.equal(after.auditChain.length, chainAtSeed + 2);
  assert.equal(count(after, 'healed'), 1);
  assert.equal(verifyAuditChain(after), true);
});

test('CG-46: pre-registry legacy record is trigger-invisible until one panel read registers it', async () => {
  const site = demoSite();
  const store = listBrokenStore();
  const lines = [];
  const service = serviceOn(site, store,
    { log: (evt, fields) => lines.push({ evt, ...fields }) });
  await bindAll(service);
  // Faithful pre-registry shape (the live Dec-16 demo record): legacy
  // anchor naming no page, no evidencePages, legacy chain — and no
  // registry entries anywhere, because it predates registries.
  const stored = await store.inner.get('approval:PAY-142');
  const ev = stored.premises.find((p) => p.type === 'evidence-anchor');
  ev.binding.anchorId = 'spec#refund-policy';
  delete ev.binding.pageId;
  ev.statement = 'refund cap <= 1000 (in spec#refund-policy)';
  delete stored.evidencePages;
  delete stored.lastSnapshot;
  stored.auditChain = legacyChain(LEGACY_ENTRIES).map(shuffled);
  await store.inner.set('approval:PAY-142', stored);
  for (const { key } of await store.inner.list('index:')) {
    await store.inner.delete(key);
  }
  assert.deepEqual(await registryOf(store, 'index:approvals'), []);

  // Trigger cannot discover it: enumeration has no source for it.
  // This is the honest platform limit, and the scan log says so.
  setCap(site, '$5,000');
  const t0 = await service.onPageUpdated({ content: { id: '123' } });
  assert.equal(t0.skipped, true);
  const scan = lines.filter((l) => l.evt === 'trigger.page.scan').at(-1);
  assert.equal(scan.registry, 0);
  assert.equal(scan.records, 0);
  assert.equal((await store.inner.get('approval:PAY-142')).auditChain.length,
               LEGACY_ENTRIES.length);

  // One no-flip panel read registers it everywhere, appends nothing.
  setCap(site, '$500');
  const v = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(v.verdict, 'valid');
  assert.equal((await store.inner.get('approval:PAY-142')).auditChain.length,
               LEGACY_ENTRIES.length);
  assert.ok((await registryOf(store, 'index:approvals')).includes('PAY-142'));
  assert.ok((await registryOf(store, 'index:project:PAY')).includes('PAY-142'));
  assert.ok((await registryOf(store, 'index:page:123')).includes('PAY-142'));

  // From here the trigger routes on its own, exactly once per flip.
  setCap(site, '$5,000');
  const t = await service.onPageUpdated({ content: { id: '123' } });
  assert.deepEqual(t.results,
    [{ issueKey: 'PAY-142', verdict: 'void', event: 'voided' }]);
  const page = lines.filter((l) => l.evt === 'trigger.page').at(-1);
  assert.equal(page.routed, 1);
  await service.onPageUpdated({ content: { id: '123' } });
  await service.getVerdict({ issueKey: 'PAY-142' });
  const after = await store.inner.get('approval:PAY-142');
  assert.equal(after.auditChain.length, LEGACY_ENTRIES.length + 1);
  assert.equal(verifyAuditChain(after), true);
});

test('CG-46: listVoided enumerates from registries with list() broken', async () => {
  const site = demoSite();
  const store = listBrokenStore();
  const service = serviceOn(site, store);
  await bindAll(service);
  setCap(site, '$5,000');
  await service.onPageUpdated({ content: { id: '123' } });  // trigger voids

  let listed = await service.listVoidedApprovals({ projectKey: 'PAY' });
  assert.deepEqual(listed.voided.map((x) => x.issueKey), ['PAY-142']);
  assert.ok(listed.checked.includes('PAY-142'));

  // Project registry lost: rebuilt from the global registry.
  await store.inner.delete('index:project:PAY');
  listed = await service.listVoidedApprovals({ projectKey: 'PAY' });
  assert.deepEqual(listed.voided.map((x) => x.issueKey), ['PAY-142']);
  assert.ok((await registryOf(store, 'index:project:PAY')).includes('PAY-142'));
});

test('CG-46: concurrent registry adds lose neither member', async () => {
  const site = demoSite();
  // Second bound approval in the same project, same spec page.
  const twin = clone(site.issues.get('PAY-142'));
  twin.key = 'PAY-143';
  site.issues.set('PAY-143', twin);
  site.remoteLinks.set('PAY-143', clone(site.remoteLinks.get('PAY-142')));

  const inner = createMemoryStore();
  // Barrier store: the first two writes to index:approvals are held
  // until both writers have read the empty registry and issued their
  // stale-based write, then applied in order — the exact interleaving
  // that loses a member under naive read-modify-write.
  let armed = false;
  const pending = [];
  const store = {
    get: (k) => inner.get(k),
    delete: (k) => inner.delete(k),
    list: async () => [],
    inner,
    arm() { armed = true; },
    async set(k, v) {
      if (armed && k === 'index:approvals' && pending.length < 2) {
        return new Promise((resolve) => {
          pending.push(async () => { await inner.set(k, v); resolve(); });
          if (pending.length === 2) {
            armed = false;
            (async () => {
              for (const apply of pending.splice(0)) await apply();
            })();
          }
        });
      }
      return inner.set(k, v);
    },
  };
  const lines = [];
  const service = serviceOn(site, store,
    { log: (evt, fields) => lines.push({ evt, ...fields }) });
  await bindAll(service, 'PAY-142');
  await bindAll(service, 'PAY-143');
  await inner.delete('index:approvals');   // both writers start from empty
  store.arm();
  // Two panel reads register concurrently (ensureRegistered path).
  await Promise.all([
    service.getVerdict({ issueKey: 'PAY-142' }),
    service.getVerdict({ issueKey: 'PAY-143' }),
  ]);
  const global = await registryOf(store, 'index:approvals');
  assert.ok(global.includes('PAY-142') && global.includes('PAY-143'),
    JSON.stringify(global));
  const project = await registryOf(store, 'index:project:PAY');
  assert.ok(project.includes('PAY-142') && project.includes('PAY-143'),
    JSON.stringify(project));
  const page = await registryOf(store, 'index:page:123');
  assert.ok(page.includes('PAY-142') && page.includes('PAY-143'),
    JSON.stringify(page));
  assert.equal(lines.filter((l) => l.evt === 'index.add-unsettled').length, 0);
});
