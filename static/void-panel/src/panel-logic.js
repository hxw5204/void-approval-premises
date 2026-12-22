// Pure panel logic: confirm tiers, coverage meter, first-run state.
// No DOM, no bridge — unit-tested directly (test/pm-fixes.test.js) and
// bundled into the panel by esbuild. Tier rules mirror the backend
// proposer (src/engine/propose.js classifyPremise); a test pins the two
// implementations to the same answers so they cannot drift silently.
// The backend remains authoritative: it re-derives the confirmation mode
// from the signed set and never trusts a client-supplied label.

// A proposal as the panel holds it: normalized { id, statement, raw }
// where raw is the resolver's proposal object, or a raw proposal itself.
const rawOf = (p) => p?.raw ?? p ?? {};

export function classifyProposal(p) {
  const raw = rawOf(p);
  if (raw.confirmTier === 'safe' || raw.confirmTier === 'review') {
    return { tier: raw.confirmTier, reason: raw.tierReason ?? null };
  }
  const b = raw.binding ?? {};
  switch (raw.type) {
    case 'evidence-anchor':
      return b.mode === 'extract-threshold'
        ? { tier: 'safe',
            reason: 'voids only if the bound number crosses; wording and number format may change freely' }
        : { tier: 'review',
            reason: 'wording-sensitive: any substantive rewording voids, not just fact changes' };
    case 'state-assertion':
      return (b.kind === 'link-type-absent' || b.kind === 'label-absent')
        ? { tier: 'safe', reason: 'voids only if the absent risk actually appears' }
        : { tier: 'review', reason: 'pins a current state; routine workflow moves may void it' };
    case 'field-threshold':
      return { tier: 'review',
        reason: 'bound at the exact current value (zero headroom); any increase voids' };
    case 'set-equality':
      return { tier: 'review',
        reason: 'scope shrinkage voids too, not just growth; confirm that is intended' };
    default:
      return { tier: 'review', reason: 'unrecognized premise shape; review before signing' };
  }
}

export const isSafe = (p) => classifyProposal(p).tier === 'safe';
export const safeIds = (proposals) =>
  (proposals ?? []).filter(isSafe).map((p) => p.id);

// Pre-checked = safe tier only. Pre-checking everything was a rubber
// stamp: the approver's one click signed review premises they never
// looked at. Review premises start unchecked and must be opted into.
export const defaultSelection = (proposals) => new Set(safeIds(proposals));

// Coverage meter for the picker (selection-based) — what signing right
// now would guard, and the unguarded remainder named, not just counted.
export function selectionMeter(proposals, selectedIds) {
  const list = proposals ?? [];
  const selected = new Set(selectedIds ?? []);
  const safe = list.filter(isSafe);
  const review = list.filter((p) => !isSafe(p));
  const unguarded = list.filter((p) => !selected.has(p.id))
    .map((p) => p.statement);
  const selectedCount = list.filter((p) => selected.has(p.id)).length;
  return {
    total: list.length,
    selected: selectedCount,
    safeTotal: safe.length,
    safeSelected: safe.filter((p) => selected.has(p.id)).length,
    reviewTotal: review.length,
    reviewSelected: review.filter((p) => selected.has(p.id)).length,
    unguarded,
    // Count only ids that are actually in the list: a stale id in the
    // selection set must not push the meter past 100%.
    pct: list.length ? Math.round((selectedCount / list.length) * 100) : 0,
  };
}

// Coverage meter for a signed approval (bound-based), from the resolver's
// coverage record. Unguarded names come from the signed record; a legacy
// record without them degrades to counts, never to invented names.
export function boundMeter(coverage) {
  const bound = coverage?.bound ?? 0;
  const proposed = coverage?.proposed ?? bound;
  return {
    bound, proposed,
    safe: coverage?.safe ?? null,
    review: coverage?.review ?? null,
    unguarded: Array.isArray(coverage?.unguarded) ? coverage.unguarded : [],
    unattested: Array.isArray(coverage?.unattested) ? coverage.unattested : [],
    // 0 of 0 is zero coverage, not a full green bar.
    pct: proposed ? Math.round((bound / proposed) * 100) : 0,
  };
}

// One-click confirm-all-safe: exactly the safe tier, nothing else. The
// confirmMode label is advisory — the backend re-derives it.
export function confirmAllSafeSelection(proposals) {
  return { selectedIds: safeIds(proposals), confirmMode: 'confirm-all-safe' };
}

// Cold start: this issue is unguarded and the site has no seeded demo
// verdict to show yet — lead with the seed, not with a picker.
export const isFirstRun = (data) =>
  Boolean(data?.firstRun)
  && ['unbound', 'no-approval'].includes(data?.verdict);

// A seeded demo verdict worth rendering inline on an unguarded issue, so
// the first verdict a judge sees does not require navigating away.
export function seededVerdict(data) {
  const s = data?.seededDemo;
  if (!s || !['valid', 'void', 'unbound'].includes(s.verdict)) return null;
  if (!['unbound', 'no-approval'].includes(data?.verdict)) return null;
  return s;
}
