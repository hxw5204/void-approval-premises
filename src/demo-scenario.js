// Seed scenario for the demo video and the judge's install-and-run path.
// Fictional data only. Maps 1:1 onto 05-demo-script.md scenes 1-4:
//   scene 1  approval green, three premises signed
//   scene 2  typo + reformat in the spec -> silence
//   scene 3  refund cap $500 -> $5,000 -> VOID with exact diff
//   scene 4  field crosses threshold / rollback heals / unattested change
//
// The Forge seed (seedDemo in src/index.js) creates these artifacts
// for real on a live site; this fixture drives the local engine
// tests, the benchmark, and the panel demo mode.

export const SPEC_V1 = [
  'Refund policy. The refund cap is $500 per order.',
  'Refunds are issued to the original payment method within 5 business days.',
  'Support responds within 24 hours on business days.',
].join('\n');

export const demoSnapshot = () => ({
  fields: { budget: 800, refund_cap: 500, status: 'Approved' },
  linkedIssues: ['PAY-1', 'PAY-2', 'PAY-3'],
  labels: ['release'],
  links: [],
  evidence: {
    'spec#refund-policy': { text: SPEC_V1, accessible: true },
  },
});

// The three premises the approver signs in scene 1. Note the refund cap is
// bound where it lives — inside the Confluence spec — not only as a field.
export const demoPremises = () => ([
  {
    id: 'p1', type: 'evidence-anchor',
    statement: 'refund cap <= 1000 (in spec#refund-policy)',
    binding: { anchorId: 'spec#refund-policy', mode: 'extract-threshold',
               pattern: 'refund cap[^0-9-]{0,24}(-?[0-9]+(?:\\.[0-9]+)?)',
               op: '<=', value: 1000, label: 'refund cap' },
  },
  {
    id: 'p2', type: 'set-equality',
    statement: 'scope = {PAY-1, PAY-2, PAY-3}',
    binding: { source: 'linkedIssues', expected: ['PAY-1', 'PAY-2', 'PAY-3'] },
  },
  {
    id: 'p3', type: 'state-assertion',
    statement: 'no new external dependency',
    binding: { kind: 'link-type-absent', value: 'depends-on-external' },
  },
]);

export const demoApprovalInput = () => ({
  approvalId: 'appr_pay142',
  issueKey: 'PAY-142',
  approver: { accountId: 'user:approver', displayName: 'Approver' },
  premises: demoPremises(),
  proposedCount: 5,
  snapshot: demoSnapshot(),
  at: '2026-12-19T15:00:00Z',
});

// Ordered demo steps. Each step mutates the previous snapshot; expected
// verdict/event are asserted by test/demo.test.js and printed by
// demo/run-demo.js. `cue` is the narration beat from the script.
export const demoSteps = [
  {
    scene: 2, name: 'typo + reformat in spec',
    cue: 'Change the words, keep the approval.',
    mutate: (s) => {
      s.evidence['spec#refund-policy'].text =
        '<p><strong>Refund policy.</strong> The refund cap is $500 per order.</p>\n' +
        '<p>Refunds are issued to the original payment method within 5 buisness days.</p>\n' +
        '<p>Support responds within 24 hours on business days.</p>';
      return s;
    },
    expect: { verdict: 'valid', event: 'still-valid' },
  },
  {
    scene: 3, name: 'refund cap $500 -> $5,000 in spec',
    cue: 'Change the facts, lose the approval.',
    mutate: (s) => {
      s.evidence['spec#refund-policy'].text =
        s.evidence['spec#refund-policy'].text.replace('$500', '$5,000');
      return s;
    },
    expect: { verdict: 'void', event: 'voided' },
  },
  {
    scene: 4, name: 'rollback the spec edit',
    cue: 'Roll the change back, it heals itself.',
    mutate: (s) => {
      s.evidence['spec#refund-policy'].text = SPEC_V1;
      return s;
    },
    expect: { verdict: 'valid', event: 'healed' },
  },
  {
    scene: 4, name: 'unattested change: support SLA 24h -> 72h',
    cue: 'Coverage is printed on the panel. It admits what it does not guard.',
    mutate: (s) => {
      s.evidence['spec#refund-policy'].text =
        SPEC_V1.replace('within 24 hours', 'within 72 hours');
      return s;
    },
    // The SLA sentence lives in the same section but no premise binds it:
    // the refund-cap extract is unchanged, so VOID stays green — and the
    // coverage report must name the change as unattested at path level
    // only if the section were unwatched; here the section is watched but
    // the bound value did not move. Honest boundary, shown on purpose.
    expect: { verdict: 'valid', event: 'still-valid' },
  },
];

export const seedArtifacts = {
  jiraIssue: {
    key: 'PAY-142',
    summary: 'Release approval: payments checkout v2',
    fields: { budget: 800, refund_cap: 500 },
    linkedIssues: ['PAY-1', 'PAY-2', 'PAY-3'],
    labels: ['release'],
  },
  confluencePage: {
    title: 'Payments checkout v2 — spec',
    sections: [{ anchor: 'refund-policy', heading: 'Refund policy', body: SPEC_V1 }],
  },
};
