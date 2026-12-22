// VOID Forge entry: panel resolver (five ops), change triggers, and
// the action handlers the undeclared Rovo/MCP surfaces would call.
// One deterministic engine (src/engine) backs every surface; no LLM
// decides a verdict.
//
// Wiring: every verdict is evaluated against a snapshot fetched live from
// Jira/Confluence (src/atlassian.js, asApp). Stored state is only the
// signed approval + audit chain + indexes — never a snapshot a verdict
// can hide behind. If the issue is permanently gone (404/410), the
// verdict is void with unreachable reasons (fail-closed), not the last
// known good. If the fetch fails transiently (429/5xx/network), the
// result is check-failed: the stored verdict stands, no void is
// persisted, and the audit chain records the failed check itself.
//
// Storage (Forge App Properties, site-scoped — CG-47):
//   approval:{issueKey}             signed approval record
//   index:approvals                 { issueKeys } — every approval, ever
//   index:project:{projectKey}      { issueKeys } — listVoided membership
//   index:page:{pageId}             { issueKeys } — page trigger routing
//   seed:demo                       seedDemo result, for idempotency
// Why app properties: Forge hosted storage (KVS) is partitioned per
// product installation. The panel and the issue trigger run in the Jira
// installation, the page trigger in the Confluence installation, and
// the two KVS namespaces cannot see each other — live on 2026-12-17 the
// page trigger read registry:0 while the issue trigger routed. App
// properties are one namespace per site, reachable from both
// installations via asApp().requestJira. KVS remains only as the legacy
// migration source: a read that misses in the shared store falls back
// to this installation's KVS and writes the value through.
// Values cap at 32,768 chars (putApproval strips lastSnapshot, then
// refuses loudly; it never truncates the audit chain or premises).
// Enumeration is single-key registry values read via get() — no prefix
// query on any production path. (CG-46 blamed the KVS prefix query for
// the empty scan; that was never proven. It ran in the Confluence
// installation's empty namespace — CG-47.) Registry writes are
// read-modify-write with verify-and-retry (no CAS on either store);
// the self-heal paths (panel-read backfill, trigger scan) re-add
// members, so a lost concurrent update heals instead of silently
// unguarding an approval. Registries are
// not migrated: a legacy record is invisible to enumeration until its
// first panel read (or any putApproval) in the Jira installation
// migrates and registers it.

import api, { route } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { createApproval, evaluateApproval, applyEvaluation, applyCheckFailed,
         applyUnreachable, verifyAuditChain, auditChainFailureIndex,
         redecide as engineRedecide, unattestedChanges } from './engine/engine.js';
import { proposePremises, classifyPremise, statementFor } from './engine/propose.js';
import { evidencePattern } from './engine/normalize.js';
import { atlassian, atlassianAsUser, approvalPageIds, anchorIdFor,
         parseAnchorId, SnapshotUnavailable } from './atlassian.js';
import { SPEC_V1 } from './demo-scenario.js';

// --- stores -----------------------------------------------------------------

export function createMemoryStore() {
  const map = new Map();
  return {
    async get(key) { return map.get(key) ?? null; },
    async set(key, value) { map.set(key, value); },
    async delete(key) { map.delete(key); },
    async list(prefix) {
      return [...map.entries()].filter(([k]) => k.startsWith(prefix))
        .map(([key, value]) => ({ key, value }));
    },
  };
}

// Legacy store (CG-47): KVS is per product installation, so it is only
// read as the migration source for records written before the move to
// app properties. Probe failure is NOT latched (CG-33): the first
// call outside the Forge runtime throws (no __forge_fetch__), and a
// transient failure inside Forge must not degrade the store to memory
// for the life of the container — every operation re-probes while KVS
// is down, and each degradation/recovery transition is logged, so a
// fallback is never silent. `kvsImpl` is injectable for tests.
export function createKvsStore(kvsImpl = kvs) {
  const memory = createMemoryStore();
  let live = null; // null = unprobed, true = answering, false = down (retried)
  async function probe() {
    if (live === true) return true;
    try {
      await kvsImpl.get('void:probe');
      if (live === false) {
        console.error('[void] KVS recovered; persistent store in use again');
      }
      live = true;
    } catch {
      if (live === null) {
        console.error('[void] KVS probe failed; using in-memory store until '
          + 'KVS recovers — approvals do not persist across containers while degraded');
      }
      live = false;
    }
    return live;
  }
  return {
    kind: () => (live ? 'kvs' : 'memory'),
    async get(key) {
      if (await probe()) return (await kvsImpl.get(key)) ?? null;
      return memory.get(key);
    },
    async set(key, value) {
      await memory.set(key, value);
      if (await probe()) await kvsImpl.set(key, value);
    },
    async delete(key) {
      await memory.delete(key);
      if (await probe()) await kvsImpl.delete(key);
    },
    // Only sees THIS installation's namespace (CG-47): the empty result
    // CG-46 attributed to a broken prefix query came from the Confluence
    // installation's empty KVS. Kept for test helpers only; production
    // enumeration reads single-key registries via get().
    async list(prefix) {
      if (!(await probe())) return memory.list(prefix);
      const out = [];
      let cursor;
      for (let page = 0; page < 5; page++) {
        let q = kvsImpl.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
        if (cursor) q = q.cursor(cursor);
        const res = await q.getMany();
        out.push(...(res.results ?? []));
        cursor = res.nextCursor;
        if (!cursor) break;
      }
      // Page budget exhausted with more keys behind the cursor: say so
      // on the result instead of truncating silently.
      if (cursor) out.truncated = true;
      return out;
    },
  };
}

// --- shared store: Forge App Properties (CG-47) -------------------------------

export const APP_PROPERTY_MAX_CHARS = 32768;
// Above this an approval drops lastSnapshot before it is written, which
// leaves headroom under the hard cap for the audit chain to grow.
const APP_PROPERTY_STRIP_CHARS = 30_000;
const APP_PROPERTY_PREFIX = 'void.';
const APP_PROPERTY_LIST_MAX = 100;
const APP_PROPERTY_LIST_CONCURRENCY = 5;

export class StoreError extends Error {
  constructor(message, { status = null, op = null, key = null,
                         code = 'STORE_ERROR' } = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.status = status;
    this.op = op;
    this.key = key;
  }
}

export class StoreValueTooLargeError extends StoreError {
  constructor(key, chars, max = APP_PROPERTY_MAX_CHARS) {
    super(`store value for ${key} is ${chars} chars; the limit is ${max}`,
      { op: 'set', key, code: 'STORE_VALUE_TOO_LARGE' });
    this.name = 'StoreValueTooLargeError';
    this.chars = chars;
    this.max = max;
  }
}

// Logical keys contain ':' (approval:CLSD-9); the property-key charset
// is undocumented and entity-property keys only allow [a-zA-Z0-9._-].
// Reversible byte encoding into that set: [A-Za-z0-9-] kept, '_' ->
// '__', any other UTF-8 byte -> '_XX' (uppercase hex), 'void.' prefix.
const PROPERTY_KEY_PLAIN = /^[A-Za-z0-9-]$/;

export function encodePropertyKey(key) {
  let out = APP_PROPERTY_PREFIX;
  for (const byte of new TextEncoder().encode(String(key))) {
    const ch = String.fromCharCode(byte);
    if (PROPERTY_KEY_PLAIN.test(ch)) out += ch;
    else if (ch === '_') out += '__';
    else out += `_${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

// Null for anything encodePropertyKey could not have produced.
export function decodePropertyKey(encoded) {
  const s = String(encoded ?? '');
  if (!s.startsWith(APP_PROPERTY_PREFIX)) return null;
  const bytes = [];
  for (let i = APP_PROPERTY_PREFIX.length; i < s.length; i++) {
    const ch = s[i];
    if (ch !== '_') {
      if (!PROPERTY_KEY_PLAIN.test(ch)) return null;
      bytes.push(ch.charCodeAt(0));
    } else if (s[i + 1] === '_') {
      bytes.push(0x5f);
      i += 1;
    } else {
      const hex = s.slice(i + 1, i + 3);
      if (!/^[0-9A-F]{2}$/.test(hex)) return null;
      bytes.push(parseInt(hex, 16));
      i += 2;
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
}

// Site-scoped shared store. There is NO memory fallback: a degraded
// shared store must fail loudly (StoreError), never split-brain per
// container or installation. A get() resolves null only on a real 404
// — null means "unbound" upstream and triggers legacy migration, so a
// transient failure must never look like one. `requestJira` is
// injectable for tests: (routeObj, init) => { status, json() }.
// Read shape (CG-48): the live endpoint returns `value` as a JSON
// STRING, not the parsed object the docs' {key, value} shape suggests
// — v5.0.0 PUTs landed but every read-back was blind (indexAdd verify
// loops unsettled, trigger scan registry:0) because value?.issueKeys
// on a string is undefined. get() therefore accepts both shapes and
// logs store.value-string when the string path is taken, so live logs
// confirm which shape the endpoint really sends.
export function createAppPropertiesStore({ requestJira: injected,
                                           log = consoleLogger } = {}) {
  // Named requestJira with route`` literals at every call site so the
  // Forge scope lint sees the endpoints (read/write:app-data:jira).
  const requestJira = injected
    ?? ((routeObj, init) => api.asApp().requestJira(routeObj, init));
  const headers = { Accept: 'application/json',
                    'Content-Type': 'application/json' };
  const ok = (res) => res?.status >= 200 && res?.status < 300;
  const label = (op, key) => `app properties ${op}${key ? ` ${key}` : ''}`;
  const failed = (op, key, res) => new StoreError(
    `${label(op, key)} failed with ${res?.status}`,
    { status: res?.status ?? null, op, key });
  // A thrown transport error (network, or no Forge runtime) is a store
  // failure like any other status — typed, never swallowed.
  async function send(op, key, call) {
    try {
      return await call();
    } catch (e) {
      throw new StoreError(
        `${label(op, key)} unreachable: ${e?.message ?? e}`, { op, key });
    }
  }

  async function get(key) {
    const prop = encodePropertyKey(key);
    const res = await send('get', key, () => requestJira(
      route`/rest/forge/1/app/properties/${prop}`, { headers }));
    if (res?.status === 404) return null;
    if (!ok(res)) throw failed('get', key, res);
    let body;
    try {
      body = await res.json();
    } catch (e) {
      throw new StoreError(`app properties get ${key} returned unreadable JSON`,
        { status: res.status, op: 'get', key });
    }
    const value = body?.value ?? null;
    if (typeof value !== 'string') return value;
    // CG-48: string value = the JSON text we PUT, handed back
    // unparsed. A parse failure is a typed store error, never a
    // silent null (null means "unbound" upstream).
    log('store.value-string', { key });
    try {
      return JSON.parse(value);
    } catch (e) {
      throw new StoreError(
        `app properties get ${key} returned an unparseable string value`,
        { status: res.status, op: 'get', key });
    }
  }

  return {
    kind: () => 'app-properties',
    get,
    async set(key, value) {
      const body = JSON.stringify(value);
      if (typeof body !== 'string') {
        throw new StoreError(`app properties set ${key}: value is not JSON-serializable`,
          { op: 'set', key });
      }
      if (body.length > APP_PROPERTY_MAX_CHARS) {
        throw new StoreValueTooLargeError(key, body.length);
      }
      const prop = encodePropertyKey(key);
      const res = await send('set', key, () => requestJira(
        route`/rest/forge/1/app/properties/${prop}`,
        { method: 'PUT', headers, body }));
      if (!ok(res)) throw failed('set', key, res);
    },
    async delete(key) {
      const prop = encodePropertyKey(key);
      const res = await send('delete', key, () => requestJira(
        route`/rest/forge/1/app/properties/${prop}`,
        { method: 'DELETE', headers }));
      if (res?.status === 404) return;
      if (!ok(res)) throw failed('delete', key, res);
    },
    // No production path enumerates via list(); kept contract-correct.
    // At most APP_PROPERTY_LIST_MAX values are fetched; `.truncated`
    // says so when more matched. Values come through get(), so the
    // CG-48 string-value parsing applies here too.
    async list(prefix = '') {
      const res = await send('list', null, () => requestJira(
        route`/rest/forge/1/app/properties`, { headers }));
      if (!ok(res)) throw failed('list', null, res);
      let body;
      try {
        body = await res.json();
      } catch (e) {
        throw new StoreError('app properties list returned unreadable JSON',
          { status: res.status, op: 'list' });
      }
      const matched = (Array.isArray(body?.keys) ? body.keys : [])
        .map((k) => decodePropertyKey(k?.key))
        .filter((k) => k !== null && k.startsWith(prefix));
      const keys = matched.slice(0, APP_PROPERTY_LIST_MAX);
      const values = await mapWithConcurrency(keys,
        APP_PROPERTY_LIST_CONCURRENCY, (k) => get(k));
      // A key deleted between the listing and its read is simply gone.
      const out = keys.map((key, i) => ({ key, value: values[i] }))
        .filter((e) => e.value !== null);
      if (matched.length > keys.length) out.truncated = true;
      return out;
    },
  };
}

// --- service ----------------------------------------------------------------

const projectOf = (issueKey) => String(issueKey ?? '').split('-')[0] || null;
const PREMISE_TYPES = new Set(['field-threshold', 'set-equality',
  'state-assertion', 'evidence-anchor']);

// Fan-out bounds (CG-06): Forge functions are time-boxed and Atlassian
// rate-limits, so bulk paths never fire unbounded parallel snapshots.
// listVoided live-rechecks at most LIST_CONCURRENCY approvals at once;
// a page trigger re-evaluates at most PAGE_TRIGGER_MAX approvals per
// invocation and reports the remainder instead of dropping it silently.
const LIST_CONCURRENCY = 5;
const PAGE_TRIGGER_CONCURRENCY = 5;
const PAGE_TRIGGER_MAX = 50;
// Legacy-anchor routing scan (CG-45): on a page-index miss, at most this
// many approvals whose evidence anchors carry no pageId get a live
// snapshot fetched to resolve which page they guard. Bounded because
// each resolution is a full snapshot; overflow is reported, not silent.
const LEGACY_PAGE_SCAN_MAX = 10;

async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    });
  await Promise.all(workers);
  return out;
}

// CG-25 reopened (Round 2 A7): full server-side schema for a premise
// set, not just id/type/statement shape. The panel's proposals are
// caller-supplied JSON; before this, a binding could hide its real
// source, mode, or extract pattern behind a friendly statement and the
// service only re-derived the confirm tier. Now every binding field
// the engine will enforce is type-checked here, the set is capped at
// five, and the statement must render from the binding exactly — a
// drifted proposal is refused, never silently remapped.
const OPS = new Set(['<=', '<', '>=', '>', '==', '!=']);
const SET_SOURCES = new Set(['linkedIssues', 'labels']);
const ASSERTION_KINDS = new Set(['label-absent', 'label-present',
  'link-type-absent', 'field-equals']);

function validateBinding(p) {
  const b = p.binding;
  const bad = (why) => `premise ${p.id}: ${why}`;
  switch (p.type) {
    case 'field-threshold':
      if (typeof b.field !== 'string' || !b.field) return bad('field-threshold needs a field name');
      if (!OPS.has(b.op)) return bad(`unknown operator ${b.op}`);
      if (typeof b.value !== 'number' || !Number.isFinite(b.value)) {
        return bad('field-threshold bound must be a finite number');
      }
      return null;
    case 'set-equality':
      if (!SET_SOURCES.has(b.source)) return bad(`unknown set source ${b.source}`);
      if (b.mode !== undefined && b.mode !== 'exact' && b.mode !== 'subset') {
        return bad(`unknown set mode ${b.mode}`);
      }
      if (!Array.isArray(b.expected) || !b.expected.length
          || !b.expected.every((x) => typeof x === 'string')) {
        return bad('set-equality expected must be a non-empty list of issue keys / labels');
      }
      return null;
    case 'state-assertion':
      if (!ASSERTION_KINDS.has(b.kind)) return bad(`unknown assertion kind ${b.kind}`);
      if (typeof b.value !== 'string' || !b.value) return bad('state-assertion needs a value');
      if (b.kind === 'field-equals'
          && (typeof b.field !== 'string' || !b.field)) {
        return bad('field-equals needs a field name');
      }
      return null;
    case 'evidence-anchor': {
      if (typeof b.anchorId !== 'string' || !b.anchorId) return bad('evidence-anchor needs an anchorId');
      if (b.mode !== 'extract-threshold' && b.mode !== 'hash') {
        return bad(`unknown anchor mode ${b.mode}`);
      }
      // A7 (Dot R2): the anchor and the page it is read from are one
      // fact. A binding whose pageId disagrees with its anchorId would
      // record one page's content under another page's anchor.
      const anchorPageId = parseAnchorId(b.anchorId).pageId;
      if (anchorPageId && b.pageId !== undefined && b.pageId !== null
          && String(b.pageId) !== anchorPageId) {
        return bad(`binding pageId ${b.pageId} disagrees with anchorId page ${anchorPageId}`);
      }
      if (b.mode === 'extract-threshold') {
        if (typeof b.pattern !== 'string' || !b.pattern) return bad('extract-threshold needs a pattern');
        try { new RegExp(b.pattern); } catch { return bad('extract-threshold pattern does not compile'); }
        if (!OPS.has(b.op)) return bad(`unknown operator ${b.op}`);
        if (typeof b.value !== 'number' || !Number.isFinite(b.value)) {
          return bad('extract-threshold bound must be a finite number');
        }
        // A7 (Dot R2): a caller-supplied pattern is not trusted. The
        // statement names a label; the only pattern the server signs
        // is the canonical one rebuilt from that label (resolvePremises
        // rebuilds it; this check is the backstop), so a premise that
        // says "refund cap" cannot quietly extract "budget".
        if (typeof b.label !== 'string' || !b.label) {
          return bad('extract-threshold needs a label');
        }
        if (b.pattern !== evidencePattern(b.label)) {
          return bad('extract-threshold pattern is not the canonical pattern for its label');
        }
      }
      return null;
    }
    default:
      return bad(`unknown premise type: ${p.type}`);
  }
}

// A7 (Dot R2): before a premise is signed, the server rebuilds the
// parts a caller must not be trusted to supply. For an
// extract-threshold anchor, the extraction pattern is regenerated
// from the premise's own label — the same label the statement renders
// — and the pageId is taken from the anchorId when the anchor carries
// one. A forged pattern (statement says "refund cap", pattern reads
// "budget") is replaced by the canonical one, not signed.
function canonicalPremise(p) {
  if (!p || typeof p !== 'object' || p.type !== 'evidence-anchor'
      || p.binding?.mode !== 'extract-threshold') return p;
  const b = { ...p.binding };
  if (typeof b.label === 'string' && b.label) {
    b.pattern = evidencePattern(b.label);
  }
  const anchorPageId = parseAnchorId(b.anchorId ?? '').pageId;
  if (anchorPageId && (b.pageId === undefined || b.pageId === null)) {
    b.pageId = anchorPageId;
  }
  return { ...p, binding: b };
}

function validatePremises(premises) {
  if (!Array.isArray(premises) || !premises.length) {
    return 'no premises selected; an approval with none signed is unbound, not bound';
  }
  if (premises.length > 5) {
    return `at most 5 premises can be signed (got ${premises.length})`;
  }
  const ids = new Set();
  for (const p of premises) {
    if (!p?.id || ids.has(p.id)) return `premise ids must be present and unique (${p?.id})`;
    ids.add(p.id);
    if (!PREMISE_TYPES.has(p.type)) return `unknown premise type: ${p.type}`;
    if (!p.binding || typeof p.binding !== 'object') return `premise ${p.id} has no binding`;
    if (typeof p.statement !== 'string' || !p.statement) return `premise ${p.id} has no statement`;
    const schemaError = validateBinding(p);
    if (schemaError) return schemaError;
  }
  // CG-25: the signed statement must be the one the binding renders to,
  // so what the approver read is exactly what gets enforced.
  for (const p of premises) {
    if (p.statement !== statementFor(p)) {
      return `premise ${p.id} statement does not match its binding`;
    }
  }
  return null;
}

// Minimal structured logging (CG-43): one line per trigger / persist
// decision, `[void] {"evt":...}`, so `forge logs` can tell "trigger never
// fired" from "fired and skipped" from "fired and appended". Keys,
// verdicts and decisions only — never snapshots, premises or secrets.
export function consoleLogger(evt, fields = {}) {
  // `npm test` sets VOID_QUIET_LOGS=1; the deployed runtime never does.
  if (globalThis.process?.env?.VOID_QUIET_LOGS === '1') return;
  try {
    console.log(`[void] ${JSON.stringify({ evt, ...fields })}`);
  } catch { /* logging must never break a trigger */ }
}

export function createService({ client = atlassian, seedClient = null,
                                userClient = null,
                                store = createAppPropertiesStore(),
                                legacyStore = null,
                                now = () => new Date().toISOString(),
                                log = consoleLogger } = {}) {
  const approvalKey = (issueKey) => `approval:${issueKey}`;
  // Access probes for the Rovo/MCP actions run as the calling user
  // (CG-24). Tests inject one fake for both identities.
  const accessClient = userClient ?? client;

  // Shared-store size policy for approval records (CG-47): over the
  // strip threshold the last snapshot goes (unattested-diff degrades
  // for one cycle); the signed record, premises and audit chain are
  // never cut. Returns the possibly-stripped record and its size.
  function fitApproval(approval) {
    let chars = JSON.stringify(approval).length;
    if (chars > APP_PROPERTY_STRIP_CHARS && approval?.lastSnapshot) {
      approval = { ...approval, lastSnapshot: null };
      chars = JSON.stringify(approval).length;
    }
    return { approval, chars };
  }

  // Legacy KVS -> shared migration (CG-47). A shared miss falls back to
  // this installation's KVS and writes the value through, so the other
  // installation sees it from then on. Store failures propagate: only a
  // real miss in both stores is null. A value that cannot fit is logged
  // and served from legacy unwritten — a read must not crash on
  // migration, and nothing is ever silently truncated.
  async function getSharedOrLegacy(key) {
    const shared = await store.get(key);
    if (shared !== null && shared !== undefined) return shared;
    if (!legacyStore) return null;
    const legacy = await legacyStore.get(key);
    if (legacy === null || legacy === undefined) return null;
    const isApproval = key.startsWith('approval:');
    const { approval: value, chars } = isApproval
      ? fitApproval(legacy)
      : { approval: legacy, chars: JSON.stringify(legacy).length };
    if (chars > APP_PROPERTY_MAX_CHARS) {
      log('store.migrate-oversized', { key, chars });
      return legacy;
    }
    // Another invocation may have migrated (and since appended) while
    // this one was reading legacy: never write the older copy over it.
    const raced = await store.get(key);
    if (raced !== null && raced !== undefined) return raced;
    try {
      await store.set(key, value);
    } catch (e) {
      log('store.migrate-failed', { key, code: e?.code ?? null,
                                    status: e?.status ?? null });
      return legacy;
    }
    log('store.migrated', { key });
    return value;
  }

  async function getApproval(issueKey) {
    return issueKey ? getSharedOrLegacy(approvalKey(issueKey)) : null;
  }

  // Registry membership: `index:page:123` holds { issueKeys }, read via
  // get() from the shared store only — registries are not migrated; a
  // legacy record re-registers on its first panel read (ensureRegistered).
  // Writes are read-modify-write; the store has no CAS, so each write
  // verifies its own change landed, waits a tick, and verifies again: a concurrent
  // writer working from a stale read can clobber this update between
  // write and check, and the second look catches that ordering and
  // re-unions. Bounded retries; if it still has not settled, that is
  // logged, never silent, and the self-heal paths (panel read, trigger
  // scan, next putApproval) re-add the member.
  const tick = () => new Promise((r) => setTimeout(r, 0));
  async function indexMembers(indexKey) {
    const value = await store.get(indexKey);
    const keys = Array.isArray(value?.issueKeys) ? value.issueKeys : [];
    return [...new Set(keys.filter(Boolean))];
  }
  async function indexAdd(indexKey, issueKey) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const members = await indexMembers(indexKey);
      if (!members.includes(issueKey)) {
        await store.set(indexKey, { issueKeys: [...members, issueKey] });
      }
      if (!(await indexMembers(indexKey)).includes(issueKey)) continue;
      await tick();
      if ((await indexMembers(indexKey)).includes(issueKey)) return;
    }
    log('index.add-unsettled', { indexKey, issueKey });
  }
  async function indexRemove(indexKey, issueKey) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const members = await indexMembers(indexKey);
      if (members.includes(issueKey)) {
        await store.set(indexKey,
          { issueKeys: members.filter((k) => k !== issueKey) });
      }
      if ((await indexMembers(indexKey)).includes(issueKey)) continue;
      await tick();
      if (!(await indexMembers(indexKey)).includes(issueKey)) return;
    }
    log('index.remove-unsettled', { indexKey, issueKey });
  }

  // Every approval the registry knows about, records loaded. This is
  // the only enumeration source (CG-46); registry order is preserved
  // so bounded scans cut deterministically.
  async function allApprovals() {
    const keys = await indexMembers('index:approvals');
    const loaded = await mapWithConcurrency(keys, LIST_CONCURRENCY,
      async (k) => getApproval(k));
    return { keys, records: loaded.filter((a) => a?.issueKey) };
  }

  // Persist + maintain project/page indexes. `previous` lets page-index
  // entries be dropped when a redecide moves the evidence.
  async function putApproval(approval, previous = null) {
    // App property values cap at 32,768 chars (CG-47). A huge evidence
    // page in lastSnapshot must not make the approval unwritable: the
    // snapshot is dropped first. If the signed record alone is still
    // over the cap the write is refused with a typed error — the audit
    // chain and premises are never truncated to make it fit.
    const fitted = fitApproval(approval);
    if (fitted.chars > APP_PROPERTY_MAX_CHARS) {
      log('store.record-oversized', { issueKey: approval.issueKey,
                                      chars: fitted.chars });
      throw new StoreValueTooLargeError(approvalKey(approval.issueKey),
                                        fitted.chars);
    }
    approval = fitted.approval;
    await store.set(approvalKey(approval.issueKey), approval);
    // Global registry first (CG-46): every write path — seed, bind,
    // redecide, flip persist — registers the approval for enumeration.
    await indexAdd('index:approvals', approval.issueKey);
    await indexAdd(`index:project:${projectOf(approval.issueKey)}`, approval.issueKey);
    const pages = approvalPageIds(approval);
    for (const pageId of pages) await indexAdd(`index:page:${pageId}`, approval.issueKey);
    for (const pageId of approvalPageIds(previous)) {
      if (!pages.includes(pageId)) await indexRemove(`index:page:${pageId}`, approval.issueKey);
    }
    return approval;
  }

  // Project registry first; rebuild from the global registry when empty
  // (project index lost, or approvals registered before it existed).
  async function projectIssueKeys(projectKey) {
    const members = await indexMembers(`index:project:${projectKey}`);
    if (members.length) return members;
    const { records } = await allApprovals();
    const scanned = records
      .map((a) => a.issueKey)
      .filter((k) => projectOf(k) === projectKey);
    for (const k of scanned) await indexAdd(`index:project:${projectKey}`, k);
    return scanned;
  }

  // A pre-2026-12-16 approval can sign an evidence anchor that names no
  // page anywhere: anchorId 'spec#refund-policy', no binding.pageId, no
  // evidencePages. approvalPageIds() therefore returns [] for it, no
  // page-index entry is ever written, and the record scan below cannot
  // match it either — the page trigger routed to zero while the panel
  // (which resolves the legacy anchor against the issue's linked pages
  // at fetch time) evaluated it fine (CG-45).
  const hasLegacyAnchor = (approval) => (approval?.premises ?? []).some(
    (p) => p.type === 'evidence-anchor' && !p.binding?.pageId
      && !parseAnchorId(p.binding?.anchorId).pageId);

  // Self-healing backfill: registry entries for the pages this
  // approval's premise anchors actually resolved to in a live
  // snapshot. Registry writes only — never a record rewrite, so no CAS
  // race with a concurrent audit append, and no audit entry of its own.
  async function backfillPageIndex(approval, live) {
    const pages = [...new Set(
      Object.values(live?.meta?.anchorPages ?? {}).map(String))];
    for (const p of pages) await indexAdd(`index:page:${p}`, approval.issueKey);
    return pages;
  }

  // Panel-read registration (CG-46): a record written before registries
  // existed (the live Dec-16 demo approval) is invisible to trigger
  // routing and listVoided until something registers it. A read that
  // loaded the record ensures global + project + page registry entries
  // — flip or no flip, snapshot or not (page ids from the record
  // itself, plus anchor-resolved pages when a snapshot was fetched).
  // Registry writes only; never an audit entry.
  async function ensureRegistered(approval, live) {
    await indexAdd('index:approvals', approval.issueKey);
    await indexAdd(`index:project:${projectOf(approval.issueKey)}`,
                   approval.issueKey);
    for (const p of approvalPageIds(approval)) {
      await indexAdd(`index:page:${p}`, approval.issueKey);
    }
    if (live?.snapshot) await backfillPageIndex(approval, live);
  }

  async function pageIssueKeys(pageId) {
    const pid = String(pageId);
    const members = await indexMembers(`index:page:${pid}`);
    if (members.length) return members;
    // Index miss: rebuild from the registered approval records. Direct
    // matches (evidencePages / modern anchor bindings) need no fetch.
    // Legacy records (above) can only be matched by resolving their
    // anchor against a live snapshot — bounded, and every resolution
    // backfills the registry so the next trigger for that page is a
    // plain hit. A registered legacy approval routes with no panel
    // read; an unregistered pre-registry record cannot be discovered
    // here at all (CG-46) and heals on its first panel read instead.
    const { keys, records } = await allApprovals();
    // Routing diagnostics (CG-45/CG-46): why a page trigger matched
    // nothing must be answerable from logs alone. Keys and page ids only.
    log('trigger.page.scan', { pageId: pid, registry: keys.length,
      records: records.length,
      summary: records.slice(0, 10).map((a) => ({
        issueKey: a.issueKey, pageIds: approvalPageIds(a),
        legacy: hasLegacyAnchor(a) })) });
    const matched = new Set(records
      .filter((a) => approvalPageIds(a).includes(pid))
      .map((a) => a.issueKey));
    const candidates = records.filter(
      (a) => !matched.has(a.issueKey) && hasLegacyAnchor(a));
    const batch = candidates.slice(0, LEGACY_PAGE_SCAN_MAX);
    let legacyMatched = 0;
    await mapWithConcurrency(batch, PAGE_TRIGGER_CONCURRENCY, async (a) => {
      try {
        const live = await liveSnapshot(a, a.issueKey);
        const resolved = await backfillPageIndex(a, live);
        if (resolved.includes(pid)) { matched.add(a.issueKey); legacyMatched++; }
      } catch { /* one unresolvable candidate must not block routing */ }
    });
    const scanned = [...matched];
    for (const k of scanned) await indexAdd(`index:page:${pid}`, k);
    if (batch.length) {
      scanned.legacyScanned = batch.length;
      scanned.legacyMatched = legacyMatched;
    }
    if (candidates.length > batch.length) {
      scanned.truncated = true;
      scanned.legacyScanTruncated = candidates.length - batch.length;
    }
    return scanned;
  }

  // Live snapshot, or a classified failure. Never the stored snapshot.
  // unreachable = the issue is permanently gone (404/410): fail closed.
  // checkFailed = transient (429/5xx/network): no verdict may be taken.
  async function liveSnapshot(approval, issueKey, opts = {}) {
    try {
      const { snapshot, meta } = await client.fetchSnapshot(issueKey,
        { approval, evidencePageIds: opts.evidencePageIds });
      return { snapshot, meta, unreachable: null, checkFailed: null };
    } catch (e) {
      if (!(e instanceof SnapshotUnavailable)) throw e;
      const permanent = e.status === 404 || e.status === 410;
      return { snapshot: null,
               unreachable: permanent ? e.message : null,
               checkFailed: permanent ? null : e.message,
               meta: { source: permanent ? 'unreachable' : 'check-failed',
                       issueKey, fetchedAt: now(),
                       evidencePages: [], warnings: [e.message] } };
    }
  }

  function verdictPayload(approval, live, extra = {}) {
    if (!approval) {
      return { verdict: 'unbound', premises: [], voidReasons: [],
        coverage: { bound: 0, proposed: extra.proposals?.length ?? 0,
          safe: 0, review: 0,
          unguarded: (extra.proposals ?? []).map((p) => p.statement) },
        note: 'No premises were signed for this issue. VOID is not guarding it.',
        snapshotMeta: live?.meta ?? null,
        ...(live?.unreachable ? { error: live.unreachable } : {}), ...extra };
    }
    const base = { issueKey: approval.issueKey, approver: approval.approver,
      approvedAt: approval.approvedAt, coverage: approval.coverage,
      confirmation: approval.confirmation ?? null,
      auditChain: approval.auditChain,
      // The chain is verified on every read, not just claimed (CG-32):
      // a tampered or truncated stored record surfaces as false here.
      // Verification is key-order independent and accepts the pre-CG-42
      // hash format (see engine auditChainFailureIndex).
      auditChainValid: verifyAuditChain(approval),
      ...(verifyAuditChain(approval) ? {}
        : { auditChainFailedAt: auditChainFailureIndex(approval) }),
      snapshotMeta: live.meta, ...extra };
    if (live.unreachable) {
      // Issue itself permanently unreadable: every premise is
      // unreachable evidence.
      return { ...base, verdict: 'void',
        premises: approval.premises.map((p) => ({ premiseId: p.id,
          statement: p.statement, type: p.type, holds: false,
          unreachable: true, currentValue: null, detail: live.unreachable })),
        voidReasons: approval.premises.map((p) => ({ premiseId: p.id,
          statement: p.statement, change: live.unreachable,
          detail: live.unreachable, unreachable: true })) };
    }
    if (live.checkFailed) {
      // The check itself failed transiently: no premise was evaluated,
      // so no verdict is claimed. The stored verdict in `approval`
      // stands; consumers key on verdict === 'check-failed'.
      return { ...base, verdict: 'check-failed', checkFailed: live.checkFailed,
        storedVerdict: approval.verdict,
        premises: approval.premises.map((p) => ({ premiseId: p.id,
          statement: p.statement, type: p.type, holds: false,
          transient: true, currentValue: null,
          detail: `not checked: ${live.checkFailed}` })),
        voidReasons: [] };
    }
    const r = evaluateApproval(approval, live.snapshot);
    return { ...base, verdict: r.verdict, premises: r.results,
             voidReasons: r.voidReasons };
  }

  async function proposalsFor(issueKey, approval, opts = {}) {
    const live = await liveSnapshot(approval, issueKey, opts);
    if (live.unreachable || live.checkFailed) return { live, proposals: [] };
    return { live, proposals: proposePremises(live.snapshot) };
  }

  // Resolve the premises a confirm/redecide call signs: either full
  // (possibly panel-edited) premise objects, or ids picked from a fresh
  // proposal run against the same snapshot that will capture them.
  // Every premise that will be signed is re-stamped with the server's
  // own tier (CG-25): a client-sent confirmTier is overwritten, never read.
  const serverTier = (p) => {
    const { tier, reason } = classifyPremise(p);
    return { ...canonicalPremise(p), confirmTier: tier, tierReason: reason };
  };

  async function resolvePremises(payload, live) {
    if (Array.isArray(payload.premises) && payload.premises.length) {
      // Hand-built premise set: no shown-proposal list to diff against,
      // so the mode is manual and only caller-declared declines record.
      return { premises: payload.premises.map((p) => (p && typeof p === 'object' ? serverTier(p) : p)),
               proposedCount: payload.proposedCount ?? payload.premises.length,
               declined: payload.declined ?? [], confirmationMode: 'manual' };
    }
    // Prefer the proposals the panel showed the approver: ids from a
    // fresh run could silently remap if the snapshot moved in between.
    const proposals = Array.isArray(payload.proposals) && payload.proposals.length
      ? payload.proposals : proposePremises(live.snapshot);
    const selected = new Set(payload.selectedIds ?? []);
    const premises = proposals.filter((p) => selected.has(p.id)).map(serverTier);
    const declined = proposals.filter((p) => !selected.has(p.id));
    // The mode is derived, never taken from the client: 'confirm-all-safe'
    // is recorded only when the signed set is exactly the safe tier of
    // what was shown. Claiming it while also signing review premises (or
    // skipping a safe one) records as manual — accountability cannot be
    // laundered through a label. Tiers come from classifyPremise only;
    // a confirmTier on a client proposal is ignored (CG-25).
    const safeIds = proposals.filter((p) => classifyPremise(p).tier === 'safe')
      .map((p) => p.id);
    const confirmationMode = safeIds.length
      && safeIds.length === premises.length
      && safeIds.every((id) => selected.has(id))
      ? 'confirm-all-safe' : 'manual';
    return { premises, proposedCount: payload.proposedCount ?? proposals.length,
             proposals, declined, confirmationMode };
  }

  // Identity comes only from the Forge resolver context (CG-23). A
  // payload `approver` is caller-controlled and ignored entirely, as is
  // any client-supplied display name.
  function approverFrom(context) {
    const accountId = context?.accountId ?? context?.extension?.accountId ?? null;
    if (!accountId) return null;
    return { accountId, displayName: accountId };
  }

  // --- resolver ops ---------------------------------------------------------

  // The seeded demo approval's verdict, evaluated live right now — never
  // the verdict stored at seed time, which goes stale the moment someone
  // edits the demo spec (that edit is the demo). Null when nothing was
  // seeded or the viewer is already on the seeded issue.
  async function seededDemoSummary(currentIssueKey) {
    // Migrating read (CG-47): a pre-migration seed must still count, or
    // the panel would offer a second seed.
    const seed = await getSharedOrLegacy('seed:demo');
    const seededKey = seed?.created?.issueKey;
    if (!seededKey || seededKey === currentIssueKey) return null;
    const approval = await getApproval(seededKey);
    if (!approval) return { issueKey: seededKey, verdict: 'unknown',
      note: 'Demo was seeded but its approval record is missing.' };
    const live = await liveSnapshot(approval, seededKey,
      { evidencePageIds: approval.evidencePages });
    // Same read-path guarantees as getVerdict: registration backfill
    // (CG-45/CG-46) and flip persistence (CG-43), so the demo's audit
    // history matches what is shown and the trigger can route to it.
    await ensureRegistered(approval, live);
    const p = await persistIfFlipped(seededKey, approval,
      live, 'seeded-demo-read');
    const pLive = p.attemptLive ?? live;
    const v = verdictPayload(p.approval, pLive);
    // No Rovo prompt here (CG-44): Rovo sessions on the demo site have
    // no VOID actions (app.rovo not enabled, CG-05), so a suggested Rovo
    // question would be a promise the product cannot keep.
    return { issueKey: seededKey, verdict: v.verdict, premises: v.premises,
             voidReasons: v.voidReasons, coverage: v.coverage,
             approver: v.approver, approvedAt: v.approvedAt,
             projectKey: seed.created.projectKey ?? projectOf(seededKey),
             specPageId: seed.created.pageId ?? null,
             specPageTitle: seed.created.pageTitle ?? null,
             ...(pLive.unreachable ? { error: pLive.unreachable } : {}) };
  }

  // Would persisting this live result be a void/heal transition? Only a
  // real flip qualifies: transient check failures (whole-issue or
  // per-evidence) never do, so reads cannot spam check-failed entries,
  // and still-void / still-valid reads write nothing.
  function flipDue(approval, live) {
    if (!approval?.premises?.length || live.checkFailed) return false;
    if (live.unreachable) return approval.verdict !== 'void';
    const v = evaluateApproval(approval, live.snapshot).verdict;
    return (v === 'void' && approval.verdict !== 'void')
      || (v === 'valid' && approval.verdict === 'void');
  }

  // Read-path persistence (CG-43). The panel verdict is a live
  // evaluation; before this, a read could show VOID while the stored
  // record (and the audit chain) still said valid, and the void was only
  // recorded if a product trigger happened to fire and route — which on
  // the live site 12/17 it observably did not (history stayed at 5
  // entries through a void and a heal). Now a read that sees a flip
  // persists it through the same CAS-guarded path the triggers use, from
  // the snapshot it already fetched. Exactly-once holds across paths:
  // whichever of read / trigger lands first appends 'voided' (or
  // 'healed'); the other then sees the stored verdict already flipped
  // and records still-void / still-valid, which append nothing. Two
  // concurrent writers from the same base are serialized by the CAS
  // retry, and the loser re-derives from the winner's record.
  // One return contract on every branch (closeout A3):
  // { approval, attemptLive, generation, persisted, persistWarning,
  // conflict } — the record, the snapshot it was judged against, and
  // that record's generation, always from the SAME attempt. Callers
  // render payloads from these three together, never from a snapshot
  // fetched before the persist ran: a CAS retry inside
  // persistEvaluation re-fetches the snapshot, and its attemptLive is
  // the only one the returned record was actually judged against.
  // The no-flip branch carries the generation too, so a quiet read is
  // stamped with the generation it reports.
  async function persistIfFlipped(issueKey, approval, live, origin) {
    if (!flipDue(approval, live)) {
      return { approval, attemptLive: live,
               generation: generationOf(approval),
               persisted: false, persistWarning: null, conflict: false };
    }
    const out = await persistEvaluation(issueKey, approval, live,
      { at: now(), changedBy: null, sourceRef: `${origin}:${issueKey}` }, origin);
    if (out.conflict) {
      return { approval, attemptLive: live,
               generation: generationOf(approval),
               persisted: false, persistWarning: null, conflict: true };
    }
    return { approval: out.next, attemptLive: out.attemptLive ?? live,
             generation: out.generation ?? generationOf(out.next),
             persisted: true, event: out.event,
             persistWarning: out.persistWarning ?? null, conflict: false,
             ...(out.unattested !== undefined
               ? { unattested: out.unattested } : {}) };
  }

  async function getVerdict(payload = {}, context = {}) {
    const issueKey = payload.issueKey ?? context?.extension?.issue?.key;
    if (!issueKey) return { error: 'issueKey required' };
    const approval = await getApproval(issueKey);
    const { live, proposals } = await proposalsFor(issueKey, approval);
    if (approval) {
      // CG-45/CG-46: a read registers this approval (global, project,
      // page registries), flip or no flip — a pre-registry legacy
      // record becomes trigger-routable after one panel read even when
      // nothing changed.
      await ensureRegistered(approval, live);
      const p = await persistIfFlipped(issueKey, approval, live, 'panel-read');
      // Closeout A3: verdict, premise evidence, audit head and the
      // Checked stamp all come from the attempt persistIfFlipped
      // actually ran — its record, its snapshot, its generation.
      // Rendering the pre-persist `live` beside a retried record
      // mixed two generations into one payload. Proposals follow the
      // same snapshot: recomputed when the attempt moved past the
      // one they were proposed from.
      const pLive = p.attemptLive ?? live;
      const pProposals = pLive === live ? proposals
        : (pLive.snapshot ? proposePremises(pLive.snapshot) : []);
      return verdictPayload(p.approval, pLive, { issueKey,
        proposals: pProposals,
        ...(p.generation ? { generation: p.generation } : {}),
        ...(p.persisted ? { event: p.event, persistedOnRead: true } : {}),
        ...(p.persistWarning ? { persistWarning: p.persistWarning } : {}),
        ...(p.conflict ? { persistWarning:
          'verdict changed but could not be recorded (concurrent writes); press Re-evaluate' } : {}) });
    }
    // Cold start: say whether this site has ever seen VOID guard anything.
    // firstRun -> panel leads with the one-click seed; otherwise the
    // seeded demo's live verdict rides along so a first verdict is
    // visible without navigating to another issue.
    const seededDemo = await seededDemoSummary(issueKey);
    return verdictPayload(null, live,
      { issueKey, proposals, firstRun: !seededDemo, seededDemo });
  }

  // bindPremises { mode:'propose' } -> proposals from the live snapshot.
  // bindPremises { mode:'confirm', selectedIds|premises } -> sign them.
  // Confirming over an existing binding is refused; that is redecide.
  async function bindPremises(payload = {}, context = {}) {
    const issueKey = payload.issueKey ?? context?.extension?.issue?.key;
    if (!issueKey) return { error: 'issueKey required' };
    const existing = await getApproval(issueKey);
    if (payload.mode !== 'confirm') {
      const { live, proposals } = await proposalsFor(issueKey, existing);
      return { issueKey, mode: 'propose', proposals,
               alreadyBound: Boolean(existing?.premises?.length),
               snapshotMeta: live.meta,
               ...(live.unreachable ? { error: live.unreachable } : {}) };
    }
    if (existing?.premises?.length) {
      return { error: `${issueKey} already has signed premises; use redecide` };
    }
    const approver = approverFrom(context);
    if (!approver) return { error: 'approver accountId required (resolver context)' };
    const live = await liveSnapshot(existing, issueKey);
    if (live.unreachable) return { error: `cannot bind against unreadable issue: ${live.unreachable}` };
    if (live.checkFailed) return { error: `cannot bind right now — the issue check failed transiently, retry shortly: ${live.checkFailed}` };
    const { premises, proposedCount, declined, confirmationMode } =
      await resolvePremises(payload, live);
    const invalid = validatePremises(premises);
    if (invalid) return { error: invalid };
    let approval;
    try {
      approval = createApproval({
        approvalId: `appr_${issueKey.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_${Date.now().toString(36)}`,
        issueKey, approver, premises, proposedCount,
        snapshot: live.snapshot, at: now(), confirmationMode, declined,
      });
    } catch (e) {
      return { error: `premise capture failed (evidence unreachable?): ${e.message}` };
    }
    approval.evidencePages = live.meta.evidencePages.map((p) => p.pageId);
    approval.lastSnapshot = live.snapshot;
    await putApproval(approval, existing);
    return verdictPayload(approval, live, { proposals: [] });
  }

  async function redecide(payload = {}, context = {}) {
    const issueKey = payload.issueKey ?? context?.extension?.issue?.key;
    if (!issueKey) return { error: 'issueKey required' };
    const existing = await getApproval(issueKey);
    if (!existing) return { error: `${issueKey} has no approval to re-decide; use bindPremises` };
    const actor = approverFrom(context);
    if (!actor) return { error: 're-decider identity required (resolver context)' };
    if (existing.approver?.accountId
        && actor.accountId !== existing.approver.accountId
        && !existing.approver.accountId.startsWith('app:')) {
      return { error: `only the original approver (${existing.approver.displayName}) can re-decide ${issueKey}` };
    }
    const live = await liveSnapshot(existing, issueKey);
    if (live.unreachable) return { error: `cannot re-decide against unreadable issue: ${live.unreachable}` };
    if (live.checkFailed) return { error: `cannot re-decide right now — the issue check failed transiently, retry shortly: ${live.checkFailed}` };
    const { premises, proposedCount, declined, confirmationMode } =
      await resolvePremises(payload, live);
    const invalid = validatePremises(premises);
    if (invalid) return { error: invalid };
    let next;
    try {
      next = engineRedecide(existing,
        { premises, proposedCount, snapshot: live.snapshot, at: now(),
          confirmationMode, declined });
    } catch (e) {
      return { error: `premise capture failed (evidence unreachable?): ${e.message}` };
    }
    next.evidencePages = live.meta.evidencePages.map((p) => p.pageId);
    next.lastSnapshot = live.snapshot;
    // A3: a re-decision rewrites premises and confirmation, so it must
    // build on the chain head it read — if another writer landed
    // meanwhile, refuse rather than erase their entry.
    const current = await getApproval(issueKey);
    if ((current?.auditChain?.at(-1)?.hash ?? null)
        !== (existing.auditChain?.at(-1)?.hash ?? null)) {
      return { error: 'the record changed while this re-decision was being '
        + 'prepared; press Re-decide again so it builds on the current history' };
    }
    await putApproval(next, existing);
    return verdictPayload(next, live, { proposals: proposePremises(live.snapshot) });
  }

  // Re-evaluate and persist the transition (void/heal) with audit entry.
  //
  // Compare-and-set by audit-chain head (CG-31): the store has no atomic CAS,
  // so the next record is produced from the record read at attempt
  // start, and just before writing, the stored record is re-read. If
  // its last audit hash no longer matches the base this attempt
  // computed from, a concurrent writer landed in between — the attempt
  // is discarded and retried from the fresh record, so a heal can
  // never silently overwrite a void (or vice versa). After 3 lost
  // races the write is refused with a conflict marker rather than
  // landing blind.
  async function reevaluate(payload = {}, context = {}) {
    const issueKey = payload.issueKey ?? context?.extension?.issue?.key;
    if (!issueKey) return { error: 'issueKey required' };
    const approval = await getApproval(issueKey);
    if (!approval) {
      log('reevaluate', { issueKey, outcome: 'no-approval' });
      return verdictPayload(null, await liveSnapshot(null, issueKey),
                            { issueKey });
    }
    const live = await liveSnapshot(approval, issueKey);
    const meta = { at: now(), changedBy: payload.changedBy ?? null,
                   sourceRef: payload.sourceRef ?? null };
    const out = await persistEvaluation(issueKey, approval, live, meta,
      payload.origin ?? 'reevaluate');
    if (out.conflict) {
      return { ...verdictPayload(approval, live),
               error: 'write conflict: concurrent updates kept winning; verdict not persisted' };
    }
    // The payload is built from the record the winning attempt actually
    // produced and the snapshot that attempt evaluated (Dot R2 A3) —
    // never from the stale base this call started with.
    return { ...verdictPayload(out.next, out.attemptLive ?? live),
             event: out.event,
             ...(out.generation ? { generation: out.generation } : {}),
             ...(out.persistWarning ? { persistWarning: out.persistWarning } : {}),
             ...(out.unattested !== undefined
               ? { unattestedChanges: out.unattested } : {}) };
  }

  // The one persisting path for evaluations (reevaluate, triggers, and
  // the read-path flip in getVerdict). Returns { next, event,
  // attemptLive, generation, unattested } or { conflict: true }.
  //
  // CG-31/CG-43 reopened (Round 2 A3), widened by Dot's Round-2
  // review: the Round-2 loop still wrote the whole record for a
  // no-transition evaluation whenever the snapshot had changed, so a
  // slow writer whose read was still-valid at $900 could land after a
  // concurrent VOID at $5,000 and erase it — stored valid, chain back
  // to [capture], no warning on either side. A retry could also land
  // a flip computed from a snapshot older than the record it
  // overwrote. The rules now:
  //   1. A no-transition evaluation (still-valid, still-void) NEVER
  //      writes the authoritative record. A changed snapshot is kept
  //      as a non-authoritative observation under its own key; the
  //      signed record's lastSnapshot advances only on transitions.
  //      The cost is repeated unattested-change notes, never lost
  //      history. (CG-47's size cap is unaffected: fitApproval strips
  //      the snapshot on any write that does happen, and a record
  //      that never writes keeps its previous, already-fitting one.)
  //   2. A verdict flip lands only when the record has not moved
  //      since this attempt read it. A retry re-fetches the snapshot
  //      as well as the base; if the record moved AND the fresh
  //      evaluation would flip the winner's verdict, the write is
  //      refused as a conflict rather than landed from a possibly
  //      stale read — the next fresh evaluation decides.
  //   3. Transition writes are read back. If what landed is not what
  //      was computed, the caller gets a persistWarning instead of
  //      the panel claiming a transition was recorded.
  // What this does NOT give: redecide, check-failed appends and two
  // genuine transitions racing still resolve last-write-wins at the
  // store, and an observed transition can be lost that way; deleting
  // the newest audit entries is still undetectable. Both stay open
  // on the register, and the copy says so.
  const generationOf = (rec) => ({
    chainLength: rec?.auditChain?.length ?? 0,
    head: rec?.auditChain?.at(-1)?.hash ?? null });

  async function persistEvaluation(issueKey, approval, live, meta, origin) {
    const liveKind = live.checkFailed ? 'check-failed'
      : live.unreachable ? 'unreachable' : 'snapshot';
    let attemptLive = live;
    for (let attempt = 0; attempt < 3; attempt++) {
      const base = attempt === 0 ? approval : await getApproval(issueKey);
      if (!base) break;
      if (attempt > 0) {
        const fresh = await liveSnapshot(base, issueKey);
        if (fresh.checkFailed) {
          log('reevaluate.retry-aborted', { issueKey, origin, attempt,
            reason: 'evidence re-fetch failed transiently' });
          return { conflict: true };
        }
        attemptLive = fresh;
      }
      const baseHash = base.auditChain?.at(-1)?.hash ?? null;
      let next; let event; let unattested;
      if (attemptLive.checkFailed) {
        // Transient failure: persist ONLY the check-failed audit note.
        // The stored verdict is not a conclusion this run reached, so
        // it is neither overwritten nor re-stamped as current.
        ({ approval: next, event } = applyCheckFailed(base, meta,
          `issue check failed transiently: ${attemptLive.checkFailed}`));
        next.evidencePages = base.evidencePages;
        next.lastSnapshot = base.lastSnapshot;
      } else if (attemptLive.unreachable) {
        // Persist the fail-closed void so listVoided and the panel
        // agree even if nobody opens the issue again — with the true
        // per-premise reason (CG-30), never a diff against an empty
        // snapshot.
        ({ approval: next, event } = applyUnreachable(base, meta,
          `issue unreachable: ${attemptLive.unreachable}`));
        next.evidencePages = base.evidencePages;
        next.lastSnapshot = base.lastSnapshot;
      } else {
        unattested = base.lastSnapshot
          ? unattestedChanges(base, base.lastSnapshot, attemptLive.snapshot) : [];
        ({ approval: next, event } = applyEvaluation(base, attemptLive.snapshot, meta));
        if (event === 'still-valid' || event === 'still-void') {
          // Dot R2 A3 rule 1: a no-transition evaluation NEVER writes
          // the authoritative record — not even to refresh the stored
          // snapshot. A slow still-valid writer therefore has no PUT
          // that could land after a concurrent VOID and erase it. A
          // changed snapshot is kept as a non-authoritative
          // observation under its own key; the signed record's
          // lastSnapshot advances only on transitions. The cost is
          // repeated unattested-change notes, never lost history.
          const changed = JSON.stringify(attemptLive.snapshot)
              !== JSON.stringify(base.lastSnapshot ?? null)
            || JSON.stringify(attemptLive.meta.evidencePages.map((p) => p.pageId))
              !== JSON.stringify(base.evidencePages ?? null);
          if (changed) {
            try {
              const obs = { issueKey, at: meta.at, verdict: next.verdict,
                snapshot: attemptLive.snapshot,
                evidencePages: attemptLive.meta.evidencePages
                  .map((p) => p.pageId) };
              // Best-effort and size-guarded (CG-47): an oversized
              // snapshot is noted, not stored.
              await store.set(`snapshot:${issueKey}`,
                JSON.stringify(obs).length > APP_PROPERTY_STRIP_CHARS
                  ? { ...obs, snapshot: null,
                      note: 'snapshot too large to keep as an observation' }
                  : obs);
            } catch { /* an observation must never fail the evaluation */ }
          }
          log('reevaluate', { issueKey, origin, attempt,
            liveKind: 'snapshot', storedVerdict: base.verdict,
            newVerdict: next.verdict, event, appended: 0,
            chainLength: base.auditChain?.length ?? 0,
            sourceRef: meta.sourceRef ?? null, skipped: 'no-transition' });
          return { next: base, event, attemptLive,
                   generation: generationOf(base), unattested };
        }
        next.evidencePages = attemptLive.meta.evidencePages.map((p) => p.pageId);
        next.lastSnapshot = attemptLive.snapshot;
      }
      const current = await getApproval(issueKey);
      const currentHash = current?.auditChain?.at(-1)?.hash ?? null;
      if (currentHash !== baseHash) { // lost a race — retry fresh
        log('reevaluate.cas-retry', { issueKey, origin, attempt });
        continue;
      }
      await putApproval(next, base);
      // Read back what actually landed (A3 change 3 above).
      const landed = await getApproval(issueKey);
      const landedHash = landed?.auditChain?.at(-1)?.hash ?? null;
      const nextHash = next.auditChain?.at(-1)?.hash ?? null;
      const persistWarning = landedHash !== nextHash
        ? 'the verdict changed but a concurrent write overwrote the record '
          + 'before it could be read back; this transition may be missing '
          + 'from the audit history — press Re-evaluate'
        : null;
      const appended = next.auditChain.length - (base.auditChain?.length ?? 0);
      log('reevaluate', { issueKey, origin, attempt, liveKind,
        storedVerdict: base.verdict, newVerdict: next.verdict, event,
        appended, chainLength: next.auditChain.length,
        sourceRef: meta.sourceRef ?? null,
        ...(persistWarning ? { persistWarning: true } : {}) });
      return { next, event, attemptLive, generation: generationOf(next),
               unattested,
               ...(persistWarning ? { persistWarning } : {}) };
    }
    log('reevaluate.conflict', { issueKey, origin, liveKind,
      storedVerdict: approval.verdict, outcome: 'not-persisted' });
    return { conflict: true };
  }

  // Create the demo artifacts for real, then bind the three demo premises
  // against the live snapshot. Idempotent unless payload.force.
  async function seedDemo(payload = {}, context = {}) {
    // CG-29 reopened (Round 2): a marker read that FAILS is not the
    // same as no marker. Treating unknown as absent would create a
    // second demo on a transient store error, so the states are kept
    // apart and nothing is created while the state is unknown.
    let prior;
    try {
      prior = await getSharedOrLegacy('seed:demo');
    } catch (e) {
      return { seeded: false, stage: 'seed-state-unknown',
        detail: `could not read the existing seed state (${e?.message ?? e}); `
          + 'nothing was created — retry in a moment' };
    }
    if (prior && !payload.force) {
      const seededDemo = await seededDemoSummary(null);
      if (!seededDemo || seededDemo.verdict === 'unknown') {
        return { seeded: false, stage: 'verify-seed', alreadySeeded: true,
          detail: 'demo artifacts exist but the seeded approval is missing; re-seed with force',
          created: prior.created };
      }
      const approval = await getApproval(prior.created.issueKey);
      const live = await liveSnapshot(approval, prior.created.issueKey,
        { evidencePageIds: approval.evidencePages });
      const verdict = verdictPayload(approval, live);
      return { ...prior, alreadySeeded: true, verdict,
               firstRunVerdict: verdict, seededDemo };
    }
    const approver = approverFrom(context)
      ?? { accountId: 'app:void-seed', displayName: 'VOID seed' };
    const specHtml = '<h2>Refund policy</h2>'
      + SPEC_V1.split('\n').map((line) => `<p>${line}</p>`).join('');
    // Seed as the invoking user when a seed client is wired: on a
    // stranger's site the judge's own permissions are the ones that
    // certainly include Create Issues / Create Pages, while the app
    // user may sit outside the project's permission scheme. A thrown
    // error (no user context in this invocation) falls back to the app
    // identity once; an { ok:false } stage result does not — retrying
    // with fewer permissions cannot fix a staged refusal. Verification
    // below still reads as the app, the identity that must evaluate
    // these artifacts forever.
    const seedArgs = {
      projectKey: payload.projectKey,
      // Seed beside the issue the judge is looking at: its project is
      // visible to them by construction, unlike a random first project.
      preferredProjectKey: projectOf(payload.issueKey
        ?? context?.extension?.issue?.key),
      spaceId: payload.spaceId,
      specHtml, pageTitle: 'Payments checkout v2 — spec',
      issueSummary: 'Release approval: payments checkout v2',
      scopeSummaries: ['Checkout scope: cart', 'Checkout scope: payment form',
                       'Checkout scope: confirmation'],
    };
    let seeded;
    let seeder = seedClient ?? client;
    let seedIdentity = seedClient ? 'user' : 'app';
    try {
      // When seeding as the user, the app identity still has to verify
      // and bind afterwards: seedDemoArtifacts probes the project with
      // the app client before creating anything (CG-29).
      seeded = await seeder.seedDemoArtifacts(seedClient
        ? { ...seedArgs, verifyClient: client } : seedArgs);
    } catch (e) {
      if (!seedClient) throw e;
      seedIdentity = 'app-fallback';
      seeder = client;
      seeded = await client.seedDemoArtifacts(seedArgs);
    }
    if (!seeded.ok) return { seeded: false, stage: seeded.stage,
                             detail: seeded.detail, created: seeded.created };
    // CG-29: creation succeeded but a later stage below fails — the
    // seed's internal rollback only covers failures inside
    // seedDemoArtifacts, so clean up here, through the identity that
    // created the artifacts, or the site keeps orphan demo issues.
    const cleanupSeed = async () => {
      if (typeof seeder.deleteDemoArtifacts !== 'function') return undefined;
      const rolledBack = await seeder.deleteDemoArtifacts(seeded.created);
      return rolledBack.length ? rolledBack : undefined;
    };
    const { issueKey, pageId, scopeIssueKeys } = seeded.created;
    const premises = [
      { id: 'p1', type: 'evidence-anchor',
        // The statement names the anchor in the same confluence:<pageId>
        // form the binding carries (closeout N1): the panel builds the
        // spec-page link from that form, and the old "(in spec#…)"
        // wording left the seeded issue — the first thing a judge
        // opens — with no link at all.
        statement: `refund cap <= 1000 (in confluence:${pageId}#refund-policy)`,
        binding: { anchorId: anchorIdFor(pageId, 'refund-policy'), pageId,
                   mode: 'extract-threshold',
                   pattern: evidencePattern('refund cap'),
                   op: '<=', value: 1000, label: 'refund cap' } },
      { id: 'p2', type: 'set-equality',
        statement: `scope = {${scopeIssueKeys.join(', ')}}`,
        binding: { source: 'linkedIssues', expected: [...scopeIssueKeys] } },
      { id: 'p3', type: 'state-assertion',
        statement: 'no new external dependency',
        binding: { kind: 'link-type-absent', value: 'depends-on-external' } },
    ];
    const live = await liveSnapshot(null, issueKey, { evidencePageIds: [pageId] });
    if (live.unreachable || live.checkFailed) {
      const rolledBack = await cleanupSeed();
      return { seeded: false, stage: 'verify-seed',
               detail: live.unreachable ?? live.checkFailed,
               created: seeded.created,
               ...(rolledBack ? { rolledBack } : {}) };
    }
    let approval;
    try {
      // Honest seed coverage: the field-threshold proposals the seed set
      // does not bind are named unguarded, not hidden behind 3/3.
      const seedProposals = proposePremises(live.snapshot);
      approval = createApproval({ approvalId: `appr_seed_${issueKey.toLowerCase()}`,
        issueKey, approver, premises,
        proposedCount: Math.max(seedProposals.length, premises.length),
        snapshot: live.snapshot, at: now(), confirmationMode: 'seed-demo',
        declined: seedProposals.filter((p) => p.type === 'field-threshold') });
    } catch (e) {
      const rolledBack = await cleanupSeed();
      return { seeded: false, stage: 'bind-seed-premises', detail: e.message,
               created: seeded.created,
               ...(rolledBack ? { rolledBack } : {}) };
    }
    approval.evidencePages = [pageId];
    approval.lastSnapshot = live.snapshot;
    try {
      await putApproval(approval);
    } catch (e) {
      // CG-29 reopened: the seed tail is inside the rollback's reach —
      // a failed approval write must not leave orphan demo artifacts.
      const rolledBack = await cleanupSeed();
      return { seeded: false, stage: 'store-seed-approval', detail: e.message,
               created: seeded.created,
               ...(rolledBack ? { rolledBack } : {}) };
    }
    const verdict = verdictPayload(approval, live);
    const result = { seeded: true, seedIdentity,
                     created: seeded.created, verdict,
                     firstRunVerdict: verdict,
                     // Exact inputs for the MCP / action check, built from
                     // the real seeded key — never a fictional one. No Rovo
                     // question (CG-44): Rovo has no VOID actions until
                     // app.rovo is enabled (CG-05).
                     judgeNextSteps: {
                       seededIssueKey: issueKey,
                       projectKey: seeded.created.projectKey,
                       specPageId: pageId,
                       specPageTitle: seeded.created.pageTitle,
                       mcpCheck: { issueKey },
                       mcpListVoided: { projectKey: seeded.created.projectKey },
                     },
                     seededDemo: { issueKey, verdict: verdict.verdict,
                       premises: verdict.premises,
                       voidReasons: verdict.voidReasons,
                       coverage: verdict.coverage,
                       projectKey: seeded.created.projectKey,
                       specPageId: pageId,
                       specPageTitle: seeded.created.pageTitle } };
    // The marker is what makes the next Seed click idempotent. If its
    // write fails, the demo itself is real (artifacts + approval), so
    // report success WITH the warning and fall back to the legacy
    // store for the marker; never pretend the click did nothing, and
    // never silently drop the idempotency record.
    try {
      await store.set('seed:demo', result);
    } catch (e) {
      let fallback = false;
      if (legacyStore) {
        try { await legacyStore.set('seed:demo', result); fallback = true; }
        catch { /* both stores refused; the warning below carries it */ }
      }
      result.markerWarning = 'the demo was created, but the seed marker '
        + `could not be recorded (${e?.message ?? e})`
        + (fallback ? '; a fallback marker was kept on this installation'
                    : '; clicking Seed again may create a second demo');
    }
    return result;
  }

  // --- Rovo / MCP actions ---------------------------------------------------
  // Read-only: live evaluation, no persisted transition. Triggers and
  // reevaluate own the audit chain.

  // The caller picks the key here, so the app-identity read below is
  // gated on an asUser probe: no browse permission, no verdict (CG-24).
  async function checkApprovalValidity(payload = {}, context = {}) {
    const issueKey = payload.issueKey ?? payload.inputs?.issueKey;
    if (!issueKey) return { verdict: 'unbound', premises: [],
      note: 'issueKey is required; VOID cannot check an unnamed approval.' };
    const probe = await accessClient.probeIssue(issueKey);
    if (!probe?.ok) {
      return { error: `cannot check ${issueKey}: the calling user cannot browse it` };
    }
    const approval = await getApproval(issueKey);
    const live = await liveSnapshot(approval, issueKey);
    return verdictPayload(approval, live, { issueKey });
  }

  // Stored verdict first (CG-06): triggers and reevaluate keep stored
  // verdicts current, so a project-wide listing does not re-fetch every
  // approval's full snapshot (1 issue + up to 10 pages each) on every
  // call. Only approvals whose stored verdict is void get a live
  // re-check — bounded-concurrency — to confirm the void still stands
  // (or catch a heal the trigger missed). If that re-check fails
  // transiently, the stored void is reported, flagged checkFailed,
  // rather than silently dropped.
  async function listVoidedApprovals(payload = {}, context = {}) {
    const projectKey = payload.projectKey ?? payload.inputs?.projectKey;
    if (!projectKey) return { voided: [], error: 'projectKey required' };
    const probe = await accessClient.probeProject(projectKey);
    if (!probe?.ok) {
      return { voided: [],
               error: `cannot list ${projectKey}: the calling user cannot browse that project` };
    }
    const issueKeys = await projectIssueKeys(projectKey);
    const perIssue = await mapWithConcurrency(issueKeys, LIST_CONCURRENCY,
      async (issueKey) => {
        const approval = await getApproval(issueKey);
        if (!approval?.premises?.length) return null;
        if (approval.verdict !== 'void') return { issueKey, liveChecked: false };
        const live = await liveSnapshot(approval, issueKey);
        const v = verdictPayload(approval, live);
        if (v.verdict === 'check-failed') {
          return { issueKey, liveChecked: true, entry: {
            issueKey, approver: approval.approver,
            voidReasons: approval.voidReasons,
            storedVerdict: approval.verdict,
            checkFailed: live.checkFailed ?? 'evidence check failed transiently' } };
        }
        return { issueKey, liveChecked: true,
                 entry: v.verdict === 'void'
                   ? { issueKey, approver: approval.approver,
                       voidReasons: v.voidReasons,
                       storedVerdict: approval.verdict }
                   : null };
      });
    const rows = perIssue.filter(Boolean);
    return { projectKey,
             voided: rows.map((r) => r.entry).filter(Boolean),
             checked: rows.map((r) => r.issueKey),
             liveChecked: rows.filter((r) => r.liveChecked).map((r) => r.issueKey) };
    // No truncation flag (CG-35/CG-46): registry enumeration is a
    // single-key read, complete by construction — `checked` is every
    // registered approval in the project, never a silent prefix.
  }

  // --- triggers ---------------------------------------------------------------
  // Event shapes are parsed defensively: Forge product events have moved
  // fields between versions, and a trigger that throws on shape is a
  // trigger that silently stops guarding.

  function parseIssueEvent(event = {}) {
    const e = event.payload ?? event;
    return {
      issueKey: e.issue?.key ?? e.issueKey
        ?? e.context?.extension?.issue?.key ?? null,
      changedBy: userOf(e.user ?? e.actor ?? e.changelog?.author),
    };
  }
  function parsePageEvent(event = {}) {
    const e = event.payload ?? event;
    const content = e.content ?? e.page ?? {};
    return {
      pageId: String(content.id ?? e.pageId ?? e.contentId ?? '') || null,
      changedBy: userOf(e.user ?? e.actor ?? content.version?.by),
    };
  }
  function userOf(u) {
    return u?.accountId
      ? { accountId: u.accountId, displayName: u.displayName ?? u.accountId }
      : null;
  }

  // Top-level payload keys only (never values): enough to diagnose a
  // trigger payload shape that the parser does not understand (CG-08).
  const shapeOf = (event) => {
    const e = event?.payload ?? event ?? {};
    return typeof e === 'object' ? Object.keys(e).slice(0, 12) : typeof e;
  };

  async function onIssueUpdated(event = {}) {
    const { issueKey, changedBy } = parseIssueEvent(event);
    const eventType = event?.eventType ?? event?.payload?.eventType ?? null;
    if (!issueKey) {
      log('trigger.issue', { eventType, routing: 'skipped:no-issue-key',
                             shape: shapeOf(event) });
      return { skipped: true, reason: 'no issue key in event' };
    }
    if (!(await getApproval(issueKey))) {
      log('trigger.issue', { eventType, issueKey, routing: 'skipped:unbound' });
      return { skipped: true, reason: 'unbound', issueKey };
    }
    log('trigger.issue', { eventType, issueKey, routing: 'reevaluate' });
    const r = await reevaluate({ issueKey, changedBy, sourceRef: `jira:${issueKey}`,
                                 origin: 'trigger.issue' });
    return { issueKey, verdict: r.verdict, event: r.event,
             unattestedChanges: r.unattestedChanges ?? [] };
  }

  async function onPageUpdated(event = {}) {
    const { pageId, changedBy } = parsePageEvent(event);
    const eventType = event?.eventType ?? event?.payload?.eventType ?? null;
    if (!pageId) {
      log('trigger.page', { eventType, routing: 'skipped:no-page-id',
                            shape: shapeOf(event) });
      return { skipped: true, reason: 'no page id in event' };
    }
    const issueKeys = await pageIssueKeys(pageId);
    log('trigger.page', { eventType, pageId,
      routing: issueKeys.length ? 'reevaluate' : 'skipped:no-bound-approvals',
      issueKeys: issueKeys.slice(0, 10), routed: issueKeys.length,
      ...(issueKeys.legacyScanned
        ? { legacyScanned: issueKeys.legacyScanned,
            legacyMatched: issueKeys.legacyMatched } : {}),
      ...(issueKeys.legacyScanTruncated
        ? { legacyScanTruncated: issueKeys.legacyScanTruncated } : {}),
      ...(issueKeys.truncated ? { indexTruncated: true } : {}) });
    if (!issueKeys.length) {
      return { skipped: true, reason: 'no bound approvals for page', pageId };
    }
    // Bounded fan-out (CG-06): concurrent up to the cap, and at most
    // PAGE_TRIGGER_MAX approvals per invocation. Anything beyond the
    // budget is reported by key in `unprocessed` — never silently
    // skipped, so a hot page cannot quietly stop being guarded.
    const batch = issueKeys.slice(0, PAGE_TRIGGER_MAX);
    const results = await mapWithConcurrency(batch, PAGE_TRIGGER_CONCURRENCY,
      async (issueKey) => {
        const r = await reevaluate({ issueKey, changedBy,
                                     sourceRef: `confluence:${pageId}`,
                                     origin: 'trigger.page' });
        return { issueKey, verdict: r.verdict, event: r.event };
      });
    const unprocessed = issueKeys.slice(PAGE_TRIGGER_MAX);
    return { pageId, results, processed: results.length,
             ...(unprocessed.length
               ? { unprocessed: unprocessed.length,
                   unprocessedIssueKeys: unprocessed }
               : {}),
             // CG-35/CG-45: the bounded legacy-resolution scan overflowed
             // — some registered approvals were not even enumerated for
             // this page, so they cannot appear in `unprocessed`.
             ...(issueKeys.truncated ? { indexTruncated: true } : {}) };
  }

  // --- panel resolver ---------------------------------------------------------
  // Bridge invoke payload carries { op, ... }; a bare invoke is getVerdict
  // so the panel's first paint needs no arguments beyond context.
  // Round 2 exposure cleanup: the resolver serves the issue panel only,
  // so it exposes only the five panel ops. checkApprovalValidity and
  // listVoidedApprovals stay on the service for the (currently
  // undeclared) action surfaces; through this resolver they are
  // unknown ops, so a panel caller cannot reach across issues.
  const ops = { getVerdict, bindPremises, redecide, reevaluate, seedDemo };

  // Panel ops act on the issue the panel is rendered on, and nothing
  // else (CG-24): the key is pinned from the Forge context, a payload
  // issueKey is ignored. Without a context key the op gets none and
  // errors 'issueKey required'. Actions take keys as inputs and gate
  // them on an asUser access probe instead.
  const PINNED_OPS = new Set(['getVerdict', 'bindPremises', 'redecide',
                              'reevaluate', 'seedDemo']);

  async function handler(req = {}) {
    const payload = req.payload ?? {};
    const context = req.context ?? {};
    // CG-57 (Dot R2): the op comes from the registered functionKey,
    // never from the payload — a caller-supplied `op` used to override
    // the resolver definition it arrived on. The payload fallback only
    // serves direct in-process calls that carry no functionKey.
    const op = (req.functionKey && ops[req.functionKey]) ? req.functionKey
      : (payload.op ?? payload.action ?? 'getVerdict');
    if (!ops[op]) return { error: `unknown op: ${op}`,
                           ops: Object.keys(ops) };
    if (PINNED_OPS.has(op)) {
      const contextKey = context?.extension?.issue?.key;
      // Attribution fields are server-side only: a panel caller cannot
      // name who changed the artifact or where the change came from
      // (same principle as CG-23's approver identity). Evidence page
      // ids are server-side too (CG-57): which pages count as this
      // issue's evidence is decided from the issue's own links and the
      // signed record, never from a caller-supplied list — a caller
      // list used to make the app read pages the viewer cannot see
      // and propose premises from them.
      const { changedBy, sourceRef, origin,
              evidencePageIds: _callerEvidencePageIds, ...rest } = payload;
      return ops[op]({ ...rest, issueKey: contextKey ?? undefined }, context);
    }
    return ops[op](payload, context);
  }

  return { handler, getVerdict, bindPremises, redecide, reevaluate, seedDemo,
           checkApprovalValidity, listVoidedApprovals,
           onIssueUpdated, onPageUpdated,
           _store: store, _getApproval: getApproval };
}

// Default deployed service + manifest handler names. The panel resolver
// must go through @forge/resolver: bridge invoke('getVerdict') routes by
// functionKey to a defined resolver, a bare exported function never fires.
import ResolverModule from '@forge/resolver';
const Resolver = ResolverModule.default ?? ResolverModule;
// Shared state lives in app properties (the createService default);
// this installation's KVS is wired only as the legacy migration source.
const service = createService({ seedClient: atlassianAsUser,
                               userClient: atlassianAsUser,
                               legacyStore: createKvsStore() });
const resolver = new Resolver();
// Only the five panel ops are bridge-invokable (Round 2 exposure
// cleanup). checkApprovalValidity / listVoidedApprovals remain plain
// exports below for the undeclared action surfaces.
for (const op of ['getVerdict', 'bindPremises', 'redecide', 'reevaluate',
                  'seedDemo']) {
  // The registered op is stamped AFTER the caller's payload, so a
  // payload field named `op` can never override it (CG-57).
  resolver.define(op, (req) => service.handler(
    { payload: { ...(req.payload ?? {}), op },
      functionKey: op, context: req.context }));
}
export const handler = resolver.getDefinitions();
export const checkApprovalValidity = service.checkApprovalValidity;
export const listVoidedApprovals = service.listVoidedApprovals;
export const onIssueUpdated = service.onIssueUpdated;
export const onPageUpdated = service.onPageUpdated;
export const seedDemo = service.seedDemo;
