// VOID premise engine. Pure functions over plain JSON — no Forge SDK, no I/O,
// no clock except what callers pass in. The Forge layer is an adapter that
// builds snapshots from Jira/Confluence REST and persists what this returns.
//
// Lifecycle: createApproval (premises confirmed by the approver, frozen)
//   -> applyEvaluation on every artifact change (valid / void / heal)
//   -> redecide (approver signs a fresh premise set; history is kept)

import { evaluatePredicate, premisePaths } from './predicates.js';
import { classifyPremise } from './propose.js';
import { anchorHash, extractValue } from './normalize.js';
import { sha256Hex } from './sha256.js';

const clone = (x) => JSON.parse(JSON.stringify(x));

// Freeze the captured value of each premise from the approval-time snapshot,
// so a later void can show an exact diff (500 -> 5000), not just "changed".
function capturePremise(premise, snapshot) {
  const p = clone(premise);
  const result = evaluatePredicate(p, snapshot);
  p.capturedValue = result.currentValue;
  if (p.type === 'evidence-anchor' && p.binding.mode !== 'extract-threshold') {
    p.binding.capturedHash = anchorHash(snapshot.evidence[p.binding.anchorId].text);
    p.capturedValue = p.binding.capturedHash.slice(0, 12);
  }
  if (p.type === 'evidence-anchor' && p.binding.mode === 'extract-threshold') {
    // CG-59: record the currency the bound value was written in, so a
    // later edit that only swaps the currency still falsifies. A
    // currency already on the binding (named by the proposer and read
    // by the approver) is never overwritten by the capture text
    // (Dot R2 A4): capture fills a gap, it does not re-decide.
    const hit = extractValue(
      snapshot.evidence?.[p.binding.anchorId]?.text ?? '', p.binding.pattern);
    if (hit?.currency && !p.binding.currency) p.binding.currency = hit.currency;
  }
  return p;
}

// CG-62 (Round 2 A2): a premise set may only be signed if every premise
// holds against the very snapshot it is captured from. Before this, the
// captured hash was frozen and the record written 'valid'
// unconditionally — a premise already false at signing (the spec moved
// between proposal and confirmation) was born as a false green, with
// evaluateApproval disagreeing from the first read. Transient and
// unreachable premises are refused too: an unchecked premise is not a
// signed one. Throws; the service turns it into a named refusal.
function assertSignable(premises, snapshot) {
  for (const p of premises) {
    const r = evaluatePredicate(p, snapshot);
    if (r.transient) {
      throw new Error(`premise "${p.statement}" could not be checked just now `
        + '(transient evidence failure) — retry before signing');
    }
    if (r.unreachable) {
      throw new Error(`premise "${p.statement}" cannot be signed: ${r.detail}`);
    }
    if (!r.holds) {
      throw new Error(`premise "${p.statement}" does not hold right now: ${r.detail}`);
    }
  }
}

// --- Audit chain hashing (CG-42) --------------------------------------------
// The hash input is canonical JSON: object keys sorted recursively, so the
// hash depends only on the entry's content, never on the order a store
// hands keys back in. Forge KVS does not promise key order across a
// round-trip; the pre-CG-42 scheme hashed JSON.stringify(body) in append
// order and re-stringified in *stored* order on verify, so any entry whose
// keys came back reordered failed verification although nothing was
// altered — the live 12/17 "audit chain verification FAILED" on a chain
// written 12/16.
const sortKeysDeep = (v) => {
  if (Array.isArray(v)) return v.map(sortKeysDeep);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortKeysDeep(v[k]);
    return out;
  }
  return v;
};
export const canonicalJson = (v) => JSON.stringify(sortKeysDeep(v));

// Append order of the pre-CG-42 auditAppend: `{ ...entry, prevHash }`
// with every entry literal written as { event, at, actor, detail }.
const LEGACY_KEY_ORDER = ['event', 'at', 'actor', 'detail', 'prevHash'];
function legacyOrdered(body) {
  const out = {};
  for (const k of LEGACY_KEY_ORDER) if (k in body) out[k] = body[k];
  for (const k of Object.keys(body)) if (!(k in out)) out[k] = body[k];
  return out;
}

// Accepted hash inputs for one entry body (everything except `hash`,
// INCLUDING prevHash). Each is a complete serialization of that same
// body — only the key order differs — and a JSON object string parses
// back to exactly one key/value set, so no variant can be satisfied by a
// body whose content differs from what was hashed: tamper detection is
// exactly as strong as for canonical alone (it would take a SHA-256
// collision).
//   1. canonical      — every entry appended from CG-42 on.
//   2. as stored      — legacy entry whose key order survived storage.
//   3. legacy order   — legacy entry whose keys a store round-trip
//                       reordered: rebuild the original append order.
// Deliberately NOT accepted: any input that omits a field, above all
// prevHash. A hash that does not commit to prevHash lets an entry be
// re-pointed at another chain by editing prevHash alone, and a hash
// that skips any other field lets that field be rewritten freely.
function entryHashInputs(body) {
  return [canonicalJson(body), JSON.stringify(body),
          JSON.stringify(legacyOrdered(body))];
}

function auditAppend(approval, entry) {
  const prev = approval.auditChain[approval.auditChain.length - 1];
  const body = { ...entry, prevHash: prev ? prev.hash : 'genesis' };
  body.hash = sha256Hex(canonicalJson(body));
  approval.auditChain.push(body);
  return body;
}

// Index of the first entry that fails, or -1 when the whole chain holds.
// Linkage (prevHash must equal the previous entry's hash) is checked on
// every entry regardless of which hash format it uses, so legacy and
// canonical entries chain into one another freely.
export function auditChainFailureIndex(approval) {
  let prevHash = 'genesis';
  const chain = approval?.auditChain ?? [];
  for (let i = 0; i < chain.length; i++) {
    const { hash, ...body } = chain[i] ?? {};
    if (typeof hash !== 'string' || body.prevHash !== prevHash) return i;
    if (!entryHashInputs(body).some((s) => sha256Hex(s) === hash)) return i;
    prevHash = hash;
  }
  return -1;
}

export function verifyAuditChain(approval) {
  return auditChainFailureIndex(approval) === -1;
}

// Coverage accounting that cannot be gamed by declining quietly: the
// denominator is what was proposed, the unguarded remainder is named by
// statement, and the confirmation mode is part of the signed record.
// 'confirm-all-safe' is only ever recorded when the signed set is exactly
// the safe tier (the service derives it; a client label is not trusted).
function coverageOf(premises, proposedCount, declined) {
  // Always the server's classification; a confirmTier field on the
  // object (possibly client-supplied) is never trusted (CG-25).
  const tiers = premises.map((p) => classifyPremise(p).tier);
  return {
    bound: premises.length,
    proposed: proposedCount ?? premises.length,
    safe: tiers.filter((t) => t === 'safe').length,
    review: tiers.filter((t) => t !== 'safe').length,
    unguarded: (declined ?? []).map((p) =>
      typeof p === 'string' ? p : p.statement),
  };
}

function confirmationOf({ mode, approver, at, premises, declined }) {
  return {
    mode: mode ?? 'manual',
    by: approver?.accountId ?? null,
    at,
    boundIds: premises.map((p) => p.id),
    declined: (declined ?? []).map((p) => (typeof p === 'string'
      ? { statement: p }
      : { id: p.id ?? null, statement: p.statement,
          confirmTier: classifyPremise(p).tier })),
  };
}

const confirmDetail = (verb, confirmation) => {
  const left = confirmation.declined.map((d) => d.statement);
  return `${confirmation.boundIds.length} premises ${verb} via ${confirmation.mode}`
    + (left.length ? `; ${left.length} left unguarded: ${left.join('; ')}` : '');
};

export function createApproval({ approvalId, issueKey, approver, premises,
                                 proposedCount, snapshot, at,
                                 confirmationMode, declined }) {
  const approval = {
    approvalId,
    issueKey,
    approver,
    approvedAt: at,
    premises: premises.map((p) => capturePremise(p, snapshot)),
    verdict: premises.length ? 'valid' : 'unbound',
    voidedAt: null,
    voidReasons: [],
    coverage: coverageOf(premises, proposedCount, declined),
    confirmation: confirmationOf({ mode: confirmationMode, approver, at,
                                   premises, declined }),
    auditChain: [],
  };
  assertSignable(approval.premises, snapshot);
  auditAppend(approval, {
    event: 'capture', at, actor: approver.accountId,
    detail: confirmDetail('confirmed', approval.confirmation),
  });
  return approval;
}

// Evaluate every premise against a fresh snapshot. No state change.
// Verdicts: 'valid' | 'void' | 'unbound' | 'check-failed'. Check-failed
// means every failure was transient (evidence could not be fetched:
// 429 / 5xx / network) — nothing was falsified, so nothing voids. A
// single permanent failure (falsified, or evidence permanently
// unreachable) still voids even if other premises went unchecked.
export function evaluateApproval(approval, snapshot) {
  if (!approval.premises.length) {
    return { verdict: 'unbound', results: [], voidReasons: [],
             coverage: approval.coverage };
  }
  const results = approval.premises.map((p) => evaluatePredicate(p, snapshot));
  const failed = results.filter((r) => !r.holds);
  const permanent = failed.filter((r) => !r.transient);
  const voidReasons = failed.map((r) => {
    const premise = approval.premises.find((p) => p.id === r.premiseId);
    return {
      premiseId: r.premiseId,
      statement: r.statement,
      change: r.unreachable || r.transient
        ? r.detail
        : r.currencyChange
          ? `${formatMoney(r.currencyChange.from, premise.capturedValue)}`
            + ` -> ${formatMoney(r.currencyChange.to, r.currentValue)}`
          : `${formatValue(premise.capturedValue)} -> ${formatValue(r.currentValue)}`,
      detail: r.detail,
      unreachable: Boolean(r.unreachable),
      transient: Boolean(r.transient),
    };
  });
  return {
    verdict: !failed.length ? 'valid'
      : permanent.length ? 'void' : 'check-failed',
    results, voidReasons, coverage: approval.coverage,
  };
}

// Apply an evaluation to the stored approval: void, heal, or stay.
// Returns { approval (new object), event } where event is one of
// 'voided' | 'healed' | 'still-void' | 'still-valid' | 'unbound' |
// 'check-failed' (transient evidence failure; verdict unchanged).
// meta: { at, changedBy: {accountId, displayName}, sourceRef }
export function applyEvaluation(approval, snapshot, meta) {
  const next = clone(approval);
  const evaluation = evaluateApproval(next, snapshot);
  if (evaluation.verdict === 'check-failed') {
    // Not a transition: the stored verdict, voidedAt and voidReasons
    // stand exactly as they were. The chain records the failed check
    // itself, so the coverage gap is auditable instead of silent.
    auditAppend(next, { event: 'check-failed', at: meta.at,
      actor: meta.changedBy?.accountId ?? 'unknown',
      detail: evaluation.voidReasons.map((r) => `${r.statement} [${r.detail}]`).join('; ') });
    return { approval: next, event: 'check-failed', evaluation };
  }
  const was = next.verdict;
  next.verdict = evaluation.verdict;

  let event;
  if (evaluation.verdict === 'unbound') {
    event = 'unbound';
  } else if (evaluation.verdict === 'void' && was !== 'void') {
    event = 'voided';
    next.voidedAt = meta.at;
    next.voidReasons = evaluation.voidReasons.map((r) => ({
      ...r, changedBy: meta.changedBy ?? null,
      changedAt: meta.at, sourceRef: meta.sourceRef ?? null,
    }));
    auditAppend(next, { event, at: meta.at,
      actor: meta.changedBy?.accountId ?? 'unknown',
      detail: next.voidReasons.map((r) => `${r.statement} [${r.change}]`).join('; ') });
  } else if (evaluation.verdict === 'valid' && was === 'void') {
    event = 'healed';
    next.voidedAt = null;
    next.voidReasons = [];
    auditAppend(next, { event, at: meta.at,
      actor: meta.changedBy?.accountId ?? 'unknown',
      detail: 'premises hold again (rollback); void history retained' });
  } else {
    event = evaluation.verdict === 'void' ? 'still-void' : 'still-valid';
    if (event === 'still-void') {
      next.voidReasons = evaluation.voidReasons.map((r) => ({
        ...r, changedBy: meta.changedBy ?? null,
        changedAt: meta.at, sourceRef: meta.sourceRef ?? null,
      }));
    }
  }
  return { approval: next, event, evaluation };
}

// A check that never produced a snapshot at all (the issue fetch itself
// failed transiently): same contract as applyEvaluation's check-failed
// branch — verdict untouched, the failed check is what gets recorded.
export function applyCheckFailed(approval, meta, detail) {
  const next = clone(approval);
  auditAppend(next, { event: 'check-failed', at: meta.at,
    actor: meta.changedBy?.accountId ?? 'unknown', detail });
  return { approval: next, event: 'check-failed' };
}

// The issue itself is permanently unreadable (404/410): fail closed to
// void, but persist the TRUE reason for every premise — unreachable —
// never a diff computed against an empty snapshot (CG-30). A set-
// equality premise must not be recorded as "scope was emptied" when
// nothing was read at all, and a premise that was never checked must
// not be recorded as holding.
export function applyUnreachable(approval, meta, reason) {
  const next = clone(approval);
  const was = next.verdict;
  next.verdict = 'void';
  if (was !== 'void') next.voidedAt = meta.at;
  next.voidReasons = next.premises.map((p) => ({
    premiseId: p.id, statement: p.statement,
    change: reason, detail: reason,
    unreachable: true, transient: false,
    changedBy: meta.changedBy ?? null, changedAt: meta.at,
    sourceRef: meta.sourceRef ?? null,
  }));
  if (was === 'void') return { approval: next, event: 'still-void' };
  auditAppend(next, { event: 'voided', at: meta.at,
    actor: meta.changedBy?.accountId ?? 'unknown',
    detail: next.voidReasons.map((r) => `${r.statement} [${r.change}]`).join('; ') });
  return { approval: next, event: 'voided' };
}

// The original approver re-decides: a fresh premise set is captured from the
// current snapshot. The old premises and the void stay in the audit chain.
export function redecide(approval, { premises, proposedCount, snapshot, at,
                                      confirmationMode, declined }) {
  const next = clone(approval);
  next.premises = premises.map((p) => capturePremise(p, snapshot));
  next.verdict = premises.length ? 'valid' : 'unbound';
  next.voidedAt = null;
  next.voidReasons = [];
  next.coverage = coverageOf(premises, proposedCount, declined);
  next.confirmation = confirmationOf({ mode: confirmationMode,
    approver: next.approver, at, premises, declined });
  assertSignable(next.premises, snapshot);
  auditAppend(next, { event: 'redecide', at, actor: next.approver.accountId,
    detail: confirmDetail('re-approved', next.confirmation) });
  return next;
}

// --- Coverage accounting -------------------------------------------------
// Which snapshot paths changed between two snapshots, and whether any
// premise watches them. Unwatched changes are unattested: VOID reports
// them instead of pretending to guard what nobody signed.

export function changedPaths(before, after) {
  const paths = [];
  const fieldKeys = new Set([...Object.keys(before.fields ?? {}),
                             ...Object.keys(after.fields ?? {})]);
  for (const k of fieldKeys) {
    if (JSON.stringify(before.fields?.[k]) !== JSON.stringify(after.fields?.[k])) {
      paths.push(`fields.${k}`);
    }
  }
  for (const key of ['linkedIssues', 'labels', 'links']) {
    if (JSON.stringify(before[key] ?? []) !== JSON.stringify(after[key] ?? [])) {
      paths.push(key);
    }
  }
  const anchors = new Set([...Object.keys(before.evidence ?? {}),
                           ...Object.keys(after.evidence ?? {})]);
  for (const id of anchors) {
    const a = before.evidence?.[id];
    const b = after.evidence?.[id];
    if (JSON.stringify(a) !== JSON.stringify(b)) paths.push(`evidence.${id}`);
  }
  return paths;
}

export function unattestedChanges(approval, before, after) {
  const watched = new Set(approval.premises.flatMap(premisePaths));
  return changedPaths(before, after).filter((p) => !watched.has(p));
}

function formatValue(v) {
  if (Array.isArray(v)) return `{${v.join(', ')}}`;
  if (v === null || v === undefined) return '(missing)';
  return String(v);
}

// A currency-changed diff must show both currencies (Dot R2 A4):
// "$500 -> €500", never "500 -> 500" for the same digits.
const CURRENCY_SYMBOL = { usd: '$', eur: '€', gbp: '£', jpy: '¥' };
function formatMoney(currency, v) {
  const sym = CURRENCY_SYMBOL[currency];
  return sym ? `${sym}${formatValue(v)}`
    : `${String(currency).toUpperCase()} ${formatValue(v)}`;
}

// CSV export of the audit chain — the approval-validity event stream a
// SIEM or a spreadsheet can ingest.
export function auditCsv(approval) {
  const rows = [['approvalId', 'issueKey', 'event', 'at', 'actor', 'detail', 'hash']];
  for (const e of approval.auditChain) {
    rows.push([approval.approvalId, approval.issueKey, e.event, e.at,
               e.actor, e.detail, e.hash]);
  }
  return rows.map((r) => r.map((c) =>
    `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
}
