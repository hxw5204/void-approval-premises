// VOID — Forge Custom UI issue panel.
//
// Real path: @forge/bridge `view.getContext()` for the issue key, then
// `invoke(...)` against the panel resolver (see static/README-panel.md
// for the contract). The bridge module throws at import time when the
// host bridge is absent, so it is loaded dynamically and only after we
// confirm `globalThis.__bridge` exists.
//
// Fallback path: opened outside Jira (local file / design review) there
// is no bridge. We render clearly-labelled demo data with a scenario
// switcher instead of a dead panel. Demo data never masquerades as a
// live verdict: the banner says so, and simulated actions say so too.
// If the bridge IS present but a resolver call fails, that is an error
// state with a retry — never a silent fall back to demo data.

import { classifyProposal, defaultSelection, selectionMeter, boundMeter,
         confirmAllSafeSelection, isFirstRun, seededVerdict }
  from './panel-logic.js';

const root = document.getElementById('app');

// ---------------------------------------------------------------- state
const state = {
  mode: 'boot', // boot | live | demo
  phase: 'loading', // loading | ready | error
  issueKey: null,
  accountId: null,
  data: null, // normalized verdict payload
  error: null,
  busy: null, // name of in-flight action
  notice: null, // { kind: 'ok'|'warn', text }
  confirm: null, // 'redecide' | null (two-step confirm)
  seededOverride: null, // seeded demo summary from a seedDemo response,
                        // used only if the refetched verdict lacks one
  seedError: null, // { stage, detail, rolledBack, alreadySeeded } —
                   // a failed seed is a recoverable panel state (U7),
                   // not the generic error screen
  lastCheckedAt: null, // client clock of the last completed check (U8)
  selectionDirty: false, // the user has touched the picker since the
                         // last load; auto-refresh must not clear it (U8)
  selected: new Set(), // checked proposed-premise ids
  demoScenario: 'void',
};

let bridge = null; // { invoke, view } once loaded

// ------------------------------------------------------------ DOM helpers
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function btn(label, cls, onClick, opts = {}) {
  const b = el('button', cls, label);
  b.type = 'button';
  if (opts.disabled) b.disabled = true;
  if (opts.ariaLabel) b.setAttribute('aria-label', opts.ariaLabel);
  b.addEventListener('click', onClick);
  return b;
}
const isBusy = () => state.busy !== null;

// --------------------------------------------------------- normalization
// The resolver contract is documented in README-panel.md; normalization
// also tolerates the engine's native field names (results / auditChain)
// so a backend rename degrades gracefully instead of blanking the panel.
function normalize(raw) {
  const d = (raw && typeof raw === 'object' && raw.body && typeof raw.body === 'object')
    ? raw.body : (raw ?? {});
  let verdict = String(d.verdict ?? d.status ?? '').toLowerCase();
  if (['no-approval', 'no_approval', 'none', 'not-found', 'missing'].includes(verdict)
      || d.hasApproval === false || d.approval === null) verdict = 'no-approval';
  if (!['valid', 'void', 'unbound', 'no-approval', 'check-failed'].includes(verdict)) {
    // Unknown verdict from the backend is an error, not a guess.
    throw new Error(`Resolver returned an unrecognized verdict: ${JSON.stringify(d.verdict ?? d.status ?? null)}`);
  }
  const premises = (d.premises ?? d.results ?? d.premiseResults ?? []).map((p) => ({
    id: p.id ?? p.premiseId ?? '',
    statement: p.statement ?? p.label ?? p.id ?? p.premiseId ?? '(premise)',
    holds: p.holds ?? p.passed ?? (p.status ? p.status === 'holds' || p.status === 'valid' : null),
    unreachable: Boolean(p.unreachable),
    transient: Boolean(p.transient),
    currentValue: p.currentValue,
    capturedValue: p.capturedValue ?? p.signedValue ?? p.expectedValue,
    detail: p.detail ?? null,
  }));
  const proposed = (d.proposedPremises ?? d.proposals ?? (Array.isArray(d.proposed) ? d.proposed : [])).map((p) => ({
    id: p.id ?? p.premiseId ?? '',
    statement: p.statement ?? p.label ?? p.id ?? '(premise)',
    rationale: p.rationale ?? p.detail ?? null,
    confirmTier: p.confirmTier ?? null,
    tierReason: p.tierReason ?? null,
    raw: p,
  })).filter((p) => p.id);
  const cov = d.coverage ?? {};
  const approver = typeof d.approver === 'string'
    ? { displayName: d.approver }
    : (d.approver ?? null);
  return {
    verdict,
    issueKey: d.issueKey ?? state.issueKey,
    approver,
    approvedAt: d.approvedAt ?? null,
    voidedAt: d.voidedAt ?? null,
    evaluatedAt: d.evaluatedAt ?? d.lastEvaluatedAt ?? d.checkedAt ?? null,
    premises,
    proposedPremises: proposed,
    voidReasons: (d.voidReasons ?? []).map((r) => ({
      premiseId: r.premiseId ?? r.id ?? '',
      statement: r.statement ?? '',
      change: r.change ?? r.diff ?? null,
      detail: r.detail ?? null,
      unreachable: Boolean(r.unreachable),
      changedBy: typeof r.changedBy === 'string' ? r.changedBy
        : (r.changedBy?.displayName ?? r.changedBy?.accountId ?? null),
      changedAt: r.changedAt ?? null,
      sourceRef: r.sourceRef ?? r.source ?? null,
    })),
    coverage: {
      bound: cov.bound ?? premises.length,
      proposed: cov.proposed ?? (proposed.length || premises.length),
      safe: cov.safe ?? null,
      review: cov.review ?? null,
      unguarded: cov.unguarded ?? [],
      unattested: cov.unattested ?? d.unattested ?? d.unattestedChanges ?? [],
    },
    confirmation: d.confirmation ?? null,
    firstRun: Boolean(d.firstRun),
    seededDemo: d.seededDemo ?? null,
    canRedecide: d.canRedecide ?? d.viewerIsApprover ?? d.isApprover
      ?? (state.accountId && approver?.accountId
        ? state.accountId === approver.accountId
          || String(approver.accountId).startsWith('app:')
        : null),
    error: typeof d.error === 'string' ? d.error : null,
    audit: (d.audit ?? d.auditChain ?? d.history ?? []).map((a) => ({
      event: a.event ?? a.type ?? 'event',
      at: a.at ?? a.timestamp ?? null,
      actor: typeof a.actor === 'string' ? a.actor : (a.actor?.displayName ?? a.actor?.accountId ?? null),
      detail: a.detail ?? null,
      hash: a.hash ?? null,
    })),
    note: d.note ?? d.message ?? null,
    // CG-32: the resolver verifies the stored audit chain on every read
    // and reports it; the panel shows the outcome instead of merely
    // claiming a hash chain exists.
    auditChainValid: typeof d.auditChainValid === 'boolean'
      ? d.auditChainValid : null,
    // A verdict the backend observed but could not persist (concurrent
    // writes) — shown as a warning, never covered by a success notice.
    persistWarning: typeof d.persistWarning === 'string'
      ? d.persistWarning : null,
    // Why the check failed, when it did — a failed check must be
    // visible as one, not dressed as a successful re-evaluation.
    checkFailed: typeof d.checkFailed === 'string' ? d.checkFailed : null,
  };
}

// ------------------------------------------------------------- formatting
function fmtValue(v) {
  if (v === undefined || v === null) return null;
  if (Array.isArray(v)) return `{${v.join(', ')}}`;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
function fmtTime(iso) {
  if (!iso) return null;
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return String(iso);
  return t.toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}
// Engine diffs arrive as "500 -> 5000"; render the arrow properly.
const fmtChange = (c) => (c ? String(c).replace(/\s*->\s*/g, ' → ') : null);

// U10: the backend identifies people by accountId (it holds no
// read:jira-user scope, and adding one would force every install to
// re-consent). A raw accountId on screen reads like a bug, so render
// identities in words: the viewer is "you", the seed actor is named,
// anything else is another user with just enough of the id to tell
// two apart. A value that is plainly a display name passes through.
function displayIdentity(value) {
  if (value === null || value === undefined || value === '') return null;
  const v = String(value);
  if (v === 'unknown') return 'detected by VOID';
  if (state.accountId && v === state.accountId) return 'you';
  if (v === 'app:void-seed') return 'VOID seed';
  if (v.startsWith('app:')) return 'VOID (app)';
  const looksLikeId = /^[0-9a-f]{24}$/i.test(v) || v.includes(':')
    || /^ari:/.test(v);
  if (looksLikeId) return `another user (…${v.slice(-4)})`;
  return v;
}
// Approver objects arrive as { accountId, displayName } where the
// backend, lacking a user directory, sets displayName = accountId.
function displayApprover(approver) {
  if (!approver) return null;
  if (approver.displayName && approver.displayName !== approver.accountId) {
    return approver.displayName;
  }
  return displayIdentity(approver.accountId ?? approver.displayName);
}

// U9: engine detail strings are diagnostic-shaped ("refund cap: 5000
// <= 1000"). Rewrite the common shape into a sentence a judge reads
// once; anything else passes through unchanged. The engine text itself
// is untouched — audit entries keep their original strings.
const PRETTY_OP = { '<=': '≤', '>=': '≥', '==': '=', '!=': '≠', '<': '<', '>': '>' };
function humanizeDetail(detail) {
  if (!detail) return detail;
  const m = /^(.+?):\s*(-?[\d][\d,]*(?:\.\d+)?)\s*(<=|>=|<|>|==|!=)\s*(-?[\d][\d,]*(?:\.\d+)?)\s*$/
    .exec(String(detail));
  if (m) {
    const [, label, current, op, bound] = m;
    return `${label} is now ${current} — crosses the signed bound ${PRETTY_OP[op] ?? op} ${bound}`;
  }
  // Other diagnostic shapes pass through, but a raw anchor id
  // ("confluence:3702785#refund-policy") is not judge language
  // wherever it appears — the not-found diff headline carried one.
  return String(detail).replace(
    /(?:spec#|confluence:\d+#)([a-z0-9-]+)/gi,
    (_all, slug) => `the Confluence spec, section "${slug.replace(/-/g, ' ')}"`);
}
// Signed statements carry their anchor as "(in spec#refund-policy)";
// say what that is instead of printing anchor syntax.
function humanizeStatement(statement) {
  if (!statement) return statement;
  return String(statement).replace(
    /\s*\(in (?:spec#|confluence:\d+#)([a-z0-9-]+)\)/gi,
    (_all, slug) => ` (in the Confluence spec, section "${slug.replace(/-/g, ' ')}")`);
}

// ------------------------------------------------------------ demo data
// Mirrors fixtures/demo-scenario.js (PAY-142). Demo only — see banner.
const DEMO_PROPOSED = [
  { id: 'p1', statement: 'refund cap ≤ 1,000 (in spec#refund-policy)', confirmTier: 'safe', rationale: 'Spec states refund cap 500; wording and number format may change, the number may not cross 1,000.' },
  { id: 'p2', statement: 'scope = {PAY-1, PAY-2, PAY-3}', confirmTier: 'review', rationale: '3 linked stories define the approved scope. Scope shrinkage voids too.' },
  { id: 'p3', statement: 'no new external dependency', confirmTier: 'safe', rationale: 'No external dependency exists at approval time.' },
  { id: 'p4', statement: 'budget ≤ 800', confirmTier: 'review', rationale: 'Numeric field budget is 800 at approval time (zero headroom).' },
  { id: 'p5', statement: 'status = Approved', confirmTier: 'review', rationale: 'Approval status at signing time.' },
];
const DEMO_UNGUARDED = ['scope = {PAY-1, PAY-2, PAY-3}', 'budget ≤ 800', 'status = Approved'];
const DEMO_AUDIT = [
  { event: 'capture', at: '2026-12-19T15:00:00Z', actor: 'Approver', detail: '3 premises confirmed', hash: 'a1b2c3d4e5f6' },
  { event: 'voided', at: '2026-12-19T16:42:00Z', actor: 'Editor', detail: 'refund cap ≤ 1000 (in spec#refund-policy) [500 -> 5000]', hash: 'f6e5d4c3b2a1' },
];
function demoData(scenario) {
  const base = {
    issueKey: 'PAY-142',
    approver: { displayName: 'Approver' },
    approvedAt: '2026-12-19T15:00:00Z',
    evaluatedAt: new Date().toISOString(),
    canRedecide: true,
    audit: DEMO_AUDIT,
    auditChainValid: true,
  };
  const held = [
    { id: 'p1', statement: 'refund cap ≤ 1,000 (in spec#refund-policy)', holds: true, currentValue: 500, capturedValue: 500 },
    { id: 'p2', statement: 'scope = {PAY-1, PAY-2, PAY-3}', holds: true, currentValue: ['PAY-1', 'PAY-2', 'PAY-3'] },
    { id: 'p3', statement: 'no new external dependency', holds: true },
  ];
  switch (scenario) {
    case 'valid':
      return { ...base, verdict: 'valid', premises: held, proposedPremises: DEMO_PROPOSED,
        voidReasons: [], coverage: { bound: 3, proposed: 5, safe: 2, review: 1, unguarded: DEMO_UNGUARDED, unattested: ['fields.labels'] },
        audit: [DEMO_AUDIT[0]] };
    case 'unbound':
      return { ...base, verdict: 'unbound', premises: [], proposedPremises: DEMO_PROPOSED,
        voidReasons: [], coverage: { bound: 0, proposed: 5, safe: 0, review: 0, unguarded: DEMO_PROPOSED.map((p) => p.statement), unattested: [] }, audit: [],
        note: 'This issue was approved without signing premises. VOID does not guard it, and says so instead of implying coverage.' };
    case 'no-approval':
      return { ...base, verdict: 'no-approval', approver: null, approvedAt: null, canRedecide: null,
        premises: [], proposedPremises: DEMO_PROPOSED, voidReasons: [],
        coverage: { bound: 0, proposed: 5, safe: 0, review: 0, unguarded: DEMO_PROPOSED.map((p) => p.statement), unattested: [] }, audit: [],
        firstRun: true, seededDemo: null,
        note: 'No approval is recorded on this issue yet.' };
    default: // void
      return { ...base, verdict: 'void', voidedAt: '2026-12-19T16:42:00Z',
        premises: [{ ...held[0], holds: false, currentValue: 5000 }, held[1], held[2]],
        proposedPremises: DEMO_PROPOSED,
        voidReasons: [{ premiseId: 'p1', statement: held[0].statement, change: '500 -> 5000',
          detail: 'refund cap is now 5000, premise requires ≤ 1000',
          changedBy: 'Editor', changedAt: '2026-12-19T16:42:00Z', sourceRef: 'spec#refund-policy' }],
        coverage: { bound: 3, proposed: 5, safe: 2, review: 1, unguarded: DEMO_UNGUARDED, unattested: [] } };
  }
}

// -------------------------------------------------------------- actions
async function callResolver(op, payload) {
  if (state.mode === 'demo') return demoCall(op, payload);
  // `op` rides in the payload as well as the invoke key: the backend is
  // a single resolver handler dispatching on payload.op (falling back
  // to the invoke functionKey), so either routing convention works.
  return bridge.invoke(op, { op, ...(payload ?? {}) });
}

function demoCall(op, payload) {
  // Simulated locally; the notice line tells the viewer exactly that.
  return new Promise((resolve) => setTimeout(() => {
    if (op === 'bindPremises' || op === 'redecide') {
      const ids = payload?.selectedIds ?? [];
      const chosen = DEMO_PROPOSED.filter((p) => ids.includes(p.id));
      const d = demoData('valid');
      d.premises = (chosen.length ? chosen : DEMO_PROPOSED.slice(0, 3))
        .map((p) => ({ id: p.id, statement: p.statement, holds: true }));
      d.coverage = { bound: d.premises.length, proposed: DEMO_PROPOSED.length,
        safe: chosen.filter((p) => p.confirmTier === 'safe').length,
        review: chosen.filter((p) => p.confirmTier !== 'safe').length,
        unguarded: DEMO_PROPOSED.filter((p) => !ids.includes(p.id)).map((p) => p.statement),
        unattested: [] };
      d.confirmation = { mode: payload?.confirmMode ?? 'manual',
        declined: d.coverage.unguarded.map((statement) => ({ statement })) };
      d.audit = [...DEMO_AUDIT, { event: op === 'bindPremises' ? 'capture' : 'redecide',
        at: new Date().toISOString(), actor: 'Approver',
        detail: `${d.premises.length} premises confirmed (simulated)`, hash: 'demo00000000' }];
      resolve(d);
    } else if (op === 'seedDemo') {
      state.demoScenario = 'valid';
      resolve(demoData('valid'));
    } else {
      resolve(demoData(state.demoScenario));
    }
  }, 250));
}

async function run(op, payload, { successNotice } = {}) {
  state.busy = op;
  state.confirm = null;
  render();
  try {
    let raw = await callResolver(op, payload);
    // Backend error convention: { error: '…' } instead of throwing
    // (e.g. only the original approver may re-decide). Surface it;
    // a verdict travelling with an error (snapshot unreachable) is
    // rendered with the error as a warning, not swallowed.
    if (raw && typeof raw === 'object' && typeof raw.error === 'string'
        && typeof raw.verdict !== 'string') {
      throw new Error(raw.error);
    }
    let seedWarning = null;
    if (op === 'seedDemo' && raw && typeof raw === 'object' && 'seeded' in raw) {
      // A seed that worked but could not record its marker carries a
      // warning the success path must not swallow (Dot R2 B1).
      seedWarning = raw.markerWarning ?? null;
      if (!raw.seeded) {
        // U7: a failed seed is a recoverable state with a named next
        // step, not the generic error screen. Keep showing the current
        // verdict; firstRunBox renders the stage-specific guidance and
        // the retry button.
        state.seedError = {
          stage: raw.stage ?? 'unknown',
          detail: raw.detail ?? null,
          rolledBack: raw.rolledBack ?? raw.created?.rolledBack ?? null,
          alreadySeeded: Boolean(raw.alreadySeeded),
        };
        state.data = normalize(await callResolver('getVerdict'));
        state.phase = 'ready';
        state.error = null;
        state.lastCheckedAt = Date.now();
        return;
      }
      state.seedError = null;
      const seededKey = raw.created?.issueKey;
      if (seededKey && state.issueKey && seededKey !== state.issueKey) {
        // The demo approval lives on its own issue; keep showing this
        // issue's real verdict and point at the seeded one.
        const specTitle = raw.created?.pageTitle ?? raw.judgeNextSteps?.specPageTitle;
        state.notice = { kind: 'ok',
          text: `Demo approval seeded on ${seededKey}`
            + (specTitle ? ` with spec "${specTitle}"` : '')
            + ` — its live verdict is below; open that issue, edit the spec refund cap, and watch it void.` };
        if (seedWarning) state.notice = { kind: 'warn', text: seedWarning };
        state.seededOverride = raw.seededDemo ?? (raw.verdict
          ? { issueKey: seededKey, verdict: raw.verdict.verdict,
              premises: raw.verdict.premises ?? [],
              coverage: raw.verdict.coverage ?? null,
              voidReasons: raw.verdict.voidReasons ?? [] }
          : null);
        raw = await callResolver('getVerdict');
        state.data = normalize(raw);
        if (!state.data.seededDemo) state.data.seededDemo = state.seededOverride;
        // The override bridges exactly one render. Later reads take
        // the server's seededDemo or nothing — an in-memory copy with
        // no timestamp must not resurrect a stale seeded verdict
        // after the server stops reporting one.
        state.seededOverride = null;
        state.phase = 'ready'; state.error = null;
        state.lastCheckedAt = Date.now();
        state.selected = defaultSelection(state.data.proposedPremises);
        return;
      }
      raw = raw.verdict; // seeded verdict object for this issue
    }
    // Mutations may return the fresh verdict or just an ack; if the
    // payload carries no verdict, re-fetch so the panel never shows
    // stale state after a successful write.
    const looksLikeVerdict = raw && typeof raw === 'object'
      && (typeof raw.verdict === 'string' || typeof raw.status === 'string'
        || typeof raw.body?.verdict === 'string');
    state.data = normalize(looksLikeVerdict ? raw : await callResolver('getVerdict'));
    // A failed check is not a check (Dot R2 B-extra): it does not
    // stamp "Checked" — the header keeps the last successful check —
    // and it never wears the success notice.
    const checkFailed = state.data.verdict === 'check-failed';
    if (!checkFailed) state.lastCheckedAt = Date.now();
    // Warnings outrank success notices: a verdict that was observed
    // but not persisted, or read from a broken snapshot, must not be
    // covered by an "all good" line.
    const warned = Boolean(state.data.persistWarning || state.data.error
      || checkFailed || seedWarning);
    if (state.data.persistWarning) {
      state.notice = { kind: 'warn', text: state.data.persistWarning };
    } else if (state.data.error) {
      state.notice = { kind: 'warn',
        text: `Snapshot problem: ${state.data.error}` };
    } else if (checkFailed) {
      state.notice = { kind: 'warn',
        text: 'Check failed'
          + (state.data.checkFailed ? `: ${state.data.checkFailed}` : '')
          + ' — no verdict was taken; showing the last recorded state.' };
    }
    if (seedWarning) state.notice = { kind: 'warn', text: seedWarning };
    state.phase = 'ready';
    state.error = null;
    // Safe tier pre-checked only; review premises are opt-in.
    state.selected = defaultSelection(state.data.proposedPremises);
    state.selectionDirty = false;
    if (successNotice && !warned) {
      state.notice = { kind: 'ok', text: state.mode === 'demo'
        ? `${successNotice} (simulated in local preview)` : successNotice };
    }
  } catch (err) {
    state.phase = 'error';
    state.error = err?.message ?? String(err);
  } finally {
    state.busy = null;
    render();
  }
}

const refresh = () => run('getVerdict');
const reevaluate = () => run('reevaluate', undefined,
  { successNotice: 'Re-evaluated against current issue and spec state.' });
const shownProposals = () => (state.data?.proposedPremises ?? [])
  .map((p) => p.raw).filter((p) => p && (p.binding || p.type));
const bindPremises = () => run('bindPremises',
  { mode: 'confirm', confirmMode: 'manual',
    selectedIds: [...state.selected], proposals: shownProposals() },
  { successNotice: `Bound ${state.selected.size} premise(s). This approval is now guarded.` });
// One click, exactly the safe tier. The unguarded remainder stays named
// in the coverage meter and in the signed confirmation record.
const confirmAllSafeBind = () => {
  const { selectedIds, confirmMode } =
    confirmAllSafeSelection(state.data?.proposedPremises ?? []);
  return run('bindPremises',
    { mode: 'confirm', confirmMode, selectedIds, proposals: shownProposals() },
    { successNotice: `Bound ${selectedIds.length} safe premise(s) in one click. Review premises remain unguarded until signed.` });
};
const confirmAllSafeRedecide = () => {
  const { selectedIds, confirmMode } =
    confirmAllSafeSelection(state.data?.proposedPremises ?? []);
  return run('redecide',
    { confirmMode, selectedIds, proposals: shownProposals() },
    { successNotice: 'Re-decided on the safe premises. The void stays in the audit history.' });
};
const redecide = (withSelection) => run('redecide',
  withSelection
    ? { confirmMode: 'manual', selectedIds: [...state.selected], proposals: shownProposals() }
    : { confirmMode: 'manual',
        selectedIds: (state.data?.proposedPremises ?? []).map((p) => p.id),
        proposals: shownProposals() },
  { successNotice: 'Re-decided. Fresh premises are signed; the void stays in the audit history.' });
const seedDemo = () => run('seedDemo',
  { issueKey: state.issueKey,
    // U7: the one guided force path — the marker says a seed exists
    // but its approval record is gone; only then does retry mean
    // "replace it", never as a blind default.
    ...(state.seedError?.stage === 'verify-seed' && state.seedError?.alreadySeeded
      ? { force: true } : {}) },
  { successNotice: 'Demo approval seeded.' });

// ---------------------------------------------------------------- views
const VERDICT_META = {
  valid: { lozenge: 'Valid', title: 'Approval valid', icon: '✓',
    sub: 'Every signed premise still holds.' },
  void: { lozenge: 'Void', title: 'VOID — approval no longer holds', icon: '✕',
    sub: 'A premise the approver signed has stopped being true.' },
  unbound: { lozenge: 'Unbound', title: 'Unbound — VOID is not guarding this issue', icon: '○',
    sub: 'Approved without signed premises. VOID is not guarding this.' },
  'no-approval': { lozenge: 'No approval', title: 'No approval on this issue', icon: '—',
    sub: 'Nothing to guard yet. Bind premises when this is approved.' },
  'check-failed': { lozenge: 'Check failed', title: 'Check failed — no verdict taken', icon: '!',
    sub: 'Atlassian did not answer (rate limit, outage, or network), so no premise was re-checked. The last confirmed verdict stands; a failed check never voids an approval.' },
};

function header() {
  const h = el('header', 'hdr');
  const left = el('div', 'hdr-left');
  left.append(el('span', 'wordmark', 'VOID'));
  left.append(el('span', 'hdr-sub', 'approval premises'));
  h.append(left);
  const right = el('div', 'hdr-right');
  if (state.issueKey) right.append(el('span', 'issue-chip', state.issueKey));
  if (state.lastCheckedAt) {
    // Client clock, not the backend's: this says when THIS panel last
    // looked, which is what "is the verdict current?" asks.
    right.append(el('span', 'hdr-checked',
      `Checked ${new Date(state.lastCheckedAt)
        .toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`));
  }
  right.append(btn(state.busy === 'reevaluate' ? 'Checking…' : 'Re-evaluate',
    'btn btn-subtle', reevaluate, { disabled: isBusy() || state.phase === 'loading',
      ariaLabel: 'Re-evaluate premises against current state' }));
  h.append(right);
  return h;
}

function demoBanner() {
  const wrap = el('div', 'demo-banner');
  wrap.setAttribute('role', 'note');
  wrap.append(el('strong', null, 'Local preview — demo data. '));
  wrap.append(document.createTextNode(
    'Not connected to Jira; in the issue panel this reads the live verdict via the Forge bridge.'));
  const row = el('div', 'demo-switch');
  row.append(el('span', 'demo-switch-label', 'State:'));
  for (const s of ['valid', 'void', 'unbound', 'no-approval']) {
    const b = btn(VERDICT_META[s].lozenge,
      `chip-btn${state.demoScenario === s ? ' chip-btn-on' : ''}`,
      () => { state.demoScenario = s; state.notice = null; refresh(); },
      { disabled: isBusy() });
    b.setAttribute('aria-pressed', String(state.demoScenario === s));
    row.append(b);
  }
  wrap.append(row);
  return wrap;
}

function verdictBanner(d) {
  const meta = VERDICT_META[d.verdict];
  const box = el('section', `verdict verdict-${d.verdict}`);
  box.setAttribute('aria-label', `Verdict: ${meta.title}`);
  const top = el('div', 'verdict-top');
  top.append(el('span', 'verdict-icon', meta.icon));
  top.append(el('h1', 'verdict-title', meta.title));
  top.append(el('span', `lozenge lozenge-${d.verdict}`, meta.lozenge));
  box.append(top);
  box.append(el('p', 'verdict-sub', d.note && d.verdict !== 'void' ? d.note : meta.sub));
  const facts = [];
  const approverName = displayApprover(d.approver);
  if (approverName) facts.push(`Approver: ${approverName}`);
  if (d.approvedAt) facts.push(`Approved ${fmtTime(d.approvedAt)}`);
  if (d.voidedAt) facts.push(`Voided ${fmtTime(d.voidedAt)}`);
  if (d.evaluatedAt) facts.push(`Checked ${fmtTime(d.evaluatedAt)}`);
  if (facts.length) box.append(el('p', 'verdict-facts', facts.join(' · ')));
  return box;
}

function diffBox(d) {
  if (d.verdict !== 'void' || !d.voidReasons.length) return null;
  const box = el('section', 'diffs');
  box.append(el('h2', 'section-title', 'What falsified it — exact diff'));
  for (const r of d.voidReasons) {
    const card = el('div', 'diff');
    card.append(el('div', 'diff-statement',
      humanizeStatement(r.statement || r.premiseId)));
    if (r.change) card.append(el('div', 'diff-change', fmtChange(r.change)));
    if (r.detail) card.append(el('div', 'diff-detail', humanizeDetail(r.detail)));
    const changedBy = displayIdentity(r.changedBy);
    const meta = [r.sourceRef, changedBy && `changed by ${changedBy}`,
      r.changedAt && fmtTime(r.changedAt)].filter(Boolean).join(' · ');
    if (meta) card.append(el('div', 'diff-meta', meta));
    box.append(card);
  }
  return box;
}

function premiseList(d) {
  if (!d.premises.length) return null;
  const box = el('section', 'premises');
  box.append(el('h2', 'section-title',
    d.verdict === 'void' ? 'Signed premises'
      : d.verdict === 'check-failed' ? 'Signed premises — check incomplete'
      : 'Signed premises — all holding'));
  const ul = el('ul', 'premise-list');
  for (const p of d.premises) {
    const status = p.transient ? 'not-checked'
      : p.unreachable ? 'unreachable' : (p.holds ? 'holds' : 'falsified');
    const li = el('li', `premise premise-${status}`);
    li.append(el('span', 'premise-icon',
      p.transient || p.unreachable ? '!' : (p.holds ? '✓' : '✕')));
    const body = el('div', 'premise-body');
    const line = el('div', 'premise-statement', humanizeStatement(p.statement));
    line.append(el('span', 'premise-status',
      p.transient ? ' — not checked (transient failure; verdict unchanged)'
        : p.unreachable ? ' — unreachable (fail-closed)'
        : (p.holds ? ' — holds' : ' — falsified')));
    body.append(line);
    const cur = fmtValue(p.currentValue);
    const signed = fmtValue(p.capturedValue);
    const vals = [];
    if (cur != null) vals.push(`now ${cur}`);
    if (signed != null && signed !== cur) vals.push(`signed at ${signed}`);
    if (vals.length) body.append(el('div', 'premise-values', vals.join(' · ')));
    if (p.detail && !p.holds) {
      body.append(el('div', 'premise-detail', humanizeDetail(p.detail)));
    }
    // U12: when the premise's own anchor names a page, link to that
    // spec page — a judge should reach the evidence in one click,
    // not by searching Confluence for a title.
    const anchorPage = /\(in confluence:(\d+)#/.exec(p.statement ?? '')?.[1];
    if (anchorPage) body.append(specLink(anchorPage));
    li.append(body);
    ul.append(li);
  }
  box.append(ul);
  return box;
}

function meterBar(pct, label) {
  const bar = el('div', 'cov-bar');
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label', label);
  const fill = el('div', 'cov-fill');
  fill.style.width = `${pct}%`;
  bar.append(fill);
  return bar;
}

function unguardedList(names, lead) {
  if (!names?.length) return null;
  const box = el('div', 'unguarded');
  box.append(el('p', 'cov-unattested', lead));
  const ul = el('ul', 'unguarded-list');
  for (const name of names) ul.append(el('li', null, humanizeStatement(name)));
  box.append(ul);
  return box;
}

function coverageBox(d) {
  const m = boundMeter(d.coverage);
  const box = el('section', 'coverage');
  box.append(el('h2', 'section-title', 'Coverage'));
  if (!m.proposed && !m.bound) {
    box.append(el('p', 'muted', 'No premises proposed or bound — coverage is zero, and VOID says so.'));
    return box;
  }
  box.append(meterBar(m.pct, `${m.bound} of ${m.proposed} proposed premises bound`));
  const tierText = m.safe !== null
    ? ` (${m.safe} safe, ${m.review} review)` : '';
  box.append(el('p', 'cov-text',
    `${m.bound}/${m.proposed} proposed premises signed${tierText}. `
    + (m.bound < m.proposed
      ? 'The rest are not guarded — a change there will not void this approval.'
      : 'Everything proposed is guarded.')));
  const unguarded = unguardedList(m.unguarded,
    'Left unguarded by name:');
  if (unguarded) box.append(unguarded);
  if (d.confirmation?.mode) {
    const who = displayApprover(d.approver)
      ?? displayIdentity(d.confirmation.by) ?? 'the approver';
    box.append(el('p', 'muted',
      `Signed by ${who} via ${d.confirmation.mode}.`));
  }
  if (m.unattested.length) {
    box.append(el('p', 'cov-unattested',
      `Unattested changes seen: ${m.unattested.map(String).join(', ')}`));
  }
  return box;
}

// Checkbox picker shared by bind (unbound / no-approval) and re-decide.
// Safe premises are pre-checked and bindable in one click; review
// premises start unchecked. The meter updates with every toggle and
// names what would be left unguarded, before anyone signs.
function premisePicker(d, { legend, actionLabel, onAction, onConfirmAllSafe, busyLabel }) {
  const form = el('fieldset', 'picker');
  form.append(el('legend', 'section-title', legend));
  if (!d.proposedPremises.length) {
    form.append(el('p', 'muted',
      'The resolver proposed no premises for this issue, so there is nothing to bind yet.'));
    return form;
  }
  const meter = selectionMeter(d.proposedPremises, [...state.selected]);
  form.append(el('p', 'muted picker-hint',
    'Proposed from the current issue and spec. Nothing is guarded until the approver signs. '
    + 'Safe premises void only on fact changes; review premises need a conscious opt-in.'));
  form.append(meterBar(meter.pct,
    `${meter.selected} of ${meter.total} proposed premises selected`));
  form.append(el('p', 'cov-text',
    `Signing now guards ${meter.selected}/${meter.total} `
    + `(${meter.safeSelected}/${meter.safeTotal} safe, `
    + `${meter.reviewSelected}/${meter.reviewTotal} review).`));
  const unguarded = unguardedList(meter.unguarded,
    'Left unguarded if you sign now:');
  if (unguarded) form.append(unguarded);
  for (const p of d.proposedPremises) {
    const { tier, reason } = classifyProposal(p);
    const label = el('label', 'picker-item');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selected.has(p.id);
    cb.disabled = isBusy();
    cb.addEventListener('change', () => {
      if (cb.checked) state.selected.add(p.id); else state.selected.delete(p.id);
      // The user is mid-choice: auto-refresh (U8) must not reset it.
      state.selectionDirty = true;
      render();
    });
    label.append(cb);
    const body = el('span', 'picker-body');
    const line = el('span', 'picker-statement', humanizeStatement(p.statement));
    // Real separator node: without it the statement and the tier badge
    // run together in the text layer ("…dependencysafe").
    line.append(document.createTextNode(' '));
    line.append(el('span', `tier tier-${tier}`, tier));
    body.append(line);
    if (p.rationale) body.append(el('span', 'picker-rationale', p.rationale));
    if (reason) body.append(el('span', 'picker-rationale', reason));
    label.append(body);
    form.append(label);
  }
  const row = el('div', 'picker-actions');
  if (onConfirmAllSafe && meter.safeTotal > 0) {
    row.append(btn(isBusy() ? busyLabel
      : `Confirm all safe (${meter.safeTotal}) & sign`,
      'btn btn-primary', onConfirmAllSafe, { disabled: isBusy() }));
  }
  row.append(btn('Select safe', 'btn btn-subtle', () => {
    state.selected = defaultSelection(d.proposedPremises);
    state.selectionDirty = true; render();
  }, { disabled: isBusy() }));
  row.append(btn('Select all', 'btn btn-subtle', () => {
    state.selected = new Set(d.proposedPremises.map((p) => p.id));
    state.selectionDirty = true; render();
  }, { disabled: isBusy() }));
  row.append(btn('Clear', 'btn btn-subtle', () => {
    state.selected = new Set(); state.selectionDirty = true; render();
  }, { disabled: isBusy() }));
  row.append(btn(isBusy() ? busyLabel : `${actionLabel} (${state.selected.size})`,
    'btn btn-subtle', onAction,
    { disabled: isBusy() || state.selected.size === 0 }));
  form.append(row);
  if (state.selected.size === 0) {
    form.append(el('p', 'muted', 'Select at least one premise — signing zero premises leaves the approval unbound.'));
  }
  return form;
}

function redecideBox(d) {
  const box = el('section', 'redecide');
  box.append(el('h2', 'section-title', 'Re-decide'));
  const approverName = displayApprover(d.approver) ?? 'the original approver';
  if (d.canRedecide === false) {
    box.append(el('p', 'muted',
      `Only ${approverName} can re-decide this approval. They have the exact diff above — nobody else needs to act.`));
    return box;
  }
  box.append(el('p', 'muted',
    `Re-deciding signs fresh premises at today's values. The void and its diff stay in the audit history.`));
  if (d.proposedPremises.length && state.confirm !== 'redecide') {
    // U9: the VOID screen leads with verdict, diff, premises. The
    // re-decide picker opens on demand instead of pushing them down.
    box.append(btn('Re-decide with fresh premises…', 'btn btn-primary',
      () => { state.confirm = 'redecide'; render(); }, { disabled: isBusy() }));
  } else if (d.proposedPremises.length) {
    box.append(premisePicker(d, {
      legend: 'Fresh premises to sign',
      actionLabel: 'Re-decide & sign',
      busyLabel: 'Re-deciding…',
      onAction: () => redecide(true),
      onConfirmAllSafe: confirmAllSafeRedecide,
    }));
  } else if (state.confirm === 'redecide') {
    const row = el('div', 'picker-actions');
    row.append(el('span', 'muted', 'Sign fresh premises at current values?'));
    row.append(btn(isBusy() ? 'Re-deciding…' : 'Yes, re-decide', 'btn btn-primary',
      () => redecide(false), { disabled: isBusy() }));
    row.append(btn('Cancel', 'btn btn-subtle', () => { state.confirm = null; render(); },
      { disabled: isBusy() }));
    box.append(row);
  } else {
    box.append(btn('Re-decide with fresh premises', 'btn btn-primary',
      () => { state.confirm = 'redecide'; render(); }, { disabled: isBusy() }));
  }
  return box;
}

// U9: a healed void is the product's best story — surface it under
// the banner instead of burying it in the collapsed audit history.
function healedLine(d) {
  if (d.verdict !== 'valid' || !d.audit?.length) return null;
  const voided = [...d.audit].reverse().find((a) => a.event === 'voided');
  if (!voided) return null;
  const healed = d.audit.find((a) => a.event === 'healed'
    && (!a.at || !voided.at || a.at >= voided.at));
  if (!healed) return null;
  const change = /\[(.+?)\]/.exec(voided.detail ?? '')?.[1];
  const box = el('section', 'healed-line');
  box.append(el('p', null,
    `Voided ${fmtTime(voided.at) ?? ''}${change ? ` (${fmtChange(change)})` : ''}, `
    + `healed ${fmtTime(healed.at) ?? ''} — both kept in the audit history.`));
  return box;
}

function auditBox(d) {
  if (!d.audit.length) return null;
  const details = el('details', 'audit');
  details.append(el('summary', 'section-title', `Audit history (${d.audit.length})`));
  if (d.auditChainValid === true) {
    details.append(el('div', 'audit-chain-status',
      'Audit chain verified — every entry hashes to the previous one.'));
  } else if (d.auditChainValid === false) {
    details.append(el('div', 'audit-chain-status audit-chain-failed',
      'WARNING: audit chain verification FAILED — this record has been altered or truncated.'));
  }
  const ul = el('ul', 'audit-list');
  for (const a of [...d.audit].reverse()) {
    const li = el('li', 'audit-item');
    const head = el('div', 'audit-head');
    head.append(el('span', `lozenge lozenge-audit lozenge-audit-${a.event}`, a.event));
    head.append(el('span', 'audit-meta',
      [a.at && fmtTime(a.at), displayIdentity(a.actor)]
        .filter(Boolean).join(' · ')));
    li.append(head);
    if (a.detail) li.append(el('div', 'audit-detail', fmtChange(a.detail)));
    if (a.hash) li.append(el('div', 'audit-hash', `#${String(a.hash).slice(0, 12)}`));
    ul.append(li);
  }
  details.append(ul);
  return details;
}

// U12: the seeded issue as a real link. Inside Jira the bridge router
// does the navigation; outside it the plain href stands. Guarded — a
// missing router must never break the card.
// U12: the spec page a premise reads, as a link. Same pattern as
// issueLink: a real href for hosts without the bridge, in-app
// navigation where the bridge offers it.
function specLink(pageId) {
  const href = `/wiki/pages/viewpage.action?pageId=${pageId}`;
  const a = el('a', 'spec-link', 'Open the spec page');
  a.href = href;
  a.addEventListener('click', (ev) => {
    if (bridge?.router?.navigate) {
      ev.preventDefault();
      try { bridge.router.navigate(href); } catch { /* host decides */ }
    }
  });
  return a;
}

function issueLink(key) {
  const a = el('a', 'issue-link', key);
  a.href = `/browse/${key}`;
  a.addEventListener('click', (ev) => {
    if (bridge?.router?.navigate) {
      ev.preventDefault();
      try { bridge.router.navigate(`/browse/${key}`); } catch { /* host decides */ }
    }
  });
  return a;
}

// U7: what the judge should do about a failed seed, per stage, in
// plain words — including the part where nothing was created.
function seedErrorGuidance(e) {
  switch (e.stage) {
    case 'discover-space':
      return 'This site\'s Confluence has no shared space VOID can use yet. '
        + 'Open Confluence once and finish the welcome steps, or create any '
        + 'non-personal space. Nothing was created, so just try again after that.';
    case 'discover-project':
    case 'discover-issuetype':
    case 'probe-project':
      return 'VOID could not find a Jira project it can create issues in on '
        + 'this site. Nothing was created.';
    case 'seed-state-unknown':
      return 'VOID could not read whether a demo already exists on this site, '
        + 'so it created nothing rather than risk a duplicate. Try again in a moment.';
    case 'verify-seed':
      return e.alreadySeeded
        ? 'An earlier seed left demo artifacts on this site, but its approval '
          + 'record is missing, so VOID cannot show a verdict for it. '
          + 'Re-seeding creates a fresh demo; the leftover issues and page '
          + 'stay and can be deleted by hand.'
        : 'The demo artifacts were created, but VOID could not verify them '
          + 'afterwards. '
          + (rollbackFailed(e)
            ? 'It tried to remove them; some could not be deleted and are '
              + 'listed below — delete them by hand, then try again.'
            : 'It rolled them back. Try again.');
    default:
      // Claim a cleanup only when the rollback record shows one
      // (Dot R2 B1): a transport 403 during rollback used to be
      // reported as "the site is as it was".
      return rollbackFailed(e)
        ? 'Seeding stopped partway. VOID tried to remove what it had '
          + 'created; some artifacts could not be deleted and are listed '
          + 'below — delete them by hand, then try again.'
        : (e.rolledBack?.length
          ? 'Seeding stopped partway. Anything it had already created was '
            + 'rolled back, so the site is as it was. Try again.'
          : 'Seeding stopped partway. Try again.');
  }
}

// A rollback entry records its outcome ("PAY-2:deleted", "PAY-2:403");
// anything that did not end in a deletion did not clean up.
const rollbackFailed = (e) => (e?.rolledBack ?? [])
  .some((x) => !/:deleted$/.test(String(x)));

function seedErrorBox() {
  const e = state.seedError;
  const box = el('section', 'seed-card seed-error');
  box.append(el('h2', 'section-title', 'Seeding did not finish'));
  box.append(el('p', 'muted', seedErrorGuidance(e)));
  if (e.detail) box.append(el('p', 'error-detail', e.detail));
  if (e.rolledBack?.length) {
    box.append(el('p', 'muted', `Rolled back: ${e.rolledBack.join(', ')}`));
  }
  const row = el('div', 'seed-row');
  const force = e.stage === 'verify-seed' && e.alreadySeeded;
  row.append(btn(isBusy() ? 'Seeding…'
    : (force ? 'Re-seed demo (force)' : 'Try seeding again'),
    'btn btn-primary', seedDemo, { disabled: isBusy() }));
  box.append(row);
  return box;
}

function firstRunBox(d) {
  // Cold start. A fresh site's first panel must show a real verdict, not
  // an empty picker: either the seeded demo's live verdict inline, or a
  // one-click seed whose label states exactly what it creates.
  if (!['no-approval', 'unbound'].includes(d.verdict)) return null;
  if (state.seedError) return seedErrorBox();
  const seeded = seededVerdict(d);
  if (seeded) {
    const meta = VERDICT_META[seeded.verdict];
    const box = el('section', `seed-card verdict-${seeded.verdict}`);
    box.append(el('h2', 'section-title', 'Seeded demo approval'));
    const verdictLine = el('p', 'seed-verdict');
    verdictLine.append(issueLink(seeded.issueKey));
    verdictLine.append(document.createTextNode(`: ${meta.title}`));
    box.append(verdictLine);
    const cov = seeded.coverage;
    const holding = (seeded.premises ?? []).filter((p) => p.holds).length;
    box.append(el('p', 'muted',
      `${holding}/${(seeded.premises ?? []).length} signed premises holding`
      + (cov ? ` · coverage ${cov.bound}/${cov.proposed}` : '')
      + `. Open ${seeded.issueKey}`
      + (seeded.specPageTitle ? `, edit "${seeded.specPageTitle}"` : ', edit its spec')
      + ` refund cap, and watch this verdict void.`));
    // No Rovo prompt (CG-44): Rovo has no VOID actions on this site until
    // app.rovo is enabled (CG-05); pointing users there would fail.
    const unguarded = unguardedList(cov?.unguarded,
      'Demo left unguarded by name:');
    if (unguarded) box.append(unguarded);
    return box;
  }
  const box = el('section', 'seed-card');
  box.append(el('h2', 'section-title',
    isFirstRun(d) ? 'First run on this site' : 'See VOID guard something'));
  box.append(el('p', 'muted',
    'No demo approval exists yet. Seeding creates a fictional issue, '
    + 'scope stories, and a spec page, then signs three premises against '
    + 'them — the verdict appears here immediately. '
    + 'Needs: a Jira project you can create issues in, and a non-personal '
    + 'Confluence space.'));
  const row = el('div', 'seed-row');
  row.append(btn(isBusy() ? 'Seeding…' : 'Seed demo approval',
    'btn btn-primary', seedDemo, { disabled: isBusy() }));
  row.append(el('span', 'muted', 'Creates fictional demo artifacts on this site.'));
  box.append(row);
  return box;
}

function render() {
  root.replaceChildren();
  root.setAttribute('aria-busy', String(state.phase === 'loading' || isBusy()));
  root.append(header());
  if (state.mode === 'demo') root.append(demoBanner());

  const live = el('div', 'sr-live');
  live.setAttribute('aria-live', 'polite');
  // Busy state only: the notice below is itself role="status" (a live
  // region), so mirroring its text here printed every notice twice.
  live.textContent = state.busy ? `Working: ${state.busy}…` : '';
  root.append(live);
  if (state.notice && !state.busy) {
    const note = el('p', `notice notice-${state.notice.kind}`, state.notice.text);
    note.setAttribute('role', 'status');
    root.append(note);
  }

  if (state.phase === 'loading') {
    const box = el('section', 'loading');
    box.append(el('p', 'muted', 'Checking signed premises…'));
    for (let i = 0; i < 3; i++) box.append(el('div', 'skeleton'));
    root.append(box);
    return;
  }
  if (state.phase === 'error') {
    const box = el('section', 'error-box');
    box.setAttribute('role', 'alert');
    box.append(el('h1', 'verdict-title', 'VOID could not check this approval'));
    box.append(el('p', null,
      'The verdict is unknown — treat the approval as unchecked, not as valid.'));
    if (state.error) box.append(el('p', 'error-detail', state.error));
    box.append(btn(isBusy() ? 'Retrying…' : 'Retry', 'btn btn-primary', refresh,
      { disabled: isBusy() }));
    root.append(box);
    return;
  }

  const d = state.data;
  root.append(verdictBanner(d));
  const healed = healedLine(d); if (healed) root.append(healed);
  const firstRun = firstRunBox(d); if (firstRun) root.append(firstRun);
  const diffs = diffBox(d); if (diffs) root.append(diffs);
  const premises = premiseList(d); if (premises) root.append(premises);

  if (d.verdict === 'void') root.append(redecideBox(d));
  if (d.verdict === 'unbound' || d.verdict === 'no-approval') {
    root.append(premisePicker(d, {
      legend: d.verdict === 'unbound' ? 'Bind premises now' : 'Bind premises on approval',
      actionLabel: 'Bind premises',
      busyLabel: 'Binding…',
      onAction: bindPremises,
      onConfirmAllSafe: confirmAllSafeBind,
    }));
  }

  root.append(coverageBox(d));
  const audit = auditBox(d); if (audit) root.append(audit);

  const foot = el('footer', 'foot');
  foot.append(el('span', null,
    'Others expire approvals when things change. VOID expires them when the reasons stop being true.'));
  root.append(foot);
}

// ----------------------------------------------------------------- boot
async function boot() {
  render();
  const hasBridge = Boolean(globalThis.__bridge?.callBridge);
  if (!hasBridge) {
    state.mode = 'demo';
    state.issueKey = 'PAY-142';
    await refresh();
    return;
  }
  try {
    bridge = await import('@forge/bridge');
    state.mode = 'live';
    try {
      const ctx = await bridge.view.getContext();
      state.issueKey = ctx?.extension?.issue?.key ?? ctx?.extension?.issueKey ?? null;
      state.accountId = ctx?.accountId ?? null;
      const mode = ctx?.theme?.colorMode ?? ctx?.theme?.mode;
      if (mode === 'dark' || mode === 'light') {
        document.documentElement.dataset.theme = mode;
      }
    } catch {
      // Context is for display + theme; the resolver gets the issue
      // from its own invocation context, so a context failure must
      // not block the verdict.
    }
    await refresh();
    // U8: coming back to this tab re-checks on its own — the "edit in
    // Confluence, watch it void in Jira" loop fails if the panel only
    // looks when clicked. Guarded per Dot's spec: live mode only,
    // single-flight (never while busy), never over an open two-step
    // confirm or an unsaved picker selection, at most once per 5 s.
    // No background polling: a hidden panel does not spend resolver
    // calls.
    let trailingRefresh = null;
    const maybeAutoRefresh = () => {
      if (state.mode !== 'live' || isBusy() || state.phase !== 'ready') return;
      if (state.confirm || state.selectionDirty) return;
      if (state.lastCheckedAt && Date.now() - state.lastCheckedAt < 5000) {
        // Trailing edge (Dot R2 B2): a focus return inside the
        // throttle window still gets its re-check when the window
        // closes — the guards are re-tested when it fires — instead
        // of leaving a stale verdict up until the next click.
        if (!trailingRefresh) {
          trailingRefresh = setTimeout(() => {
            trailingRefresh = null;
            maybeAutoRefresh();
          }, 5000 - (Date.now() - state.lastCheckedAt) + 50);
        }
        return;
      }
      refresh();
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') maybeAutoRefresh();
    });
    window.addEventListener('focus', maybeAutoRefresh);
  } catch (err) {
    state.mode = 'live';
    state.phase = 'error';
    state.error = `Forge bridge failed to load: ${err?.message ?? err}`;
    render();
  }
}

boot();
