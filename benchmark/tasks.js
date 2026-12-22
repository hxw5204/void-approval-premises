// Benchmark task set: three categories, run against the real engine.
//   opponents-can      — stale dismissal / suspect links already handle it;
//                        VOID must at least match. No credit claimed.
//   opponents-struggle — artifact changed but truth condition did not (or
//                        the change is cross-artifact). This is the single
//                        capability VOID claims: fewer pointless re-reviews,
//                        exact diffs when it does fire.
//   both-fail          — VOID misses or over-fires too. Shown on purpose;
//                        coverage honesty is part of the claim.
//
// Opponent models (deliberately generous):
//   stale dismissal — any change to the approved issue itself expires it.
//   suspect link    — any change to a linked artifact flags it suspect.
// Neither can tell a typo from a fact change; that is the point.

import { demoSnapshot, demoPremises, SPEC_V1 } from '../fixtures/demo-scenario.js';

export const benchmarkPremises = () => ([
  ...demoPremises(),
  { id: 'p4', type: 'field-threshold', statement: 'budget <= 1000',
    binding: { field: 'budget', op: '<=', value: 1000 } },
]);

export const benchmarkSnapshot = () => demoSnapshot();

const spec = (s, text) => { s.evidence['spec#refund-policy'].text = text; return s; };

export const tasks = [
  // --- opponents can do it too -------------------------------------------
  { id: 'can-scope-removed', category: 'opponents-can',
    name: 'approved story PAY-3 removed from scope',
    mutate: (s) => { s.linkedIssues = ['PAY-1', 'PAY-2']; return s; },
    expectVerdict: 'void' },
  { id: 'can-external-dep', category: 'opponents-can',
    name: 'new external dependency link added',
    mutate: (s) => { s.links.push({ type: 'depends-on-external', target: 'EXT-9' }); return s; },
    expectVerdict: 'void' },
  { id: 'can-budget-cross', category: 'opponents-can',
    name: 'budget field 800 -> 1500 crosses signed bound',
    mutate: (s) => { s.fields.budget = 1500; return s; },
    expectVerdict: 'void' },

  // --- opponents struggle -------------------------------------------------
  { id: 'struggle-typo', category: 'opponents-struggle',
    name: 'typo fixed in spec, bound number untouched',
    mutate: (s) => spec(s, SPEC_V1.replace('business days', 'buisness days')),
    expectVerdict: 'valid' },
  { id: 'struggle-reformat', category: 'opponents-struggle',
    name: 'spec reformatted (HTML wrappers, emphasis), words identical',
    mutate: (s) => spec(s, SPEC_V1.split('\n').map((l) => `<p>${l}</p>`).join('\n')),
    expectVerdict: 'valid' },
  { id: 'struggle-within-bound', category: 'opponents-struggle',
    name: 'refund cap $500 -> $900, still under signed $1,000 bound',
    mutate: (s) => spec(s, SPEC_V1.replace('$500', '$900')),
    expectVerdict: 'valid' },
  { id: 'struggle-cross-artifact', category: 'opponents-struggle',
    name: 'refund cap $500 -> $5,000 in Confluence, Jira approval untouched',
    mutate: (s) => spec(s, SPEC_V1.replace('$500', '$5,000')),
    expectVerdict: 'void', staleDismissalMisses: true },
  { id: 'struggle-scope-reorder', category: 'opponents-struggle',
    name: 'linked stories reordered, set identical',
    mutate: (s) => { s.linkedIssues = ['PAY-3', 'PAY-1', 'PAY-2']; return s; },
    expectVerdict: 'valid' },
  { id: 'struggle-budget-within', category: 'opponents-struggle',
    name: 'budget 800 -> 950, still under signed bound',
    mutate: (s) => { s.fields.budget = 950; return s; },
    expectVerdict: 'valid' },

  // --- both fail (honest boundary) ---------------------------------------
  { id: 'fail-unattested-sla', category: 'both-fail',
    name: 'support SLA 24h -> 72h; no premise binds it, VOID stays green',
    mutate: (s) => spec(s, SPEC_V1.replace('within 24 hours', 'within 72 hours')),
    expectVerdict: 'valid', miss: true },
  { id: 'fail-wrong-premise', category: 'both-fail',
    name: 'approver signed the wrong bound ($10,000); $5,000 sails through',
    premises: () => benchmarkPremises().map((p) => p.id === 'p1'
      ? { ...p, statement: 'refund cap <= 10000 (in spec#refund-policy)',
          binding: { ...p.binding, value: 10000 } } : p),
    mutate: (s) => spec(s, SPEC_V1.replace('$500', '$5,000')),
    expectVerdict: 'valid', miss: true },
  { id: 'fail-anchor-moved', category: 'both-fail',
    name: 'evidence section moved/renamed, content identical; fail-closed voids anyway',
    mutate: (s) => {
      s.evidence['spec#refunds'] = s.evidence['spec#refund-policy'];
      delete s.evidence['spec#refund-policy'];
      return s;
    },
    expectVerdict: 'void', pointlessVoid: true },
  { id: 'fail-unwatched-section', category: 'both-fail',
    name: 'data-retention section (never bound) rewritten; VOID reports it unattested',
    setup: (s) => { s.evidence['spec#retention'] =
      { text: 'Logs retained 30 days.', accessible: true }; return s; },
    mutate: (s) => { s.evidence['spec#retention'].text =
      'Logs retained indefinitely.'; return s; },
    expectVerdict: 'valid', miss: true },
];
