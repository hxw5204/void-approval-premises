// The four premise predicate types. Every evaluator is a pure function of
// (binding, snapshot) and returns { holds, currentValue, detail }.
// Missing or unreachable evidence always returns holds:false with
// unreachable:true — fail-closed. VOID never guesses that a premise holds.
//
// Snapshot shape (what the Forge adapter builds from Jira/Confluence REST):
// {
//   fields:       { refund_cap: 500, budget: 800, ... },
//   linkedIssues: ['PAY-1', 'PAY-2', 'PAY-3'],
//   labels:       ['release', ...],
//   links:        [{ type: 'depends-on', target: 'EXT-9' }, ...],
//   evidence:     { 'spec#refund-policy': { text: '...', accessible: true } },
// }
//
// An evidence entry may carry transient:true — the fetch failed with a
// transient error (429 / 5xx / network), so the premise was NOT checked.
// That is a different fact from unreachable (404/410, section gone):
// transient failures surface as verdict 'check-failed' and never void.

import { anchorHash, extractValue } from './normalize.js';

const OPS = {
  '<=': (a, b) => a <= b,
  '<': (a, b) => a < b,
  '>=': (a, b) => a >= b,
  '>': (a, b) => a > b,
  '==': (a, b) => a === b,
  '!=': (a, b) => a !== b,
};

export function compare(op, current, bound) {
  const fn = OPS[op];
  if (!fn) throw new Error(`unknown operator: ${op}`);
  return fn(current, bound);
}

// CG-60 (Round 2 A5): a value that was never really read must not be
// coerced into a passing comparison. JS happily evaluates '' <= 1000,
// [] <= 1000 and null <= 1000 as true, so an empty string, a list, or
// a missing collection used to "hold". Only a finite number is a
// number, only a confirmed array is a set; anything else is
// unchecked (unreachable), never a pass.
const notANumber = (field, current) => ({
  holds: false, unreachable: true, currentValue: null,
  detail: `${field} is not a readable number (got ${
    Array.isArray(current) ? 'a list' : typeof current}) — unchecked, not zero`,
});
const notACollection = (what) => ({
  holds: false, unreachable: true, currentValue: null,
  detail: `${what} was not read — an unread collection is not an empty one`,
});

// 1. Field threshold — budget <= 1000, refund_cap <= 1000.
function evalFieldThreshold(binding, snapshot) {
  // CG-61's adapter-side twin: two Jira fields share this slug, so the
  // value under it is whichever the adapter happened to write first.
  if (snapshot.fields?.[`__conflict:${binding.field}`]) {
    return { holds: false, unreachable: true, currentValue: null,
      detail: `${binding.field} is ambiguous: two fields on this issue share that name` };
  }
  const current = snapshot.fields?.[binding.field];
  if (current === undefined || current === null) {
    return { holds: false, unreachable: true, currentValue: null,
             detail: `${binding.field} is missing` };
  }
  if (typeof current !== 'number' || !Number.isFinite(current)) {
    return notANumber(binding.field, current);
  }
  if (typeof binding.value !== 'number' || !Number.isFinite(binding.value)) {
    return { holds: false, unreachable: true, currentValue: null,
             detail: `${binding.field} was signed against a non-numeric bound` };
  }
  const holds = compare(binding.op, current, binding.value);
  return { holds, currentValue: current,
           detail: `${binding.field}: ${current} ${binding.op} ${binding.value}` };
}

// 2. Set equality — scope = {PAY-1, PAY-2, PAY-3}. Order never matters.
//    mode 'subset' allows shrinkage but not growth (no new scope).
function evalSetEquality(binding, snapshot) {
  const raw = snapshot[binding.source];
  if (!Array.isArray(raw)) return notACollection(binding.source);
  const current = [...raw].sort();
  const expected = [...binding.expected].sort();
  const added = current.filter((x) => !expected.includes(x));
  const removed = expected.filter((x) => !current.includes(x));
  const holds = binding.mode === 'subset'
    ? added.length === 0
    : added.length === 0 && removed.length === 0;
  const parts = [];
  if (added.length) parts.push(`added ${added.join(', ')}`);
  if (removed.length) parts.push(`removed ${removed.join(', ')}`);
  return { holds, currentValue: current,
           detail: parts.length ? parts.join('; ') : 'set unchanged' };
}

// 3. State assertion — no new external dependency, label absent/present,
//    link type absent, field equals a fixed state.
function evalStateAssertion(binding, snapshot) {
  const { kind, value } = binding;
  switch (kind) {
    case 'label-absent': {
      if (!Array.isArray(snapshot.labels)) return notACollection('labels');
      const present = snapshot.labels.includes(value);
      return { holds: !present, currentValue: present ? value : null,
               detail: present ? `label "${value}" appeared` : `label "${value}" absent` };
    }
    case 'label-present': {
      if (!Array.isArray(snapshot.labels)) return notACollection('labels');
      const present = snapshot.labels.includes(value);
      return { holds: present, currentValue: present ? value : null,
               detail: present ? `label "${value}" present` : `label "${value}" was removed` };
    }
    case 'link-type-absent': {
      if (!Array.isArray(snapshot.links)) return notACollection('links');
      const found = snapshot.links.filter((l) => l.type === value);
      return { holds: found.length === 0,
               currentValue: found.map((l) => l.target),
               detail: found.length
                 ? `new ${value} link to ${found.map((l) => l.target).join(', ')}`
                 : `no ${value} links` };
    }
    case 'field-equals': {
      // A5 (Dot R2): the same ambiguity marker field-threshold
      // already honors — two fields sharing one name with different
      // values make any single reading a guess.
      if (snapshot.fields?.[`__conflict:${binding.field}`]) {
        return { holds: false, currentValue: null,
          detail: `field name "${binding.field}" is ambiguous on this issue` };
      }
      const current = snapshot.fields?.[binding.field];
      if (current === undefined || current === null) {
        return { holds: false, unreachable: true, currentValue: null,
                 detail: `${binding.field} is missing` };
      }
      return { holds: current === value, currentValue: current,
               detail: `${binding.field}: ${current} (approved state: ${value})` };
    }
    default:
      throw new Error(`unknown state-assertion kind: ${kind}`);
  }
}

// 4. Evidence anchor — a Confluence section the approval rested on.
//    mode 'hash': normalized-text hash must match the captured hash.
//      Formatting edits stay silent; word/number edits void.
//    mode 'extract-threshold': pull a number out of the text and compare it.
//      A typo anywhere in the section stays silent; the number crossing
//      its bound voids. This is the mode that makes the demo honest:
//      "change the words, keep the approval; change the facts, lose it."
function evalEvidenceAnchor(binding, snapshot) {
  const ev = snapshot.evidence?.[binding.anchorId];
  if (!ev || ev.accessible === false || ev.text === undefined) {
    if (ev?.transient) {
      // Not evidence of anything: Atlassian did not answer. The premise
      // is unchecked, and the engine reports check-failed rather than
      // treating weather as a falsification.
      return { holds: false, transient: true, currentValue: null,
               detail: `evidence ${binding.anchorId} could not be checked (transient fetch failure${ev.error ? `: ${ev.error}` : ''}); no verdict taken on it` };
    }
    return { holds: false, unreachable: true, currentValue: null,
             detail: `evidence ${binding.anchorId} is unreachable (deleted, moved, or permission lost)` };
  }
  if (binding.mode === 'extract-threshold') {
    const hit = extractValue(ev.text, binding.pattern);
    if (hit === null) {
      return { holds: false, unreachable: true, currentValue: null,
               detail: `could no longer find the bound value in ${binding.anchorId}` };
    }
    // CG-59: the currency written at signing time is part of the fact.
    // 500 in euros is not the signed 500 in dollars, even though the
    // digits match. An unmarked restatement makes no currency claim
    // (reformatting stays silent). An explicit marker that differs
    // from the signed currency falsifies, whatever the digits do —
    // including markers outside the fully-supported set (Dot R2 A4:
    // "¥500" and "500 CAD" used to read as unmarked and pass).
    if (hit.currency && hit.currency !== binding.currency) {
      if (binding.currency) {
        return { holds: false, currentValue: hit.value,
                 currencyChange: { from: binding.currency, to: hit.currency },
                 detail: `${binding.label ?? binding.anchorId}: currency changed `
                   + `${binding.currency} -> ${hit.currency}` };
      }
      // No currency recorded at signing (a pre-CG-59 record). Every
      // spec this code has ever seeded writes dollars, so an explicit
      // dollar marker is the same fact; any OTHER explicit marker
      // names a currency the signing never recorded — unverifiable,
      // not valid. Re-signing binds the currency properly.
      if (hit.currency !== 'usd') {
        return { holds: false, unreachable: true, currentValue: hit.value,
                 detail: `${binding.label ?? binding.anchorId}: the text now names `
                   + `${hit.currency}, but no currency was recorded when this `
                   + 'premise was signed; re-sign to bind a currency' };
      }
    }
    const holds = compare(binding.op, hit.value, binding.value);
    return { holds, currentValue: hit.value,
             detail: `${binding.label ?? binding.anchorId}: ${hit.value} ${binding.op} ${binding.value}` };
  }
  const currentHash = anchorHash(ev.text);
  const holds = currentHash === binding.capturedHash;
  return { holds, currentValue: currentHash.slice(0, 12),
           detail: holds
             ? `${binding.anchorId} unchanged in substance`
             : `${binding.anchorId} text changed in substance` };
}

const EVALUATORS = {
  'field-threshold': evalFieldThreshold,
  'set-equality': evalSetEquality,
  'state-assertion': evalStateAssertion,
  'evidence-anchor': evalEvidenceAnchor,
};

export function evaluatePredicate(premise, snapshot) {
  const fn = EVALUATORS[premise.type];
  if (!fn) throw new Error(`unknown premise type: ${premise.type}`);
  return { premiseId: premise.id, statement: premise.statement,
           type: premise.type, ...fn(premise.binding, snapshot) };
}

// Which snapshot paths a premise watches — used for coverage accounting:
// a change no premise watches is unattested, and VOID says so.
export function premisePaths(premise) {
  const b = premise.binding;
  switch (premise.type) {
    case 'field-threshold': return [`fields.${b.field}`];
    case 'set-equality': return [b.source];
    case 'state-assertion':
      if (b.kind.startsWith('label')) return ['labels'];
      if (b.kind === 'link-type-absent') return ['links'];
      return [`fields.${b.field}`];
    case 'evidence-anchor': return [`evidence.${b.anchorId}`];
    default: return [];
  }
}
