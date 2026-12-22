// Premise proposer: artifact state -> at most 5 candidate premises the
// approver confirms, edits, or deletes. The proposer never binds anything
// by itself; an unconfirmed proposal guards nothing. Thresholds default to
// the current value (approve-as-is) — zero headroom, said out loud in the
// rationale, never silently widened.
//
// Friction tax control: every proposal carries a confirmTier. 'safe'
// premises void only on a substantive fact change (a bound number
// crossing, a genuinely new external dependency), so the panel may offer
// them as one-click confirm-all. 'review' premises void on operational
// churn a human should consciously accept first (exact-current field
// thresholds, scope shrinkage, wording-sensitive hash anchors). Unknown
// shapes are 'review' — safe is earned, never the default. The tier only
// changes how confirmation is offered; what gets signed, and what is
// left unguarded by name, is recorded either way (see engine.js).

import { extractNumber, extractValue, evidencePattern } from './normalize.js';

export function classifyPremise(premise) {
  const b = premise?.binding ?? {};
  switch (premise?.type) {
    case 'evidence-anchor':
      return b.mode === 'extract-threshold'
        ? { tier: 'safe',
            reason: 'voids only if the bound number crosses; wording and number format may change freely' }
        : { tier: 'review',
            reason: 'wording-sensitive: any substantive rewording voids, not just fact changes' };
    case 'state-assertion':
      return (b.kind === 'link-type-absent' || b.kind === 'label-absent')
        ? { tier: 'safe',
            reason: 'voids only if the absent risk actually appears' }
        : { tier: 'review',
            reason: 'pins a current state; routine workflow moves may void it' };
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

// Canonical statement for a premise, derived from (type, binding) alone.
// The server refuses to sign a premise whose statement differs (CG-25):
// what the approver reads is exactly what gets enforced.
export function statementFor(premise) {
  const b = premise?.binding ?? {};
  switch (premise?.type) {
    case 'field-threshold':
      return `${b.field} ${b.op} ${b.value}`;
    case 'set-equality': {
      // CG-25 reopened (Round 2 A7): the statement must name the set it
      // actually binds. "scope = {PAY-2}" used to render for a binding
      // over labels in subset mode — a different promise than the one
      // enforced. Source and mode are part of the sentence now.
      const setName = !b.source || b.source === 'linkedIssues'
        ? 'scope' : b.source;
      const members = (Array.isArray(b.expected) ? b.expected : []).join(', ');
      return b.mode === 'subset'
        ? `${setName} ⊆ {${members}}` : `${setName} = {${members}}`;
    }
    case 'state-assertion':
      switch (b.kind) {
        case 'link-type-absent':
          return b.value === 'depends-on-external'
            ? 'no new external dependency' : `no ${b.value} links`;
        case 'label-absent': return `no ${b.value} label`;
        case 'label-present': return `${b.value} label present`;
        case 'field-equals': return `${b.field} = ${b.value}`;
        default: return null;
      }
    case 'evidence-anchor':
      if (b.mode === 'extract-threshold') {
        // The currency is part of what gets signed when the text
        // names one (Dot R2 A4): the approver reads it in the
        // statement, not just in a binding field they never see.
        return b.currency
          ? `${b.label} ${b.op} ${b.value} ${String(b.currency).toUpperCase()} (in ${b.anchorId})`
          : `${b.label} ${b.op} ${b.value} (in ${b.anchorId})`;
      }
      if (b.mode === 'hash') return `${b.anchorId} unchanged in substance`;
      return null;
    default:
      return null;
  }
}

const stamp = (proposal) => {
  const { tier, reason } = classifyPremise(proposal);
  return { ...proposal, confirmTier: tier, tierReason: reason };
};

const MONEY_OR_COUNT = /(budget|cost|cap|limit|amount|price|refund|spend|quota|seats|users)/i;
const RISK_LABEL = /(external|dependency|third-party|vendor|public|breaking)/i;

// Patterns for numbers worth binding inside evidence text, in priority order.
const EVIDENCE_PATTERNS = ['refund cap', 'budget', 'limit']
  .map((label) => ({ label, pattern: evidencePattern(label) }));

export function proposePremises(snapshot, { max = 5 } = {}) {
  const proposals = [];
  let n = 0;
  const id = () => `p${++n}`;

  // Numeric fields that look like money/counts -> threshold at current value.
  for (const [field, value] of Object.entries(snapshot.fields ?? {})) {
    if (typeof value === 'number' && MONEY_OR_COUNT.test(field)) {
      proposals.push({
        id: id(), type: 'field-threshold',
        statement: `${field} <= ${value}`,
        binding: { field, op: '<=', value },
        rationale: `numeric field ${field} is ${value} at approval time`,
      });
    }
  }

  // Linked issue set -> scope equality.
  if ((snapshot.linkedIssues ?? []).length) {
    proposals.push({
      id: id(), type: 'set-equality',
      statement: `scope = {${snapshot.linkedIssues.join(', ')}}`,
      binding: { source: 'linkedIssues', expected: [...snapshot.linkedIssues] },
      rationale: `${snapshot.linkedIssues.length} linked stories define the approved scope`,
    });
  }

  // Absence of risky labels/links is itself a premise worth signing —
  // but only when the absence is real. An external dependency that
  // already exists makes the premise false at signing time (CG-62);
  // proposing it anyway taught the confirm path to sign false premises.
  const riskyPresent = (snapshot.labels ?? []).some((l) => RISK_LABEL.test(l));
  const externalPresent = (snapshot.links ?? [])
    .some((l) => l.type === 'depends-on-external');
  if (!riskyPresent && !externalPresent) {
    proposals.push({
      id: id(), type: 'state-assertion',
      statement: 'no new external dependency',
      binding: { kind: 'link-type-absent', value: 'depends-on-external' },
      rationale: 'no external dependency exists at approval time',
    });
  }

  // Evidence sections: bind the number inside if one is recognizable,
  // otherwise offer a substance hash anchor.
  for (const [anchorId, ev] of Object.entries(snapshot.evidence ?? {})) {
    if (!ev?.text) continue;
    const hit = EVIDENCE_PATTERNS
      .map((p) => ({ ...p, hit: extractValue(ev.text, p.pattern) }))
      .find((p) => p.hit !== null);
    if (hit) {
      const { value, currency } = hit.hit;
      proposals.push({
        id: id(), type: 'evidence-anchor',
        statement: currency
          ? `${hit.label} <= ${value} ${currency.toUpperCase()} (in ${anchorId})`
          : `${hit.label} <= ${value} (in ${anchorId})`,
        binding: { anchorId, mode: 'extract-threshold', pattern: hit.pattern,
                   op: '<=', value, label: hit.label,
                   ...(currency ? { currency } : {}) },
        rationale: `spec states ${hit.label} ${value}${currency ? ` ${currency.toUpperCase()}` : ''}; bound at that value (zero headroom — any increase voids), wording and number format may change`,
      });
    } else {
      proposals.push({
        id: id(), type: 'evidence-anchor',
        statement: `${anchorId} unchanged in substance`,
        binding: { anchorId, mode: 'hash' },
        rationale: 'evidence section the approval rests on; formatting edits stay silent',
      });
    }
  }

  return proposals.slice(0, max).map(stamp);
}
