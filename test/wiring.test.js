// Wiring tests: real atlassian.js + index.js service against a fake
// Atlassian transport. The fake speaks the REST shapes the adapter
// consumes; nothing here touches a live site. What these tests prove:
// snapshots are built from issue/page payloads, verdicts track live
// edits, triggers route by index (not a hardcoded issue), unreachable
// evidence fails closed, and seedDemo creates artifacts through the API.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAtlassianClient, splitSections, confluencePageIdFromUrl }
  from '../src/atlassian.js';
import { createService, createMemoryStore } from '../src/index.js';
import { SPEC_V1 } from '../src/demo-scenario.js';

const res = (status, body) => ({ ok: status >= 200 && status < 300,
  status, json: async () => body });
const clone = (x) => JSON.parse(JSON.stringify(x));

// --- fake Atlassian site ----------------------------------------------------

function makeSite() {
  const site = {
    calls: [],
    projects: [{ key: 'PAY' }],
    spaces: [{ id: '42', key: 'ENG' }],
    fieldMeta: [
      { id: 'customfield_10010', name: 'Budget' },
      { id: 'customfield_10011', name: 'Refund cap' },
    ],
    issues: new Map(),       // key -> { key, fields }
    pages: new Map(),        // id -> { id, title, html, version }
    remoteLinks: new Map(),  // issueKey -> [{ relationship, object }]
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
          { id: '10001', name: 'Task', subtask: false },
          { id: '10002', name: 'Sub-task', subtask: true },
        ] }] });
      }
      if (method === 'GET' && (m = /^\/rest\/api\/3\/issue\/([^/?]+)\?/.exec(url))) {
        const issue = site.issues.get(decodeURIComponent(m[1]));
        return issue ? res(200, clone(issue)) : res(404, { errorMessages: ['not found'] });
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
          status: { name: 'To Do' }, issuelinks: [], subtasks: [],
        } });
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
        const dupe = [...site.pages.values()]
          .some((p) => p.title === body.title);
        if (dupe) return res(400, { errors: [{ title: 'title exists' }] });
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

// PAY-142 approved against spec page 123, scope PAY-1..3 — the demo
// scenario as live artifacts instead of a fixture.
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

function serviceFor(site, store = createMemoryStore(), extra = {}) {
  return createService({ client: createAtlassianClient(site.transport),
    store, now: () => '2026-12-20T09:00:00Z', ...extra });
}

// Identity rides in the resolver context, never the payload (CG-23).
const approver = { accountId: 'user:approver' };

async function bindAll(service, issueKey = 'PAY-142') {
  const proposed = await service.bindPremises({ issueKey, mode: 'propose' });
  assert.ok(proposed.proposals.length >= 3, JSON.stringify(proposed));
  const bound = await service.bindPremises({ issueKey, mode: 'confirm',
    selectedIds: proposed.proposals.map((p) => p.id) }, approver);
  assert.equal(bound.verdict, 'valid', JSON.stringify(bound));
  return { proposed, bound };
}

// --- snapshot building --------------------------------------------------------

test('snapshot is built from live issue + page payloads', async () => {
  const site = demoSite();
  const client = createAtlassianClient(site.transport);
  const { snapshot, meta } = await client.fetchSnapshot('PAY-142');
  assert.equal(snapshot.fields.budget, 800);          // custom field by name
  assert.equal(snapshot.fields.refund_cap, 500);
  assert.equal(snapshot.fields.customfield_10011, 500);
  assert.equal(snapshot.fields.status, 'Approved');
  assert.deepEqual(snapshot.linkedIssues, ['PAY-1', 'PAY-2', 'PAY-3']);
  assert.deepEqual(snapshot.labels, ['release']);
  const anchor = snapshot.evidence['confluence:123#refund-policy'];
  assert.equal(anchor.accessible, true);
  assert.match(anchor.text, /\$500/);
  assert.equal(meta.source, 'live');
  assert.equal(meta.evidencePages[0].version, 3);
  assert.ok(site.calls.some((c) => c.includes('/rest/api/3/issue/PAY-142')));
  assert.ok(site.calls.some((c) => c.includes('/wiki/api/v2/pages/123')));
});

test('evidence discovery falls back to description links', async () => {
  const site = demoSite();
  site.remoteLinks.delete('PAY-142');
  const { snapshot } = await createAtlassianClient(site.transport)
    .fetchSnapshot('PAY-142');
  assert.equal(snapshot.evidence['confluence:123#refund-policy'].accessible, true);
});

test('legacy anchor resolves against linked page sections', async () => {
  const site = demoSite();
  const approval = { premises: [{ id: 'p1', type: 'evidence-anchor',
    statement: 'x', binding: { anchorId: 'spec#refund-policy',
      mode: 'extract-threshold', pattern: 'refund cap[^0-9$]{0,24}\\$?([0-9][0-9,]*)',
      op: '<=', value: 1000 } }] };
  const { snapshot, meta } = await createAtlassianClient(site.transport)
    .fetchSnapshot('PAY-142', { approval });
  assert.equal(snapshot.evidence['spec#refund-policy'].accessible, true);
  assert.ok(meta.warnings.some((w) => w.includes('legacy anchor')));
});

test('section splitting and page-id parsing', () => {
  const sections = splitSections('<h1>Top</h1><p>a</p><h2>Refund policy</h2><p>b</p><h2>Other</h2><p>c</p>');
  assert.deepEqual(sections.map((s) => s.slug), ['top', 'refund-policy', 'other']);
  assert.match(sections[1].html, /<p>b<\/p>/);
  assert.doesNotMatch(sections[1].html, /<p>c<\/p>/);
  assert.equal(confluencePageIdFromUrl('https://x/wiki/spaces/E/pages/42/T'), '42');
  assert.equal(confluencePageIdFromUrl('https://x/wiki/pages/viewpage.action?pageId=42'), '42');
  assert.equal(confluencePageIdFromUrl('https://x/wiki/x/AbCd'), null);
});

// --- bind / verdict / triggers ------------------------------------------------

test('bind propose->confirm signs live premises and indexes them', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const service = serviceFor(site, store);
  const { proposed } = await bindAll(service);
  const statements = proposed.proposals.map((p) => p.statement).join(' | ');
  assert.match(statements, /refund cap <= 500/);       // from inside the spec
  assert.match(statements, /scope = \{PAY-1, PAY-2, PAY-3\}/);
  assert.match(statements, /no new external dependency/);
  assert.ok((await store.get('index:project:PAY')).issueKeys.includes('PAY-142'));
  assert.ok((await store.get('index:page:123')).issueKeys.includes('PAY-142'));
  const again = await service.bindPremises({ issueKey: 'PAY-142', mode: 'confirm',
    selectedIds: ['p1'] }, approver);
  assert.match(again.error, /use redecide/);
});

test('page edit: typo stays silent, refund-cap crossing voids via trigger', async () => {
  const site = demoSite();
  const service = serviceFor(site);
  await bindAll(service);

  site.pages.get('123').html = specHtml(SPEC_V1.replace('business', 'buisness'));
  let r = await service.onPageUpdated({ content: { id: '123',
    version: { by: { accountId: 'user:editor', displayName: 'Editor' } } } });
  assert.deepEqual(r.results, [{ issueKey: 'PAY-142', verdict: 'valid', event: 'still-valid' }]);

  site.pages.get('123').html = specHtml(SPEC_V1.replace('$500', '$5,000'));
  r = await service.onPageUpdated({ content: { id: '123',
    version: { by: { accountId: 'user:editor', displayName: 'Editor' } } } });
  assert.deepEqual(r.results, [{ issueKey: 'PAY-142', verdict: 'void', event: 'voided' }]);

  const stored = await service._getApproval('PAY-142');
  assert.equal(stored.verdict, 'void');
  assert.equal(stored.voidReasons[0].changedBy.displayName, 'Editor');
  assert.match(stored.voidReasons[0].change, /500 -> 5000/);

  const listed = await service.listVoidedApprovals({ projectKey: 'PAY' });
  assert.deepEqual(listed.voided.map((v) => v.issueKey), ['PAY-142']);
  assert.equal(listed.voided[0].approver.accountId, 'user:approver');
});

test('page trigger with no bound approvals is skipped, never hardcoded', async () => {
  const service = serviceFor(demoSite());
  const r = await service.onPageUpdated({ content: { id: '999' } });
  assert.equal(r.skipped, true);
  assert.match(r.reason, /no bound approvals/);
  assert.equal((await service.onPageUpdated({})).skipped, true);
  assert.equal((await service.onIssueUpdated({})).skipped, true);
});

test('issue trigger: new external dependency voids, unattested named', async () => {
  const site = demoSite();
  const service = serviceFor(site);
  await bindAll(service);
  site.issues.get('PAY-142').fields.issuelinks.push(
    { type: { name: 'Depends on' }, outwardIssue: { key: 'EXT-9' } });
  site.issues.get('PAY-142').fields.labels.push('hotfix');
  const r = await service.onIssueUpdated({ issue: { key: 'PAY-142' },
    user: { accountId: 'user:dev', displayName: 'Dev' } });
  assert.equal(r.verdict, 'void');
  assert.equal(r.event, 'voided');
  assert.ok(r.unattestedChanges.includes('labels'));
});

test('unreachable evidence and unreachable issue fail closed', async () => {
  const site = demoSite();
  // The caller can still browse (CG-24 probe passes) while the app's own
  // read 404s — the app-side fail-closed path is what is under test.
  const userClient = { probeIssue: async () => ({ ok: true, status: 200 }),
                       probeProject: async () => ({ ok: true, status: 200 }) };
  const service = serviceFor(site, createMemoryStore(), { userClient });
  await bindAll(service);

  site.pages.delete('123');
  let v = await service.getVerdict({ issueKey: 'PAY-142' });
  assert.equal(v.verdict, 'void');
  assert.ok(v.premises.some((p) => p.unreachable));

  site.issues.delete('PAY-142');
  v = await service.checkApprovalValidity({ issueKey: 'PAY-142' });
  assert.equal(v.verdict, 'void');           // not the stored 'valid'
  assert.ok(v.voidReasons.every((r) => r.unreachable));
  // listVoided is stored-first (CG-06): a void reaches the listing once
  // a trigger/reevaluate persists it — here the issue is gone (404),
  // so reevaluate persists the fail-closed void.
  await service.reevaluate({ issueKey: 'PAY-142' });
  const listed = await service.listVoidedApprovals({ projectKey: 'PAY' });
  assert.deepEqual(listed.voided.map((x) => x.issueKey), ['PAY-142']);
});

test('action on an issue the caller cannot browse errors, never a verdict', async () => {
  const site = demoSite();
  const service = serviceFor(site);      // probe uses the same fake: 404
  await bindAll(service);
  site.issues.delete('PAY-142');
  const v = await service.checkApprovalValidity({ issueKey: 'PAY-142' });
  assert.equal(v.verdict, undefined);
  assert.match(v.error, /cannot check PAY-142/);
});

test('unbound issue reports unbound with proposals, never valid', async () => {
  const service = serviceFor(demoSite());
  const v = await service.getVerdict({ issueKey: 'PAY-1' });
  assert.equal(v.verdict, 'unbound');
  assert.ok(Array.isArray(v.proposals));
  const action = await service.checkApprovalValidity({ inputs: { issueKey: 'PAY-1' } });
  assert.equal(action.verdict, 'unbound');
});

test('redecide after void captures fresh premises, keeps history', async () => {
  const site = demoSite();
  const service = serviceFor(site);
  await bindAll(service);
  site.pages.get('123').html = specHtml(SPEC_V1.replace('$500', '$5,000'));
  await service.onPageUpdated({ content: { id: '123' } });
  const proposed = await service.bindPremises({ issueKey: 'PAY-142', mode: 'propose' });
  const r = await service.redecide({ issueKey: 'PAY-142',
    selectedIds: proposed.proposals.map((p) => p.id) },
  { accountId: 'user:approver' });
  assert.equal(r.verdict, 'valid', JSON.stringify(r));
  assert.deepEqual(r.auditChain.map((e) => e.event),
    ['capture', 'voided', 'redecide']);
});

test('listVoided survives a fresh service and a lost index', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const first = serviceFor(site, store);
  await bindAll(first);
  site.pages.get('123').html = specHtml(SPEC_V1.replace('$500', '$5,000'));
  // The page trigger persists the void; listVoided (stored-first,
  // CG-06) then live-rechecks the stored void from any container.
  await first.onPageUpdated({ content: { id: '123' } });

  const restarted = serviceFor(site, store);   // same KVS, new container
  let listed = await restarted.listVoidedApprovals({ projectKey: 'PAY' });
  assert.deepEqual(listed.voided.map((v) => v.issueKey), ['PAY-142']);

  // Project registry lost: rebuild from the global registry (CG-46).
  await store.delete('index:project:PAY');
  listed = await restarted.listVoidedApprovals({ projectKey: 'PAY' });
  assert.deepEqual(listed.voided.map((v) => v.issueKey), ['PAY-142']);
  assert.deepEqual((await store.get('index:project:PAY')).issueKeys, ['PAY-142']);
});

test('resolver handler dispatches ops and defaults to getVerdict', async () => {
  const site = demoSite();
  const service = serviceFor(site);
  await bindAll(service);
  const context = { accountId: 'user:approver',
    extension: { issue: { key: 'PAY-142' } } };
  assert.equal((await service.handler({ context, payload: {} })).verdict, 'valid');
  assert.equal((await service.handler({ context,
    payload: { op: 'reevaluate' } })).event, 'still-valid');
  assert.match((await service.handler({ context,
    payload: { op: 'nope' } })).error, /unknown op/);
});

// --- seed ---------------------------------------------------------------------

test('seedDemo creates real artifacts, binds, and is idempotent', async () => {
  const site = makeSite();
  site.projects = [{ key: 'DEMO' }];
  const service = serviceFor(site);
  const seeded = await service.seedDemo({}, { accountId: 'user:approver' });
  assert.equal(seeded.seeded, true, JSON.stringify(seeded));
  assert.equal(seeded.created.scopeIssueKeys.length, 3);
  assert.ok(site.issues.has(seeded.created.issueKey));
  assert.ok(site.pages.has(seeded.created.pageId));
  assert.equal(seeded.created.remoteLink, 'created');
  assert.equal(seeded.verdict.verdict, 'valid');
  assert.ok(site.calls.some((c) => c === 'POST jira /rest/api/3/issue'));
  assert.ok(site.calls.some((c) => c === 'POST confluence /wiki/api/v2/pages'));

  const again = await service.seedDemo({}, { accountId: 'user:approver' });
  assert.equal(again.alreadySeeded, true);
  assert.equal(again.created.issueKey, seeded.created.issueKey);

  // The seeded approval is live: editing its page voids it via trigger.
  const page = site.pages.get(seeded.created.pageId);
  page.html = page.html.replace('$500', '$5,000');
  const r = await service.onPageUpdated({ content: { id: seeded.created.pageId } });
  assert.deepEqual(r.results,
    [{ issueKey: seeded.created.issueKey, verdict: 'void', event: 'voided' }]);
});

test('seedDemo failure is staged with what was already created', async () => {
  const site = makeSite();
  site.spaces = [];                            // no space visible to app
  const service = serviceFor(site);
  const r = await service.seedDemo({}, { accountId: 'user:approver' });
  assert.equal(r.seeded, false);
  assert.equal(r.stage, 'discover-space');
  assert.equal(r.created.scopeIssueKeys.length, 0);  // no orphans left behind
  assert.equal(r.created.issueKey, undefined);
});

test('confirm signs the proposals the approver saw, not a remapped fresh run', async () => {
  const site = demoSite();
  const service = serviceFor(site);
  const proposed = await service.bindPremises({ issueKey: 'PAY-142', mode: 'propose' });
  const evidence = proposed.proposals.find((p) => p.type === 'evidence-anchor');
  assert.equal(evidence.binding.value, 500);
  site.pages.get('123').html = specHtml(SPEC_V1.replace('$500', '$900'));
  // Round 2 A2 (CG-62) supersedes the old sign-then-void contract this
  // test used to pin: the shown premise (cap <= 500) no longer holds
  // against the confirm-time snapshot (900), so the confirm is refused
  // by name and no record is born — the approver re-proposes at 900.
  const bound = await service.bindPremises({ issueKey: 'PAY-142', mode: 'confirm',
    proposals: proposed.proposals, selectedIds: [evidence.id] }, approver);
  assert.match(bound.error, /does not hold right now/);
  assert.equal(await service._getApproval('PAY-142'), null);
});

test('only the original approver can re-decide', async () => {
  const site = demoSite();
  const service = serviceFor(site);
  await bindAll(service);
  const r = await service.redecide({ issueKey: 'PAY-142', selectedIds: ['p1'] },
    { accountId: 'user:someone-else' });
  assert.match(r.error, /only the original approver/);
});

test('seed lands in the current issue project, not the first visible one', async () => {
  const site = makeSite();
  site.projects = [{ key: 'AAA' }, { key: 'ZZZ' }];
  site.spaces = [{ id: '7', key: '~me', type: 'personal' },
                 { id: '42', key: 'ENG', type: 'global' }];
  const service = serviceFor(site);
  const seeded = await service.seedDemo({ issueKey: 'ZZZ-9' },
    { accountId: 'user:approver' });
  assert.equal(seeded.seeded, true, JSON.stringify(seeded));
  assert.match(seeded.created.issueKey, /^ZZZ-/);
  assert.equal(seeded.created.projectSource, 'current-issue');
  assert.equal(seeded.created.spaceId, '42');   // personal space skipped
  // CG-44: no Rovo prompt is handed out while Rovo has no VOID actions.
  assert.equal(seeded.judgeNextSteps.rovoQuestion, undefined);
  assert.deepEqual(seeded.judgeNextSteps.mcpCheck,
    { issueKey: seeded.created.issueKey });
  assert.deepEqual(seeded.judgeNextSteps.mcpListVoided, { projectKey: 'ZZZ' });
  assert.ok(!JSON.stringify(seeded.judgeNextSteps).includes('PAY-142'));
});

test('seed failure after creation rolls back orphan artifacts', async () => {
  const site = makeSite();
  site.projects = [{ key: 'DEMO' }];
  const orig = site.transport.requestConfluence;
  site.transport.requestConfluence = async (routeObj, init = {}) => {
    if ((init.method ?? 'GET') === 'POST'
        && routeObj.value_ === '/wiki/api/v2/pages') {
      return res(403, { errors: [{ title: 'no permission' }] });
    }
    return orig(routeObj, init);
  };
  const service = serviceFor(site);
  const r = await service.seedDemo({}, { accountId: 'user:approver' });
  assert.equal(r.seeded, false);
  assert.equal(r.stage, 'create-confluence-page');
  assert.equal(site.issues.size, 0, 'orphan seed issues must be deleted');
  assert.ok(r.created.rolledBack.length >= 4);
});

test('concurrent binds in one project keep every index membership', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const a = serviceFor(site, store);
  const b = serviceFor(site, store);
  // Two containers maintaining registries for the same project at once
  // (CG-46): registry writes are read-modify-write with verify-retry,
  // so neither writer's entry is lost when the reads interleave.
  const [, seeded] = await Promise.all([
    bindAll(a),
    b.seedDemo({}, { accountId: 'user:approver' }),
  ]);
  assert.equal(seeded.seeded, true, JSON.stringify(seeded));
  const registry = (await store.get('index:project:PAY')).issueKeys;
  assert.ok(registry.includes('PAY-142')
    && registry.includes(seeded.created.issueKey), JSON.stringify(registry));
  const global = (await store.get('index:approvals')).issueKeys;
  assert.ok(global.includes('PAY-142')
    && global.includes(seeded.created.issueKey), JSON.stringify(global));
  site.pages.get('123').html = specHtml(SPEC_V1.replace('$500', '$5,000'));
  await a.onPageUpdated({ content: { id: '123' } });  // trigger persists the void
  const listed = await a.listVoidedApprovals({ projectKey: 'PAY' });
  assert.ok(listed.voided.map((v) => v.issueKey).includes('PAY-142'));
});

test('registry { issueKeys } value is the enumeration source (CG-46)', async () => {
  const site = demoSite();
  const store = createMemoryStore();
  const service = serviceFor(site, store);
  await bindAll(service);
  await store.set('index:project:PAY', { issueKeys: ['PAY-142'] });
  site.pages.get('123').html = specHtml(SPEC_V1.replace('$500', '$5,000'));
  await service.onPageUpdated({ content: { id: '123' } });  // trigger persists the void
  const listed = await service.listVoidedApprovals({ projectKey: 'PAY' });
  assert.deepEqual(listed.voided.map((v) => v.issueKey), ['PAY-142']);
});

test('seed runs through seedClient when wired, and says so', async () => {
  const site = demoSite();
  const real = createAtlassianClient(site.transport);
  let calls = 0;
  const spySeedClient = { ...real,
    seedDemoArtifacts: async (args) => { calls++; return real.seedDemoArtifacts(args); } };
  const service = createService({ client: real, seedClient: spySeedClient,
    store: createMemoryStore(), now: () => '2026-12-20T09:00:00Z' });
  const seeded = await service.seedDemo({}, { accountId: 'user:approver' });
  assert.equal(seeded.seeded, true, JSON.stringify(seeded));
  assert.equal(calls, 1);
  assert.equal(seeded.seedIdentity, 'user');
});

test('seed falls back to the app identity when the user identity throws', async () => {
  const site = demoSite();
  const real = createAtlassianClient(site.transport);
  const throwing = { seedDemoArtifacts: async () => { throw new Error('no user context'); } };
  const service = createService({ client: real, seedClient: throwing,
    store: createMemoryStore(), now: () => '2026-12-20T09:00:00Z' });
  const seeded = await service.seedDemo({}, { accountId: 'user:approver' });
  assert.equal(seeded.seeded, true, JSON.stringify(seeded));
  assert.equal(seeded.seedIdentity, 'app-fallback');
});
