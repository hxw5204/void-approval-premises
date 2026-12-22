// Regression tests for live re-run findings (2026-12-17):
// CG-42 (audit-chain verify must accept legacy chains and be key-order
//        independent, without weakening tamper detection),
// CG-43 (a void/heal seen on any path is appended exactly once; trigger
//        and persist paths log structured decisions),
// CG-44 (no Rovo prompt is handed out while Rovo has no VOID actions),
// CG-45 (page trigger routes legacy Dec-16 records whose evidence anchor
//        names no page; index self-heals with no panel read required).
// The fake Atlassian site below is the same trimmed wiring fake as
// cg3-fixes.test.js (copied, not imported: test files stay standalone).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAtlassianClient } from '../src/atlassian.js';
import { createService, createMemoryStore } from '../src/index.js';
import { createApproval, applyEvaluation, verifyAuditChain,
         auditChainFailureIndex, canonicalJson, sha256Hex }
  from '../src/engine/index.js';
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

// --- CG-42 -------------------------------------------------------------------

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
// The pre-CG-42 verify, for documenting the regression it caused.
function oldVerify(chain) {
  let prev = 'genesis';
  for (const entry of chain) {
    const { hash, ...body } = entry;
    if (body.prevHash !== prev) return false;
    if (sha256Hex(JSON.stringify(body)) !== hash) return false;
    prev = hash;
  }
  return true;
}

test('CG-42: canonicalJson sorts keys recursively and keeps array order', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } }),
    '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
  assert.equal(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
});

test('CG-42: legacy chain verifies as written and after a key-order round-trip', () => {
  const chain = legacyChain(LEGACY_ENTRIES);
  assert.equal(verifyAuditChain({ auditChain: chain }), true);
  const roundTripped = chain.map(shuffled);
  // The live bug: the old verify rejects a reordered, untouched chain.
  assert.equal(oldVerify(roundTripped), false);
  assert.equal(verifyAuditChain({ auditChain: roundTripped }), true);
  assert.equal(auditChainFailureIndex({ auditChain: roundTripped }), -1);
});

test('CG-42: tampered legacy entries fail (content, linkage, truncation, splice)', () => {
  const base = () => legacyChain(LEGACY_ENTRIES).map(shuffled);
  let c = base(); c[1].detail = 'refund cap <= 1000 [500 -> 900]';
  assert.equal(auditChainFailureIndex({ auditChain: c }), 1);
  c = base(); c[3].actor = 'user:someone-else';
  assert.equal(auditChainFailureIndex({ auditChain: c }), 3);
  c = base(); c[2].at = '2026-12-15T00:00:00Z';
  assert.equal(verifyAuditChain({ auditChain: c }), false);
  c = base(); c.splice(1, 2);                      // drop a void+heal pair
  assert.equal(auditChainFailureIndex({ auditChain: c }), 1);
  c = base(); c[2].prevHash = c[0].hash;           // re-point linkage
  assert.equal(verifyAuditChain({ auditChain: c }), false);
  c = base(); c.push({ ...c[1] });                 // replayed entry
  assert.equal(verifyAuditChain({ auditChain: c }), false);
  c = base(); delete c[4].hash;
  assert.equal(auditChainFailureIndex({ auditChain: c }), 4);
  c = base(); c[0].extra = 'smuggled';             // added field
  assert.equal(auditChainFailureIndex({ auditChain: c }), 0);
});

test('CG-42: a hash that omits prevHash is not an accepted variant', () => {
  // If verify accepted "hash over body-without-prevHash", an entry could
  // be moved to another chain by editing prevHash alone. It must not.
  const e = { event: 'voided', at: '2026-12-16T10:05:00Z', actor: 'user:b',
              detail: 'x' };
  const prevHash = 'genesis';
  const entry = { ...e, prevHash, hash: sha256Hex(JSON.stringify(e)) };
  assert.equal(verifyAuditChain({ auditChain: [entry] }), false);
  const canonNoPrev = { ...e, prevHash, hash: sha256Hex(canonicalJson(e)) };
  assert.equal(verifyAuditChain({ auditChain: [canonNoPrev] }), false);
});

function freshApproval() {
  return createApproval({ approvalId: 'a1', issueKey: 'PAY-142',
    approver: { accountId: 'user:a' },
    premises: [{ id: 'p1', type: 'field-threshold', statement: 'Budget <= 1000',
      binding: { field: 'Budget', op: '<=', value: 1000 } }],
    snapshot: { fields: { Budget: 800 }, linkedIssues: [], labels: [],
                links: [], evidence: {} },
    at: '2026-12-20T09:00:00Z' });
}

test('CG-42: new entries hash canonically, survive reordering, and tamper fails', () => {
  let a = freshApproval();
  ({ approval: a } = applyEvaluation(a,
    { fields: { Budget: 5000 }, linkedIssues: [], labels: [], links: [], evidence: {} },
    { at: '2026-12-20T09:05:00Z', changedBy: { accountId: 'user:b' } }));
  assert.deepEqual(a.auditChain.map((e) => e.event), ['capture', 'voided']);
  for (const e of a.auditChain) {
    const { hash, ...body } = e;
    assert.equal(hash, sha256Hex(canonicalJson(body)));
  }
  const reordered = { auditChain: a.auditChain.map(shuffled) };
  assert.equal(verifyAuditChain(reordered), true);
  reordered.auditChain[1].detail = 'Budget <= 1000 [800 -> 900]';
  assert.equal(auditChainFailureIndex(reordered), 1);
  const t2 = { auditChain: a.auditChain.map((e) => ({ ...e })) };
  t2.auditChain[0].actor = 'user:mallory';
  assert.equal(auditChainFailureIndex(t2), 0);
});

test('CG-42: new entry appended onto a legacy chain verifies as one chain', () => {
  const a = freshApproval();
  a.verdict = 'valid';
  a.auditChain = legacyChain(LEGACY_ENTRIES).map(shuffled);
  const { approval: next, event } = applyEvaluation(a,
    { fields: { Budget: 5000 }, linkedIssues: [], labels: [], links: [], evidence: {} },
    { at: '2026-12-20T09:05:00Z', changedBy: { accountId: 'user:b' } });
  assert.equal(event, 'voided');
  assert.equal(next.auditChain.length, 6);
  assert.equal(next.auditChain[5].prevHash, next.auditChain[4].hash);
  assert.equal(verifyAuditChain(next), true);
  // ...and the mixed chain still catches tampering on either side.
  const bad = structuredClone(next); bad.auditChain[2].detail = 'edited';
  assert.equal(auditChainFailureIndex(bad), 2);
  const bad2 = structuredClone(next); bad2.auditChain[5].detail = 'edited';
  assert.equal(auditChainFailureIndex(bad2), 5);
});

test('CG-42: panel payload reports a legacy round-tripped chain as verified', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const service = serviceOn(site, store);
  await bindAll(service);
  const stored = await store.get('approval:PAY-142');
  stored.auditChain = legacyChain(LEGACY_ENTRIES).map(shuffled);
  await store.set('approval:PAY-142', stored);
  const ok = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(ok.auditChainValid, true, JSON.stringify(ok.auditChain));
  assert.equal(ok.auditChainFailedAt, undefined);
  stored.auditChain[3].detail = 'forged';
  await store.set('approval:PAY-142', stored);
  const bad = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(bad.auditChainValid, false);
  assert.equal(bad.auditChainFailedAt, 3);
});

// --- CG-43 -------------------------------------------------------------------

test('CG-43: void then heal — read path + trigger path append exactly one each', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const service = serviceOn(site, store);
  await bindAll(service);
  const before = (await store.get('approval:PAY-142')).auditChain.length;

  setCap(site, '$5,000');
  const read = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(read.verdict, 'void');
  assert.equal(read.event, 'voided');
  assert.equal(read.persistedOnRead, true);
  const trig = await service.onPageUpdated({ content: { id: '123' } });
  assert.deepEqual(trig.results, [{ issueKey: 'PAY-142', verdict: 'void', event: 'still-void' }]);
  const reread = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(reread.event, undefined);          // nothing more to persist
  let stored = await store.get('approval:PAY-142');
  assert.equal(stored.verdict, 'void');
  assert.equal(count(stored, 'voided'), 1);
  assert.equal(stored.auditChain.length, before + 1);
  assert.match(stored.voidReasons[0].change, /500 -> 5000/);

  setCap(site, '$500');
  const healRead = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(healRead.verdict, 'valid');
  assert.equal(healRead.event, 'healed');
  const healTrig = await service.onPageUpdated({ content: { id: '123' } });
  assert.equal(healTrig.results[0].event, 'still-valid');
  stored = await store.get('approval:PAY-142');
  assert.equal(stored.verdict, 'valid');
  assert.equal(count(stored, 'voided'), 1);
  assert.equal(count(stored, 'healed'), 1);
  assert.equal(stored.auditChain.length, before + 2);
  assert.equal(verifyAuditChain(stored), true);
});

test('CG-43: trigger first, then read — still exactly one entry per flip', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const service = serviceOn(site, store);
  await bindAll(service);
  setCap(site, '$5,000');
  const t = await service.onPageUpdated({ content: { id: '123' } });
  assert.equal(t.results[0].event, 'voided');
  const r = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(r.verdict, 'void');
  assert.equal(r.event, undefined);
  setCap(site, '$500');
  assert.equal((await service.onPageUpdated({ content: { id: '123' } })).results[0].event, 'healed');
  assert.equal((await service.getVerdict({ issueKey: 'PAY-142' })).event, undefined);
  const stored = await store.get('approval:PAY-142');
  assert.equal(count(stored, 'voided'), 1);
  assert.equal(count(stored, 'healed'), 1);
});

test('CG-43: concurrent read and trigger on one flip append one void (CAS)', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const a = serviceOn(site, store);
  const b = serviceOn(site, store);
  await bindAll(a);
  setCap(site, '$5,000');
  await Promise.all([a.getVerdict({ issueKey: 'PAY-142' }),
                     b.onPageUpdated({ content: { id: '123' } }),
                     b.getVerdict({ issueKey: 'PAY-142' })]);
  const stored = await store.get('approval:PAY-142');
  assert.equal(stored.verdict, 'void');
  assert.equal(count(stored, 'voided'), 1);
  assert.equal(verifyAuditChain(stored), true);
});

test('CG-43: reads that see no flip write nothing; transient reads append nothing', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const service = serviceOn(site, store);
  await bindAll(service);
  const snap = JSON.stringify(await store.get('approval:PAY-142'));
  // Nothing changed: the read evaluates valid and writes nothing.
  assert.equal((await service.getVerdict({ issueKey: 'PAY-142' })).verdict, 'valid');
  assert.equal(JSON.stringify(await store.get('approval:PAY-142')), snap);
  setCap(site, '$5,000');
  site.pageStatus = 500;                           // evidence fetch fails transiently
  const v = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(v.verdict, 'check-failed');
  assert.equal(v.event, undefined);
  assert.equal(JSON.stringify(await store.get('approval:PAY-142')), snap);
});

test('CG-43: Dec-16-shaped record (no evidencePages, no page index, legacy chain) still routes and appends once', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const service = serviceOn(site, store);
  await bindAll(service);
  const stored = await store.get('approval:PAY-142');
  delete stored.evidencePages;
  delete stored.lastSnapshot;
  stored.auditChain = legacyChain(LEGACY_ENTRIES).map(shuffled);
  await store.set('approval:PAY-142', stored);
  for (const { key } of await store.list('index:page:')) await store.delete(key);
  await store.delete('index:page:123');  // page registry too (CG-46)

  setCap(site, '$5,000');
  const t = await service.onPageUpdated({ content: { id: '123' } });
  assert.deepEqual(t.results, [{ issueKey: 'PAY-142', verdict: 'void', event: 'voided' }]);
  assert.ok((await store.get('index:page:123')).issueKeys.includes('PAY-142')); // registry rebuilt
  const after = await store.get('approval:PAY-142');
  assert.equal(after.auditChain.length, LEGACY_ENTRIES.length + 1);
  assert.equal(verifyAuditChain(after), true);
  assert.equal((await service.getVerdict({ issueKey: 'PAY-142' })).auditChainValid, true);
});

test('CG-43: trigger and persist paths log structured decisions, no snapshots', async () => {
  const site = demoSite();
  const lines = [];
  const service = serviceOn(site, createMemoryStore(),
    { log: (evt, fields) => lines.push({ evt, ...fields }) });
  await bindAll(service);
  setCap(site, '$5,000');
  await service.onPageUpdated({ eventType: 'avi:confluence:updated:page',
                               content: { id: '123' } });
  await service.onPageUpdated({ content: { id: '555' } });
  await service.onPageUpdated({ weird: { shape: true } });
  await service.onIssueUpdated({ issue: { key: 'PAY-142' } });
  await service.onIssueUpdated({ issue: { key: 'NOPE-1' } });

  const page = lines.filter((l) => l.evt === 'trigger.page');
  assert.deepEqual(page.map((l) => l.routing),
    ['reevaluate', 'skipped:no-bound-approvals', 'skipped:no-page-id']);
  assert.equal(page[0].eventType, 'avi:confluence:updated:page');
  assert.deepEqual(page[0].issueKeys, ['PAY-142']);
  assert.deepEqual(page[2].shape, ['weird']);
  const issue = lines.filter((l) => l.evt === 'trigger.issue');
  assert.deepEqual(issue.map((l) => l.routing), ['reevaluate', 'skipped:unbound']);
  const re = lines.filter((l) => l.evt === 'reevaluate');
  assert.deepEqual(re.map((l) => [l.origin, l.storedVerdict, l.newVerdict, l.event, l.appended]),
    [['trigger.page', 'valid', 'void', 'voided', 1],
     ['trigger.issue', 'void', 'void', 'still-void', 0]]);
  const blob = JSON.stringify(lines);
  assert.ok(!blob.includes('Refund policy') && !blob.includes('evidence'),
    'logs must not carry snapshot content');
});

test('CG-43: a write conflict is logged and surfaced, never silent', async () => {
  const site = demoSite();
  const inner = createMemoryStore();
  let reads = 0;
  // Every re-read just before the write sees a moved chain head.
  const store = { ...inner,
    async get(k) {
      const v = await inner.get(k);
      if (k === 'approval:PAY-142' && v && ++reads > 1) {
        return { ...v, auditChain: [...v.auditChain, { hash: `x${reads}` }] };
      }
      return v;
    } };
  const lines = [];
  const service = serviceOn(site, store,
    { log: (evt, fields) => lines.push({ evt, ...fields }) });
  await bindAll(serviceOn(site, inner));
  setCap(site, '$5,000');
  reads = 0;
  const r = await service.reevaluate({ issueKey: 'PAY-142' });
  assert.match(r.error, /write conflict/);
  assert.equal(lines.filter((l) => l.evt === 'reevaluate.cas-retry').length, 3);
  assert.equal(lines.filter((l) => l.evt === 'reevaluate.conflict').length, 1);
  reads = 0;
  const v = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(v.verdict, 'void');
  assert.match(v.persistWarning, /could not be recorded/);
});

test('CG-43: panel callers cannot set attribution fields on reevaluate', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const service = serviceOn(site, store);
  await bindAll(service);
  setCap(site, '$5,000');
  await service.handler({ context: { accountId: 'user:x',
      extension: { issue: { key: 'PAY-142' } } },
    payload: { op: 'reevaluate', changedBy: { accountId: 'user:framed' },
               sourceRef: 'forged' } });
  const stored = await store.get('approval:PAY-142');
  assert.equal(stored.auditChain.at(-1).event, 'voided');
  assert.notEqual(stored.auditChain.at(-1).actor, 'user:framed');
  assert.notEqual(stored.voidReasons[0].sourceRef, 'forged');
});

// --- CG-44 -------------------------------------------------------------------

test('CG-44: seeded demo payloads carry no Rovo prompt', async () => {
  const site = makeSite();
  site.projects = [{ key: 'PAY' }];
  const service = serviceOn(site);
  const seeded = await service.seedDemo({}, approver);
  assert.equal(seeded.seeded, true, JSON.stringify(seeded));
  assert.ok(!/rovo/i.test(JSON.stringify(seeded)), JSON.stringify(seeded.judgeNextSteps));
  site.issues.set('PAY-900', { key: 'PAY-900', fields: { summary: 'other',
    labels: [], status: { name: 'To Do' }, issuelinks: [], subtasks: [] } });
  const cold = await service.getVerdict({ issueKey: 'PAY-900' });
  assert.equal(cold.seededDemo.issueKey, seeded.created.issueKey);
  assert.equal(cold.seededDemo.rovoQuestion, undefined);
});

// --- CG-45 -------------------------------------------------------------------
// Faithful Dec-16 shape: the evidence premise signs the legacy anchor
// 'spec#refund-policy' — no binding.pageId, no evidencePages field, no
// page-index entry, legacy-format audit chain. (The CG-43 test above kept
// the modern confluence:{pageId} anchor, which approvalPageIds can parse,
// so its scan matched and the live failure stayed hidden.)
async function makeLegacyRecord(service, store) {
  await bindAll(service);
  const stored = await store.get('approval:PAY-142');
  const ev = stored.premises.find((p) => p.type === 'evidence-anchor');
  assert.ok(ev, 'demo bind must sign an evidence premise');
  ev.binding.anchorId = 'spec#refund-policy';
  delete ev.binding.pageId;
  ev.statement = 'refund cap <= 1000 (in spec#refund-policy)';
  delete stored.evidencePages;
  delete stored.lastSnapshot;
  stored.auditChain = legacyChain(LEGACY_ENTRIES).map(shuffled);
  await store.set('approval:PAY-142', stored);
  for (const { key } of await store.list('index:page:')) await store.delete(key);
  await store.delete('index:page:123');  // page registry too (CG-46)
  assert.equal(await store.get('index:page:123'), null);
  return stored;
}

test('CG-45: page trigger routes a legacy record with no panel read, exactly once', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const lines = [];
  const service = serviceOn(site, store,
    { log: (evt, fields) => lines.push({ evt, ...fields }) });
  await makeLegacyRecord(service, store);

  setCap(site, '$5,000');
  const t = await service.onPageUpdated({ eventType: 'avi:confluence:updated:page',
                                          content: { id: '123' } });
  assert.deepEqual(t.results, [{ issueKey: 'PAY-142', verdict: 'void', event: 'voided' }]);
  const page = lines.filter((l) => l.evt === 'trigger.page');
  assert.equal(page.at(-1).routing, 'reevaluate');
  assert.equal(page.at(-1).routed, 1);
  assert.equal(page.at(-1).legacyScanned, 1);
  assert.equal(page.at(-1).legacyMatched, 1);
  assert.ok((await store.get('index:page:123')).issueKeys.includes('PAY-142')); // registry backfilled
  let after = await store.get('approval:PAY-142');
  assert.equal(after.auditChain.length, LEGACY_ENTRIES.length + 1);
  assert.equal(after.auditChain.at(-1).event, 'voided');
  assert.ok(after.evidencePages.map(String).includes('123'));
  assert.equal(verifyAuditChain(after), true);

  // Repeat trigger + panel read: still exactly one void entry.
  const t2 = await service.onPageUpdated({ content: { id: '123' } });
  assert.deepEqual(t2.results, [{ issueKey: 'PAY-142', verdict: 'void', event: 'still-void' }]);
  await service.getVerdict({ issueKey: 'PAY-142' });
  after = await store.get('approval:PAY-142');
  assert.equal(after.auditChain.length, LEGACY_ENTRIES.length + 1);

  // Heal also routes by trigger alone, exactly once.
  setCap(site, '$500');
  const t3 = await service.onPageUpdated({ content: { id: '123' } });
  assert.deepEqual(t3.results, [{ issueKey: 'PAY-142', verdict: 'valid', event: 'healed' }]);
  await service.getVerdict({ issueKey: 'PAY-142' });
  after = await store.get('approval:PAY-142');
  assert.equal(after.auditChain.length, LEGACY_ENTRIES.length + 2);
  assert.equal(after.auditChain.at(-1).event, 'healed');
  assert.equal(verifyAuditChain(after), true);
});

test('CG-45: one no-flip panel read backfills the page index, appends nothing', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const service = serviceOn(site, store);
  await makeLegacyRecord(service, store);

  const v = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(v.verdict, 'valid');
  assert.ok((await store.get('index:page:123')).issueKeys.includes('PAY-142'));
  assert.equal((await store.get('approval:PAY-142')).auditChain.length,
               LEGACY_ENTRIES.length);

  setCap(site, '$5,000');
  const t = await service.onPageUpdated({ content: { id: '123' } });
  assert.deepEqual(t.results, [{ issueKey: 'PAY-142', verdict: 'void', event: 'voided' }]);
  assert.equal((await store.get('approval:PAY-142')).auditChain.length,
               LEGACY_ENTRIES.length + 1);
});

test('CG-45: unrelated page does not false-match a legacy record, but resolution backfills', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const service = serviceOn(site, store);
  await makeLegacyRecord(service, store);
  setCap(site, '$5,000');

  const t = await service.onPageUpdated({ content: { id: '555' } });
  assert.equal(t.skipped, true);
  assert.equal(await store.get('index:page:555'), null);
  assert.equal((await store.get('approval:PAY-142')).auditChain.length,
               LEGACY_ENTRIES.length);
  // The scan resolved the anchor to its real page and indexed that.
  assert.ok((await store.get('index:page:123')).issueKeys.includes('PAY-142'));

  const t2 = await service.onPageUpdated({ content: { id: '123' } });
  assert.deepEqual(t2.results, [{ issueKey: 'PAY-142', verdict: 'void', event: 'voided' }]);
});

test('CG-45: legacy resolution scan is bounded and reports overflow', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const lines = [];
  const service = serviceOn(site, store,
    { log: (evt, fields) => lines.push({ evt, ...fields }) });
  // Ten unresolvable legacy records ahead of the real one in scan order.
  const fakes = [];
  for (let i = 0; i < 10; i++) {
    fakes.push(`PAY-9${i}`);
    await store.set(`approval:PAY-9${i}`, { issueKey: `PAY-9${i}`,
      verdict: 'valid', auditChain: [],
      premises: [{ id: 'p1', type: 'evidence-anchor', statement: 'x',
        binding: { anchorId: 'spec#refund-policy', mode: 'hash' } }] });
  }
  await makeLegacyRecord(service, store);
  // Enumeration comes from the global registry (CG-46); the fakes sit
  // ahead of the real record so the bounded scan cuts before it.
  await store.set('index:approvals', { issueKeys: [...fakes, 'PAY-142'] });
  setCap(site, '$5,000');

  const t = await service.onPageUpdated({ content: { id: '123' } });
  assert.equal(t.skipped, true);
  const page = lines.filter((l) => l.evt === 'trigger.page').at(-1);
  assert.equal(page.routing, 'skipped:no-bound-approvals');
  assert.equal(page.legacyScanned, 10);
  assert.equal(page.legacyMatched, 0);
  assert.equal(page.legacyScanTruncated, 1);
  assert.equal(page.indexTruncated, true);
});
