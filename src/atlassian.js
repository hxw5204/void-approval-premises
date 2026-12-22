// Atlassian adapter: Jira + Confluence REST -> engine snapshot.
//
// This is the only file that talks to Atlassian. Every call is
// requestJira/requestConfluence with an inline route`` literal so
// Forge scope lint can see the endpoints. Evaluation runs as the app;
// the seed path has an asUser variant (see createAtlassianClient).
// Tests inject a fake transport ({ requestJira, requestConfluence })
// and drive the exact same code.
//
// Snapshot contract (src/engine/predicates.js):
//   fields       slugified field name -> scalar (custom fields by their
//                display name, e.g. "Refund cap" -> refund_cap; the raw
//                customfield_100xx id is kept as a second key)
//   linkedIssues keys from issue links + subtasks
//   labels       issue labels
//   links        [{ type, target }] with slugified link-type names, plus a
//                synthesized 'depends-on-external' entry for dependency
//                links whose target lives in another project (that is the
//                premise the demo signs; raw type kept in rawType)
//   evidence     anchorId -> { text, accessible }
//                anchorId is 'confluence:{pageId}' for a whole page or
//                'confluence:{pageId}#{heading-slug}' for one section.
//
// Evidence pages are discovered from, in order: premise bindings
// (binding.pageId / anchorId), issue remote links, and Confluence links
// inside the issue description. A page that cannot be fetched is
// classified, not just failed: permanent (404/410 — deleted or gone)
// becomes { accessible: false } and the engine fails closed on it;
// transient (429, 5xx, network error) becomes
// { accessible: false, transient: true } after a bounded retry, and the
// engine reports check-failed instead of voiding on weather. This file
// never invents a value to keep a verdict green.

import api, { route } from '@forge/api';

const MAX_EVIDENCE_PAGES = 10;
// Bounded retry for transient page-fetch failures: 3 attempts total.
// Forge functions are time-boxed, so the backoff stays short.
const PAGE_RETRY_DELAYS_MS = [150, 400];
const PERMANENT_PAGE_STATUSES = new Set([404, 410]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class SnapshotUnavailable extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'SnapshotUnavailable';
    this.status = status ?? null;
  }
}

const slug = (s) => String(s ?? '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const headingSlug = (s) => String(s ?? '').toLowerCase()
  .replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const projectOf = (issueKey) => String(issueKey ?? '').split('-')[0] || null;

// --- anchor ids -----------------------------------------------------------

export function parseAnchorId(anchorId) {
  const m = /^confluence:(\d+)(?:#(.+))?$/.exec(String(anchorId ?? ''));
  if (m) return { pageId: m[1], section: m[2] ?? null };
  const legacy = /^[^#]+#(.+)$/.exec(String(anchorId ?? ''));
  return { pageId: null, section: legacy ? legacy[1] : null };
}

export function anchorIdFor(pageId, section) {
  return section ? `confluence:${pageId}#${section}` : `confluence:${pageId}`;
}

// Page ids an approval depends on — drives the KVS page index so a
// Confluence edit finds the approvals it can void.
export function approvalPageIds(approval) {
  const ids = new Set((approval?.evidencePages ?? []).map(String));
  for (const p of approval?.premises ?? []) {
    if (p.type !== 'evidence-anchor') continue;
    const pageId = p.binding?.pageId ?? parseAnchorId(p.binding?.anchorId).pageId;
    if (pageId) ids.add(String(pageId));
  }
  return [...ids];
}

export function confluencePageIdFromUrl(url) {
  const s = String(url ?? '');
  const m = /\/pages\/(\d+)(?:[/?#]|$)/.exec(s) ?? /[?&]pageId=(\d+)/.exec(s);
  return m ? m[1] : null;
}

// --- Confluence storage-format sectioning ---------------------------------
// Split on headings; a section runs until the next heading of the same or
// higher level. Returns [{ slug, heading, html }] in document order.
export function splitSections(storageHtml) {
  const html = String(storageHtml ?? '');
  const re = /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi;
  const heads = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    heads.push({ level: Number(m[1]), heading: m[2], start: m.index,
                 bodyStart: m.index + m[0].length });
  }
  return heads.map((h, i) => {
    let end = html.length;
    for (let j = i + 1; j < heads.length; j++) {
      if (heads[j].level <= h.level) { end = heads[j].start; break; }
    }
    return { slug: headingSlug(h.heading), heading: h.heading.replace(/<[^>]+>/g, '').trim(),
             html: html.slice(h.start, end) };
  }).filter((s) => s.slug);
}

// --- issue field mapping ----------------------------------------------------

function scalarValue(v) {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    const parts = v.map((x) => scalarValue(x)).filter((x) => x !== undefined);
    return parts.length ? parts : undefined;
  }
  if (typeof v === 'object') {
    if (typeof v.value === 'number' || typeof v.value === 'string') return v.value;
    if (typeof v.name === 'string') return v.name;
    if (typeof v.displayName === 'string') return v.displayName;
  }
  return undefined;
}

const SKIP_FIELDS = new Set(['issuelinks', 'subtasks', 'labels', 'description',
  'attachment', 'comment', 'worklog', 'watches', 'votes', 'environment',
  'thumbnail', 'lastViewed', 'timetracking', 'aggregateprogress', 'progress',
  // CG-34: bookkeeping fields that change on every edit (or on any
  // status transition) without any signed fact moving. Left in, they
  // pollute every unattested-changes list and teach readers to ignore it.
  'updated', 'statuscategorychangedate']);
// Fields skipped by display name (slugged) because their REST id is
// site-specific (customfield_*): Rank changes whenever ANY issue in
// the project is reordered, not when this issue's facts move.
const SKIP_FIELD_NAMES = new Set(['rank']);

export function mapIssueFields(issue, fieldNames = {}) {
  const f = issue?.fields ?? {};
  const fields = {};
  const originOf = new Map();   // snapshot key -> field id that wrote it
  const conflicts = [];
  const put = (key, value, origin = key) => {
    if (!key || value === undefined) return;
    if (key in fields) {
      // CG-60 (Round 2 A5): two different fields claiming one key —
      // the first value used to win silently, so a binding could read
      // the wrong field's number (two fields both named "Refund Cap",
      // 500 in one and 5000 in the other). Mark the key; the
      // field-threshold evaluator fails closed on the marker.
      if (originOf.get(key) !== origin && !fields[`__conflict:${key}`]) {
        fields[`__conflict:${key}`] = true;
        conflicts.push(key);
      }
      return;
    }
    fields[key] = value;
    originOf.set(key, origin);
  };
  put('summary', f.summary);
  put('status', f.status?.name);
  put('priority', f.priority?.name);
  put('issuetype', f.issuetype?.name);
  put('project', f.project?.key);
  put('resolution', f.resolution?.name);
  put('duedate', f.duedate ?? undefined);
  for (const [id, raw] of Object.entries(f)) {
    if (SKIP_FIELDS.has(id)) continue;
    const value = scalarValue(raw);
    if (value === undefined) continue;
    if (id.startsWith('customfield_')) {
      // Skip by display name under BOTH keys (CG-34): the slug key and
      // the site-specific id key are the same fact.
      if (fieldNames[id] && SKIP_FIELD_NAMES.has(slug(fieldNames[id]))) continue;
      put(id, value, id);
      if (fieldNames[id]) put(slug(fieldNames[id]), value, id);
    } else if (!(id in fields)) {
      put(slug(id), value, id);
    }
  }
  return { fields, conflicts };
}

export function mapIssueLinks(issue) {
  const ownProject = projectOf(issue?.key);
  const linkedIssues = [];
  const links = [];
  const add = (type, target, rawType, isDependencyOfThis = false) => {
    if (!target) return;
    if (!linkedIssues.includes(target)) linkedIssues.push(target);
    links.push({ type, target, rawType: rawType ?? type });
    // A dependency OF this issue on another project's issue is the
    // external dependency the signed premise names. Same-project
    // dependencies, and other issues depending on this one, are not.
    if (isDependencyOfThis && projectOf(target) !== ownProject) {
      links.push({ type: 'depends-on-external', target, rawType: rawType ?? type });
    }
  };
  const dash = (s) => slug(s).replace(/_/g, '-');
  for (const link of issue?.fields?.issuelinks ?? []) {
    const name = link.type?.name ?? 'relates';
    const type = dash(name);
    // Jira link direction (CG-26): outwardIssue T means "this --outward--> T"
    // ("depends on" T is our dependency; "blocks" T is not). inwardIssue S
    // means "S --outward--> this" ("is blocked by" S is our dependency;
    // "is depended on by" S is the opposite direction).
    const outLabel = link.type?.outward ? dash(link.type.outward) : null;
    const inLabel = link.type?.inward ? dash(link.type.inward) : null;
    const outwardDep = outLabel !== null ? /depend/.test(outLabel)
      : /depend/.test(type);
    const inwardDep = inLabel !== null
      ? /blocked-by/.test(inLabel) && !/depended-on-by/.test(inLabel)
      : /depend|block/.test(type);
    if (link.outwardIssue?.key) add(type, link.outwardIssue.key, name, outwardDep);
    if (link.inwardIssue?.key) add(type, link.inwardIssue.key, name, inwardDep);
  }
  for (const sub of issue?.fields?.subtasks ?? []) add('subtask', sub.key, 'Subtask');
  const parentKey = issue?.fields?.parent?.key;
  if (parentKey) add('parent', parentKey, 'Parent');
  return { linkedIssues, links };
}

// Confluence page ids mentioned in the description (ADF or wiki text).
export function descriptionPageIds(description) {
  const ids = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    const url = node.attrs?.href ?? node.attrs?.url;
    const id = url && confluencePageIdFromUrl(url);
    if (id) ids.add(id);
    for (const child of node.content ?? []) walk(child);
    for (const mark of node.marks ?? []) walk(mark);
  };
  if (description && typeof description === 'object') walk(description);
  const text = typeof description === 'string' ? description
    : JSON.stringify(description ?? '');
  for (const m of text.matchAll(/\/pages\/(\d+)(?:[/?#\s"']|$)/g)) ids.add(m[1]);
  for (const m of text.matchAll(/[?&]pageId=(\d+)/g)) ids.add(m[1]);
  return [...ids];
}

// --- client -----------------------------------------------------------------

export function createAtlassianClient(transport,
    { identity = 'app', pageRetryDelaysMs = PAGE_RETRY_DELAYS_MS } = {}) {
  // Named exactly requestJira/requestConfluence with route`` literals at
  // every call site below, whether the transport is Forge or a test fake.
  // identity 'user' is for the seed path only: artifacts are created as
  // the invoking judge, whose permissions on their own site are the ones
  // that certainly exist. Evaluation always runs as the app.
  const forgeApi = identity === 'user' ? api.asUser() : api.asApp();
  const requestJira = transport
    ? transport.requestJira.bind(transport)
    : forgeApi.requestJira;
  const requestConfluence = transport
    ? transport.requestConfluence.bind(transport)
    : forgeApi.requestConfluence;

  async function json(res) {
    try { return await res.json(); } catch { return null; }
  }
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };

  let fieldNamesCache = null;
  async function fetchFieldNames(warnings) {
    if (fieldNamesCache) return fieldNamesCache;
    try {
      const res = await requestJira(route`/rest/api/3/field`, { headers });
      if (!res.ok) { warnings.push(`field metadata ${res.status}; custom fields keyed by id`); return {}; }
      const list = await json(res);
      const names = {};
      for (const f of Array.isArray(list) ? list : []) {
        if (f?.id && f?.name) names[f.id] = f.name;
      }
      fieldNamesCache = names;
      return names;
    } catch (e) {
      warnings.push(`field metadata unreachable (${e.message}); custom fields keyed by id`);
      return {};
    }
  }

  async function fetchRemoteLinkPageIds(issueKey, warnings) {
    try {
      const res = await requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`, { headers });
      if (!res.ok) { warnings.push(`remote links ${res.status}`); return []; }
      const list = await json(res);
      const ids = [];
      for (const link of Array.isArray(list) ? list : []) {
        const id = confluencePageIdFromUrl(link?.object?.url);
        if (id && !ids.includes(id)) ids.push(id);
        else if (link?.object?.url && /confluence|\/wiki\//.test(link.object.url)) {
          warnings.push(`remote link not resolvable to a page id: ${link.object.url}`);
        }
      }
      return ids;
    } catch (e) {
      warnings.push(`remote links unreachable (${e.message})`);
      return [];
    }
  }

  // One page fetch attempt. Never throws; the outcome is classified:
  //   accessible            -> page read
  //   permanent (404/410)   -> evidence is gone; engine fails closed
  //   transient (429/5xx/network/malformed) -> not evidence of anything
  async function fetchPageOnce(pageId) {
    try {
      const res = await requestConfluence(
        route`/wiki/api/v2/pages/${pageId}?body-format=storage`, { headers });
      if (!res.ok) {
        return PERMANENT_PAGE_STATUSES.has(res.status)
          ? { pageId: String(pageId), accessible: false, permanent: true, status: res.status }
          : { pageId: String(pageId), accessible: false, transient: true, status: res.status };
      }
      const page = await json(res);
      const html = page?.body?.storage?.value;
      if (typeof html !== 'string') {
        return { pageId: String(pageId), accessible: false, transient: true,
                 status: res.status, error: 'page body missing in response' };
      }
      return { pageId: String(pageId), accessible: true, title: page.title ?? null,
               version: page.version?.number ?? null, html,
               sections: splitSections(html) };
    } catch (e) {
      return { pageId: String(pageId), accessible: false, transient: true,
               error: e.message };
    }
  }

  // Transient failures get a bounded retry with short backoff; permanent
  // failures return immediately (retrying a deleted page proves nothing).
  async function fetchPage(pageId) {
    let outcome = await fetchPageOnce(pageId);
    for (const delay of pageRetryDelaysMs) {
      if (outcome.accessible || !outcome.transient) return outcome;
      if (delay > 0) await sleep(delay);
      outcome = await fetchPageOnce(pageId);
    }
    return outcome;
  }

  // Build the engine snapshot for one issue.
  // opts.approval       premises whose evidence anchors must be present
  // opts.evidencePageIds extra pages to include (panel / seed)
  // Throws SnapshotUnavailable only when the issue itself cannot be read.
  // Callers split on its status: 404/410 fail closed (void); anything
  // else is transient and becomes check-failed, never a void and never
  // a stored-snapshot pass.
  async function fetchSnapshot(issueKey, opts = {}) {
    const warnings = [];
    let issueRes;
    try {
      issueRes = await requestJira(route`/rest/api/3/issue/${issueKey}?fields=*all`, { headers });
    } catch (e) {
      throw new SnapshotUnavailable(`issue ${issueKey} unreachable: ${e.message}`);
    }
    if (!issueRes.ok) {
      throw new SnapshotUnavailable(
        `issue ${issueKey} fetch failed with ${issueRes.status}`, issueRes.status);
    }
    const issue = await json(issueRes);
    if (!issue?.fields) throw new SnapshotUnavailable(`issue ${issueKey} response had no fields`);

    const [fieldNames, remotePageIds] = await Promise.all([
      fetchFieldNames(warnings),
      fetchRemoteLinkPageIds(issueKey, warnings),
    ]);

    const premiseAnchors = (opts.approval?.premises ?? [])
      .filter((p) => p.type === 'evidence-anchor')
      .map((p) => {
        const parsed = parseAnchorId(p.binding.anchorId);
        const explicit = p.binding.pageId ? String(p.binding.pageId) : null;
        return { anchorId: p.binding.anchorId,
                 pageId: explicit ?? parsed.pageId,
                 // A6 (Dot R2): anchor and binding naming different
                 // pages is a contradiction, not a preference. The
                 // explicit pageId used to win, so one page's content
                 // was recorded under another page's anchor.
                 conflict: Boolean(explicit && parsed.pageId
                                   && explicit !== parsed.pageId),
                 section: parsed.section };
      });
    const discovered = [...new Set([
      ...remotePageIds,
      ...descriptionPageIds(issue.fields.description),
      ...(opts.evidencePageIds ?? []).map(String),
      ...(opts.approval?.evidencePages ?? []).map(String),
    ])];
    const allWantedPageIds = [...new Set([
      ...premiseAnchors.map((a) => a.pageId).filter(Boolean),
      ...discovered,
    ])];
    const wantedPageIds = allWantedPageIds.slice(0, MAX_EVIDENCE_PAGES);
    // Truncation is explicit, never silent: the cap, the total and the
    // dropped count all land in meta (and a warning), so a proposer
    // working from a truncated snapshot is visible as such.
    const evidenceTruncated = allWantedPageIds.length > wantedPageIds.length;
    if (evidenceTruncated) {
      warnings.push(`evidence pages truncated: ${allWantedPageIds.length} discovered, `
        + `only the first ${MAX_EVIDENCE_PAGES} fetched `
        + `(${allWantedPageIds.length - wantedPageIds.length} not checked)`);
    }

    const pages = new Map();
    await Promise.all(wantedPageIds.map(async (id) => pages.set(id, await fetchPage(id))));

    const evidence = {};
    const putEvidence = (anchorId, page, section) => {
      if (!page?.accessible) {
        evidence[anchorId] = { accessible: false,
          ...(page?.transient ? { transient: true } : {}),
          error: page?.error ?? `page fetch ${page?.status ?? 'failed'}` };
        return;
      }
      if (section) {
        // CG-61 (Round 2 A6): two sections with the same heading slug
        // are ambiguous — the first one used to win silently, binding
        // the premise to whichever section the splitter emitted first.
        const matches = page.sections.filter((s) => s.slug === section);
        if (matches.length > 1) {
          evidence[anchorId] = { accessible: false,
            error: `page ${page.pageId} has ${matches.length} sections named `
              + `#${section}; the anchor is ambiguous` };
          return;
        }
        evidence[anchorId] = matches[0]
          ? { text: matches[0].html, accessible: true }
          : { accessible: false, error: `section #${section} not found on page ${page.pageId}` };
        return;
      }
      evidence[anchorId] = { text: page.html, accessible: true };
    };

    // Premise anchors first, under the exact anchorId the premise signed.
    // anchorPages records which page each premise anchor resolved to —
    // for legacy anchors (spec#refund-policy, no pageId anywhere in the
    // signed record) this is the ONLY place that mapping exists, and the
    // page-trigger routing backfill (CG-45) consumes it.
    const anchorPages = {};
    for (const a of premiseAnchors) {
      if (a.conflict) {
        evidence[a.anchorId] = { accessible: false,
          error: `anchor ${a.anchorId} and its binding name different pages; `
            + 'refusing to read one page as the other' };
        warnings.push(`premise anchor ${a.anchorId} conflicts with its binding pageId`);
        continue;
      }
      let page = a.pageId ? pages.get(a.pageId) : null;
      if (!page && a.section) {
        // Legacy anchor (spec#refund-policy): resolve against linked
        // pages — but only when exactly one page carries the section.
        // CG-61: with two candidate pages the first used to win, so a
        // premise could silently re-bind to a different document.
        const candidates = [...pages.values()].filter((p) => p.accessible
          && p.sections.some((s) => s.slug === a.section));
        if (candidates.length === 1) {
          page = candidates[0];
          warnings.push(`legacy anchor ${a.anchorId} resolved to page ${page.pageId}`);
        } else if (candidates.length > 1) {
          warnings.push(`legacy anchor ${a.anchorId} is ambiguous: section `
            + `#${a.section} exists on pages `
            + `${candidates.map((p) => p.pageId).join(', ')}; left unbound`);
        }
      }
      if (page?.pageId) anchorPages[a.anchorId] = String(page.pageId);
      putEvidence(a.anchorId, page, a.section);
    }
    // Discovered pages as proposer material: one anchor per section when
    // the page has headings, else the whole page.
    for (const page of pages.values()) {
      if (!page.accessible) {
        evidence[anchorIdFor(page.pageId)] ??=
          { accessible: false, ...(page.transient ? { transient: true } : {}),
            error: page.error ?? `page fetch ${page.status}` };
        continue;
      }
      if (page.sections.length) {
        const slugCounts = new Map();
        for (const s of page.sections) {
          slugCounts.set(s.slug, (slugCounts.get(s.slug) ?? 0) + 1);
        }
        for (const s of page.sections) {
          const anchorId = anchorIdFor(page.pageId, s.slug);
          if (slugCounts.get(s.slug) > 1) {
            // CG-61: duplicate section names on one page — neither
            // copy may be proposed or bound; say so instead of
            // letting the first win.
            evidence[anchorId] = { accessible: false,
              error: `page ${page.pageId} has ${slugCounts.get(s.slug)} sections `
                + `named #${s.slug}; the anchor is ambiguous` };
            continue;
          }
          evidence[anchorId] ??= { text: s.html, accessible: true };
        }
      } else {
        evidence[anchorIdFor(page.pageId)] ??= { text: page.html, accessible: true };
      }
    }

    const { linkedIssues, links } = mapIssueLinks(issue);
    const mappedFields = mapIssueFields(issue, fieldNames);
    // A5 (Dot R2): absence is not emptiness. When the issue payload
    // carries no issuelinks or labels array at all, the snapshot says
    // unknown (undefined) instead of [] — filling [] made absence
    // premises (no new external dependency, label checks) judge
    // "holds" on data nobody read. A present-but-empty array is a
    // real empty set and passes through as [].
    const linksKnown = Array.isArray(issue.fields.issuelinks);
    const snapshot = {
      fields: mappedFields.fields,
      ...(mappedFields.conflicts.length
        ? { fieldsMeta: { conflictingFieldNames: mappedFields.conflicts } }
        : {}),
      linkedIssues: linksKnown ? linkedIssues : undefined,
      labels: Array.isArray(issue.fields.labels)
        ? [...issue.fields.labels] : undefined,
      links: linksKnown ? links : undefined,
      evidence,
    };
    const meta = {
      source: 'live',
      issueKey: issue.key ?? issueKey,
      fetchedAt: new Date().toISOString(),
      evidencePages: [...pages.values()].map((p) => ({
        pageId: p.pageId, title: p.title ?? null, version: p.version ?? null,
        accessible: p.accessible,
        ...(p.accessible ? {} : { error: p.error ?? p.status,
                                  ...(p.transient ? { transient: true } : {}) }),
      })),
      evidenceTotal: allWantedPageIds.length,
      evidenceTruncated,
      anchorPages,
      warnings,
    };
    return { snapshot, meta };
  }

  // Delete everything a seed created (CG-29): shared by the seed's own
  // failure rollback and by the service, which must clean up when a
  // LATER stage (cross-identity verify, premise binding) fails after
  // creation succeeded. Deletes use the same write scopes as creation;
  // failures are recorded in the returned list, never hidden.
  async function deleteArtifacts(created) {
    const rolledBack = [];
    for (const key of [created?.issueKey,
                       ...(created?.scopeIssueKeys ?? [])].filter(Boolean)) {
      try {
        const res = await requestJira(route`/rest/api/3/issue/${key}`,
          { method: 'DELETE', headers });
        rolledBack.push(`${key}:${res.ok ? 'deleted' : res.status}`);
      } catch (e) { rolledBack.push(`${key}:${e.message}`); }
    }
    if (created?.pageId) {
      try {
        const res = await requestConfluence(
          route`/wiki/api/v2/pages/${created.pageId}`,
          { method: 'DELETE', headers });
        rolledBack.push(`page ${created.pageId}:${res.ok ? 'deleted' : res.status}`);
      } catch (e) { rolledBack.push(`page ${created.pageId}:${e.message}`); }
    }
    return rolledBack;
  }

  // --- seed: create the demo artifacts for real ---------------------------
  // Each step is checked; a failure returns the stage reached and what was
  // already created instead of pretending the seed worked. Scopes:
  // write:jira-work (issues/links), write:confluence-content (page),
  // read:confluence-space.summary (space discovery).
  // CG-29 reopened (Round 2): the staged fail() paths roll back, but an
  // unexpected throw mid-creation (an SDK/network error between two
  // creates) escaped with the artifacts orphaned and no stage named.
  // The wrapper owns that case: whatever was created gets rolled back
  // and the failure comes back as a stage, never a bare throw.
  async function seedDemoArtifacts(args) {
    const createdRef = { current: null };
    try {
      return await seedDemoArtifactsRun(args, createdRef);
    } catch (e) {
      const created = createdRef.current ?? { scopeIssueKeys: [] };
      const rolledBack = await deleteArtifacts(created);
      if (rolledBack.length) created.rolledBack = rolledBack;
      return { ok: false, stage: 'unexpected',
               detail: `seed failed unexpectedly: ${e?.message ?? e}`,
               created };
    }
  }

  async function seedDemoArtifactsRun({ projectKey, preferredProjectKey, spaceId, specHtml, pageTitle,
                                     issueSummary, scopeSummaries, verifyClient = null },
                                     createdRef) {
    const created = { scopeIssueKeys: [] };
    if (createdRef) createdRef.current = created;
    // Best-effort rollback: a half-seeded site (orphan scope issues, no
    // spec) reads to a judge as a broken app.
    const rollback = async () => {
      const rolledBack = await deleteArtifacts(created);
      if (rolledBack.length) created.rolledBack = rolledBack;
    };
    const fail = async (stage, detail) => {
      await rollback();
      return { ok: false, stage, detail, created };
    };

    // Project choice, in order: explicit, the project of the issue the
    // judge is looking at (they can see it; the seeded key lands beside
    // it instead of in a random first-visible project), then discovered
    // non-archived projects, software-type first. Each candidate must
    // expose a creatable non-subtask issue type before anything is made.
    let candidates;
    if (projectKey) {
      candidates = [{ key: projectKey, source: 'explicit' }];
    } else if (preferredProjectKey) {
      candidates = [{ key: preferredProjectKey, source: 'current-issue' }];
    } else {
      const res = await requestJira(
        route`/rest/api/3/project/search?maxResults=50`, { headers });
      if (!res.ok) return fail('discover-project', `project search ${res.status}`);
      const values = ((await json(res))?.values ?? [])
        .filter((v) => v?.key && !v.archived);
      values.sort((a, b) =>
        (b.projectTypeKey === 'software') - (a.projectTypeKey === 'software'));
      candidates = values.slice(0, 5)
        .map((v) => ({ key: v.key, source: 'discovered' }));
      if (!candidates.length) {
        return fail('discover-project', 'no Jira project visible to the app');
      }
    }

    let pk = null;
    let issueType = null;
    const candidateErrors = [];
    for (const candidate of candidates) {
      // createmeta is deprecated on newer Jira; fall back to the
      // per-project issuetypes endpoint when it 404/410s.
      let issueTypes = [];
      const metaRes = await requestJira(
        route`/rest/api/3/issue/createmeta?projectKeys=${candidate.key}&expand=projects.issuetypes`,
        { headers });
      if (metaRes.ok) {
        issueTypes = (await json(metaRes))?.projects?.[0]?.issuetypes ?? [];
      } else {
        const alt = await requestJira(
          route`/rest/api/3/issue/createmeta/${candidate.key}/issuetypes`, { headers });
        if (!alt.ok) {
          candidateErrors.push(
            `${candidate.key}: createmeta ${metaRes.status}, issuetypes ${alt.status}`);
          continue;
        }
        const altBody = await json(alt);
        issueTypes = altBody?.issueTypes ?? altBody?.values ?? [];
      }
      const found = issueTypes.find((t) => !t.subtask && /task|story/i.test(t.name))
        ?? issueTypes.find((t) => !t.subtask);
      if (!found) {
        candidateErrors.push(`${candidate.key}: no creatable issue type`);
        continue;
      }
      pk = candidate.key;
      issueType = found;
      created.projectSource = candidate.source;
      break;
    }
    if (!pk) return fail('discover-issuetype', candidateErrors.join('; '));
    created.projectKey = pk;

    // Cross-identity probe (CG-29): when the seed runs under one
    // identity but the service verifies and binds under another,
    // confirm the verifying identity can browse the chosen project
    // BEFORE creating anything. Without this, creation succeeds, the
    // verify step fails on permissions, and the artifacts are orphaned
    // because the seed itself reported no failure to roll back from.
    if (verifyClient && verifyClient !== clientApi) {
      const probe = await verifyClient.probeProject(pk);
      if (!probe?.ok) {
        return { ok: false, stage: 'probe-project',
          detail: `verifying identity cannot browse project ${pk} `
            + `(probe status ${probe?.status ?? 'unknown'})`,
          created };
      }
    }

    // Discover the space before creating anything, so a seed that cannot
    // finish does not leave orphan issues behind. Personal spaces are
    // excluded: a spec only its owner can see breaks the cross-artifact
    // demo for every other judge on the site.
    let sid = spaceId;
    if (!sid) {
      const res = await requestConfluence(route`/wiki/api/v2/spaces?limit=50`, { headers });
      if (!res.ok) return fail('discover-space', `spaces ${res.status} (scope read:confluence-space.summary?)`);
      const spaces = ((await json(res))?.results ?? [])
        .filter((sp) => sp?.id && sp.type !== 'personal'
          && sp.status !== 'archived');
      spaces.sort((a, b) => (b.type === 'global') - (a.type === 'global'));
      sid = spaces[0]?.id;
      if (!sid) return fail('discover-space', 'no non-personal Confluence space visible to the app');
      created.spaceKey = spaces[0].key ?? null;
      created.spaceType = spaces[0].type ?? null;
    }
    created.spaceId = String(sid);

    const createIssue = async (summary, labels) => {
      const res = await requestJira(route`/rest/api/3/issue`, {
        method: 'POST', headers,
        body: JSON.stringify({ fields: {
          project: { key: pk }, issuetype: { id: issueType.id },
          summary, ...(labels ? { labels } : {}),
        } }),
      });
      const body = await json(res);
      return res.ok && body?.key ? { key: body.key } : { error: `create issue ${res.status}: ${JSON.stringify(body)?.slice(0, 300)}` };
    };

    for (const summary of scopeSummaries) {
      const r = await createIssue(summary);
      if (r.error) return fail('create-scope-issues', r.error);
      created.scopeIssueKeys.push(r.key);
    }
    const main = await createIssue(issueSummary, ['release']);
    if (main.error) return fail('create-approval-issue', main.error);
    created.issueKey = main.key;

    for (const scopeKey of created.scopeIssueKeys) {
      const res = await requestJira(route`/rest/api/3/issueLink`, {
        method: 'POST', headers,
        body: JSON.stringify({ type: { name: 'Relates' },
          inwardIssue: { key: main.key }, outwardIssue: { key: scopeKey } }),
      });
      if (!res.ok) return fail('link-scope-issues', `issueLink ${scopeKey} ${res.status}`);
    }

    // Page titles are unique per space; retry once with a dated suffix.
    let page = null;
    for (const title of [pageTitle, `${pageTitle} (${new Date().toISOString().slice(0, 10)})`]) {
      const res = await requestConfluence(route`/wiki/api/v2/pages`, {
        method: 'POST', headers,
        body: JSON.stringify({ spaceId: String(sid), status: 'current', title,
          body: { representation: 'storage', value: specHtml } }),
      });
      const body = await json(res);
      if (res.ok && body?.id) { page = { id: String(body.id), title }; break; }
      created.pageError = `create page ${res.status}: ${JSON.stringify(body)?.slice(0, 300)}`;
    }
    if (!page) return fail('create-confluence-page', created.pageError);
    created.pageId = page.id;
    created.pageTitle = page.title;

    // Remote-link the issue to the page so discovery works without the
    // stored pageId. Needs the site base URL; if that lookup fails the
    // binding still works via premise pageId + page index, so this step
    // degrades to a warning rather than failing the seed.
    try {
      const infoRes = await requestJira(route`/rest/api/3/serverInfo`, { headers });
      const baseUrl = infoRes.ok ? (await json(infoRes))?.baseUrl : null;
      if (!baseUrl) throw new Error(`serverInfo ${infoRes.status}`);
      const res = await requestJira(route`/rest/api/3/issue/${main.key}/remotelink`, {
        method: 'POST', headers,
        body: JSON.stringify({ relationship: 'specification',
          object: { url: `${baseUrl}/wiki/pages/viewpage.action?pageId=${page.id}`,
                    title: page.title } }),
      });
      created.remoteLink = res.ok ? 'created' : `failed ${res.status}`;
    } catch (e) {
      created.remoteLink = `skipped: ${e.message}`;
    }
    return { ok: true, created };
  }

  // Access probes (CG-24): used through the asUser client so an action
  // can confirm the caller may browse a key before the app-identity
  // evaluation reads it. Never throws.
  async function probeIssue(issueKey) {
    try {
      const res = await requestJira(
        route`/rest/api/3/issue/${issueKey}?fields=summary`, { headers });
      return { ok: res.ok, status: res.status };
    } catch {
      return { ok: false, status: null };
    }
  }

  async function probeProject(projectKey) {
    try {
      const res = await requestJira(
        route`/rest/api/3/project/${projectKey}`, { headers });
      return { ok: res.ok, status: res.status };
    } catch {
      return { ok: false, status: null };
    }
  }

  const clientApi = { fetchSnapshot, fetchPage, seedDemoArtifacts, probeIssue,
                probeProject, deleteDemoArtifacts: deleteArtifacts };
  return clientApi;
}

export const atlassian = createAtlassianClient();
export const atlassianAsUser = createAtlassianClient(null, { identity: 'user' });
