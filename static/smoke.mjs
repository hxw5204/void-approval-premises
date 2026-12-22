// Smoke test for the built panel (void-panel/index.html) in jsdom.
// 1. No bridge  -> labelled local-preview demo, all states reachable,
//    bind flow simulates to valid.
// 2. Fake host bridge (__bridge.callBridge) -> live path: getContext
//    issue key shown, invoke('getVerdict') verdict rendered, no demo
//    banner; resolver failure -> error state (never silent demo).
// Run: npm --prefix static run build && npm --prefix static test
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const html = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'void-panel', 'index.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? '✓' : '✗ FAIL'} ${name}`);
  if (!cond) failures++;
};
const text = (dom) => dom.window.document.getElementById('app').textContent;
const clickBtn = (dom, label) => {
  const b = [...dom.window.document.querySelectorAll('button')]
    .find((x) => x.textContent.trim().startsWith(label));
  if (!b) throw new Error(`button not found: ${label}`);
  b.click();
};

// ---- 1. demo fallback -------------------------------------------------
{
  const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'file:///panel.html' });
  await sleep(600);
  check('demo: banner labels local preview', text(dom).includes('Local preview — demo data'));
  check('demo: default state is VOID with exact diff',
    text(dom).includes('VOID — approval no longer holds') && text(dom).includes('500 → 5000'));
  check('demo: coverage shown', text(dom).includes('3/5 proposed premises signed'));
  check('demo: audit history present', text(dom).includes('Audit history (2)'));

  clickBtn(dom, 'Unbound'); await sleep(600);
  check('demo: unbound state + bind picker',
    text(dom).includes('Unbound — VOID is not guarding this issue')
    && text(dom).includes('Bind premises now'));
  const boxes = dom.window.document.querySelectorAll('input[type=checkbox]');
  check('demo: 5 proposed premises, only the 2 safe pre-checked',
    boxes.length === 5 && [...boxes].filter((b) => b.checked).length === 2);
  check('demo: statement and tier badge never glue in the text layer',
    text(dom).includes('no new external dependency safe')
    && !text(dom).includes('dependencysafe'));
  check('demo: coverage meter + unguarded named before signing',
    text(dom).includes('Signing now guards 2/5')
    && text(dom).includes('Left unguarded if you sign now:')
    && text(dom).includes('budget ≤ 800'));
  clickBtn(dom, 'Confirm all safe (2) & sign'); await sleep(600);
  check('demo: one-click confirm-all-safe binds + says simulated',
    text(dom).includes('Approval valid') && text(dom).includes('simulated in local preview'));
  check('demo: coverage 2/5 with signer mode + unguarded named after signing',
    text(dom).includes('2/5 proposed premises signed')
    && text(dom).includes('via confirm-all-safe')
    && text(dom).includes('Left unguarded by name:'));

  clickBtn(dom, 'No approval'); await sleep(600);
  check('demo: no-approval first-run + one-click seed offered',
    text(dom).includes('No approval on this issue')
    && text(dom).includes('First run on this site')
    && text(dom).includes('Seed demo approval'));
  clickBtn(dom, 'Seed demo approval'); await sleep(600);
  check('demo: seed lands on a visible valid verdict in one click',
    text(dom).includes('Approval valid'));
  dom.window.close();
}

// ---- 2. live path via fake host bridge --------------------------------
async function liveDom(responder) {
  const calls = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'https://example.atlassian.net/',
    beforeParse(window) {
      window.__bridge = {
        callBridge: async (action, args) => {
          calls.push([action, args]);
          return responder(action, args);
        },
      };
    },
  });
  await sleep(800);
  return { dom, calls };
}
const context = {
  accountId: 'user:approver', extension: { issue: { key: 'PAY-999' } },
  theme: { colorMode: 'light' },
};
{
  const { dom, calls } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    if (action === 'invoke' && args.functionKey === 'getVerdict') {
      return { verdict: 'void', issueKey: 'PAY-999',
        // Real backend shape (U10): no user directory, so displayName
        // IS the accountId. The panel must render words, not the id.
        approver: { accountId: '5b10ac8d82e05b22cc7d4ef5',
                    displayName: '5b10ac8d82e05b22cc7d4ef5' },
        canRedecide: false,
        premises: [{ id: 'p1', statement: 'refund cap ≤ 1000 (in spec#refund-policy)', holds: false, currentValue: 5000 }],
        voidReasons: [{ premiseId: 'p1', statement: 'refund cap ≤ 1000 (in spec#refund-policy)',
          change: '500 -> 5000', detail: 'refund cap: 5000 <= 1000',
          sourceRef: 'spec#refund-policy', changedBy: 'Editor' }],
        coverage: { bound: 1, proposed: 3, unattested: [] },
        proposedPremises: [],
        audit: [{ event: 'voided', at: '2026-12-19T16:42:00Z', actor: 'Editor',
                   detail: 'refund cap ≤ 1000 [500 -> 5000]', hash: 'f6e5d4c3b2a1' }],
        auditChainValid: true };
    }
    throw new Error(`unexpected ${action} ${JSON.stringify(args)}`);
  });
  check('live: no demo banner', !text(dom).includes('Local preview'));
  check('live: issue key from getContext', text(dom).includes('PAY-999'));
  check('live: invoke getVerdict called',
    calls.some(([a, x]) => a === 'invoke' && x.functionKey === 'getVerdict'));
  check('live: void + exact diff rendered',
    text(dom).includes('VOID — approval no longer holds') && text(dom).includes('500 → 5000'));
  check('live: non-approver cannot re-decide',
    text(dom).includes('Only another user (…4ef5) can re-decide'));
  check('live: U10 raw accountId never printed',
    !text(dom).includes('5b10ac8d82e05b22cc7d4ef5'));
  check('live: U9 diagnostic detail rewritten as a sentence',
    text(dom).includes('refund cap is now 5000 — crosses the signed bound ≤ 1000')
    && !text(dom).includes('refund cap: 5000 <= 1000'));
  check('live: U9 anchor syntax rewritten in plain words',
    text(dom).includes('in the Confluence spec, section "refund policy"')
    && !text(dom).includes('(in spec#refund-policy)'));
  check('live: audit chain verification shown when valid (CG-32)',
    text(dom).includes('Audit chain verified'));
  dom.window.close();
}
{
  // CG-32: a failed chain verification is a visible warning, not silence.
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    if (action === 'invoke' && args.functionKey === 'getVerdict') {
      return { verdict: 'valid', issueKey: 'PAY-999',
        approver: { displayName: 'Ada Approver' }, canRedecide: false,
        premises: [{ id: 'p1', statement: 'refund cap ≤ 1000', holds: true, currentValue: 500 }],
        voidReasons: [], coverage: { bound: 1, proposed: 3, unattested: [] },
        proposedPremises: [],
        audit: [{ event: 'capture', at: '2026-12-19T15:00:00Z', actor: 'Ada Approver',
                   detail: '1 premise confirmed', hash: 'a1b2c3d4e5f6' }],
        auditChainValid: false };
    }
    throw new Error(`unexpected ${action} ${JSON.stringify(args)}`);
  });
  check('live: failed audit chain verification warns (CG-32)',
    text(dom).includes('audit chain verification FAILED'));
  dom.window.close();
}
{
  const { dom } = await liveDom((action) => {
    if (action === 'getContext') return context;
    throw new Error('resolver exploded');
  });
  check('live: resolver failure is an error state, not demo',
    text(dom).includes('could not check this approval')
    && text(dom).includes('resolver exploded')
    && !text(dom).includes('Local preview'));
  dom.window.close();
}

{
  // Backend shapes: unbound + proposals, bind confirm payload, {error}
  const proposal = { id: 'p1', type: 'field-threshold', statement: 'budget <= 800',
    binding: { field: 'budget', op: '<=', value: 800 }, rationale: 'budget is 800' };
  const { dom, calls } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    const op = args.payload?.op ?? args.functionKey;
    if (op === 'getVerdict') return { verdict: 'unbound', premises: [],
      proposals: [proposal], coverage: { bound: 0, proposed: 1 }, auditChain: [] };
    if (op === 'bindPremises') return { verdict: 'valid', issueKey: 'PAY-999',
      approver: { accountId: 'user:approver', displayName: 'Ada' },
      premises: [{ premiseId: 'p1', statement: 'budget <= 800', holds: true }],
      proposals: [], coverage: { bound: 1, proposed: 1 }, auditChain: [] };
    throw new Error(`unexpected op ${op}`);
  });
  check('live: unbound + proposal picker from backend shape',
    text(dom).includes('Unbound — VOID is not guarding this issue')
    && text(dom).includes('budget <= 800'));
  check('live: review premise starts unchecked (no rubber stamp)',
    ![...dom.window.document.querySelectorAll('input[type=checkbox]')]
      .some((b) => b.checked));
  dom.window.document.querySelector('input[type=checkbox]').click();
  await sleep(50);
  clickBtn(dom, 'Bind premises (1)'); await sleep(800);
  const bindCall = calls.find(([, a]) => a?.payload?.op === 'bindPremises');
  check('live: bind sends mode=confirm + selectedIds + shown proposals',
    bindCall?.[1]?.functionKey === 'bindPremises'
    && bindCall[1].payload.mode === 'confirm'
    && bindCall[1].payload.confirmMode === 'manual'
    && JSON.stringify(bindCall[1].payload.selectedIds) === '["p1"]'
    && bindCall[1].payload.proposals?.[0]?.binding?.field === 'budget');
  check('live: bind result renders valid', text(dom).includes('Approval valid'));
  dom.window.close();
}
{
  // { error } return (not a throw) surfaces as the error state.
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    return { error: 'only the original approver (Ada) can re-decide PAY-999' };
  });
  check('live: {error} payload is surfaced, not rendered as a verdict',
    text(dom).includes('could not check this approval')
    && text(dom).includes('only the original approver'));
  dom.window.close();
}
{
  // CG-04: a transient check failure renders as its own state — the
  // panel must not present it as a void (or as valid).
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    if (action === 'invoke' && args.functionKey === 'getVerdict') {
      return { verdict: 'check-failed', issueKey: 'PAY-999',
        storedVerdict: 'valid',
        checkFailed: 'issue PAY-999 fetch failed with 429',
        approver: { displayName: 'Ada Approver' }, canRedecide: false,
        premises: [{ premiseId: 'p1', statement: 'refund cap <= 1000',
          holds: false, transient: true, currentValue: null,
          detail: 'not checked: page fetch 429' }],
        voidReasons: [],
        coverage: { bound: 1, proposed: 3, unattested: [] },
        proposedPremises: [], auditChain: [] };
    }
    throw new Error(`unexpected ${action} ${JSON.stringify(args)}`);
  });
  check('live: check-failed renders as its own state, never as void',
    text(dom).includes('Check failed — no verdict taken')
    && text(dom).includes('not checked (transient failure')
    && !text(dom).includes('VOID — approval no longer holds'));
  dom.window.close();
}
{
  // seedDemo creates its own issue: notice points there, current
  // issue keeps its real (unbound) verdict.
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    const op = args.payload?.op ?? args.functionKey;
    if (op === 'seedDemo') return { seeded: true,
      created: { issueKey: 'PAY-1000', pageId: '123' },
      seededDemo: { issueKey: 'PAY-1000', verdict: 'valid',
        premises: [{ id: 'p1', statement: 'refund cap <= 1000', holds: true }],
        coverage: { bound: 3, proposed: 5, unguarded: ['budget <= 800'] },
        // An older backend still sends this; the panel must not print it.
        rovoQuestion: 'Is the PAY-1000 approval still valid? Why?' },
      judgeNextSteps: { rovoQuestion: 'Is the PAY-1000 approval still valid? Why?' },
      verdict: { verdict: 'valid', issueKey: 'PAY-1000', premises: [] } };
    return { verdict: 'unbound', premises: [], proposals: [],
      firstRun: true, seededDemo: null,
      coverage: { bound: 0, proposed: 0 } };
  });
  check('live: first-run seed leads the unbound panel',
    text(dom).includes('First run on this site'));
  clickBtn(dom, 'Seed demo approval'); await sleep(800);
  check('live: one-click seed shows seeded verdict inline, keeps current verdict',
    text(dom).includes('seeded on PAY-1000')
    && text(dom).includes('PAY-1000: Approval valid')
    && text(dom).includes('Unbound — VOID is not guarding this issue'));
  check('live: U12 seeded issue key is a link',
    Boolean(dom.window.document.querySelector('a.issue-link[href="/browse/PAY-1000"]')));
  // CG-44: Rovo has no VOID actions until app.rovo ships (CG-05), so the
  // panel must not tell anyone to ask Rovo — seed notice or seed card.
  check('live: no Ask-Rovo guidance in seed notice or seeded card',
    !/rovo/i.test(text(dom)));
  dom.window.close();
}

{
  // Confirm-all-safe sends exactly the safe tier in one click.
  const proposals = [
    { id: 'p1', type: 'state-assertion', statement: 'no new external dependency',
      confirmTier: 'safe', binding: { kind: 'link-type-absent', value: 'depends-on-external' } },
    { id: 'p2', type: 'field-threshold', statement: 'budget <= 800',
      confirmTier: 'review', binding: { field: 'budget', op: '<=', value: 800 } },
  ];
  const { dom, calls } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    const op = args.payload?.op ?? args.functionKey;
    if (op === 'getVerdict') return { verdict: 'unbound', premises: [],
      proposals, coverage: { bound: 0, proposed: 2 }, auditChain: [] };
    if (op === 'bindPremises') return { verdict: 'valid', issueKey: 'PAY-999',
      approver: { accountId: 'user:approver', displayName: 'Ada' },
      premises: [{ premiseId: 'p1', statement: proposals[0].statement, holds: true }],
      proposals: [], coverage: { bound: 1, proposed: 2, safe: 1, review: 0,
        unguarded: ['budget <= 800'] },
      confirmation: { mode: 'confirm-all-safe' }, auditChain: [] };
    throw new Error(`unexpected op ${op}`);
  });
  check('live: meter shows 1/2 with review premise unguarded by name',
    text(dom).includes('Signing now guards 1/2')
    && text(dom).includes('Left unguarded if you sign now:'));
  clickBtn(dom, 'Confirm all safe (1) & sign'); await sleep(800);
  const bindCall = calls.find(([, a]) => a?.payload?.op === 'bindPremises');
  check('live: confirm-all-safe sends only safe ids + mode label',
    JSON.stringify(bindCall?.[1]?.payload.selectedIds) === '["p1"]'
    && bindCall[1].payload.confirmMode === 'confirm-all-safe');
  check('live: signed coverage names the unguarded remainder + mode',
    text(dom).includes('1/2 proposed premises signed')
    && text(dom).includes('via confirm-all-safe')
    && text(dom).includes('budget <= 800'));
  dom.window.close();
}

{
  // Re-evaluate success notice must render exactly once (it used to be
  // mirrored into the aria-live region as well as the visible notice).
  const validVerdict = { verdict: 'valid', issueKey: 'PAY-999',
    approver: { displayName: 'Ada Approver' }, canRedecide: false,
    premises: [{ id: 'p1', statement: 'refund cap ≤ 1000', holds: true, currentValue: 500 }],
    voidReasons: [], coverage: { bound: 1, proposed: 1, unattested: [] },
    proposedPremises: [], audit: [] };
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    const op = args.payload?.op ?? args.functionKey;
    if (op === 'getVerdict' || op === 'reevaluate') return validVerdict;
    throw new Error(`unexpected op ${op}`);
  });
  clickBtn(dom, 'Re-evaluate'); await sleep(800);
  const occurrences = text(dom)
    .split('Re-evaluated against current issue and spec state.').length - 1;
  check('live: re-evaluate notice appears exactly once', occurrences === 1);
  dom.window.close();
}

{
  // U7: a seed that fails at discover-space is a recoverable panel
  // state with plain next steps — not the generic error screen — and
  // the retry button re-seeds once the space exists.
  let spacesReady = false;
  const { dom, calls } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    const op = args.payload?.op ?? args.functionKey;
    if (op === 'seedDemo') {
      if (!spacesReady) return { seeded: false, stage: 'discover-space',
        detail: 'no non-personal Confluence space visible to the app',
        created: { scopeIssueKeys: [] } };
      return { seeded: true, created: { issueKey: 'PAY-999', pageId: '123' },
        verdict: { verdict: 'valid', issueKey: 'PAY-999', premises: [],
          coverage: { bound: 3, proposed: 3 } } };
    }
    if (op === 'getVerdict') return { verdict: 'no-approval', premises: [],
      proposals: [], firstRun: true, seededDemo: null,
      coverage: { bound: 0, proposed: 0 } };
    throw new Error(`unexpected op ${op}`);
  });
  clickBtn(dom, 'Seed demo approval'); await sleep(800);
  check('live: U7 seed failure shows guidance, not the error screen',
    text(dom).includes('Seeding did not finish')
    && text(dom).includes('no shared space VOID can use yet')
    && text(dom).includes('Nothing was created')
    && !text(dom).includes('could not check this approval'));
  spacesReady = true;
  clickBtn(dom, 'Try seeding again'); await sleep(800);
  check('live: U7 retry after fixing the space seeds successfully',
    text(dom).includes('Approval valid'));
  dom.window.close();
}
{
  // U7: marker exists but the approval record is gone — the retry is
  // the guided force path, and the panel says so.
  const seedPayloads = [];
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    const op = args.payload?.op ?? args.functionKey;
    if (op === 'seedDemo') {
      seedPayloads.push(args.payload);
      if (!args.payload.force) return { seeded: false, stage: 'verify-seed',
        alreadySeeded: true, detail: 'seeded approval missing',
        created: { issueKey: 'PAY-555', scopeIssueKeys: [] } };
      return { seeded: true, created: { issueKey: 'PAY-999', pageId: '123' },
        verdict: { verdict: 'valid', issueKey: 'PAY-999', premises: [],
          coverage: { bound: 3, proposed: 3 } } };
    }
    if (op === 'getVerdict') return { verdict: 'no-approval', premises: [],
      proposals: [], firstRun: true, seededDemo: null,
      coverage: { bound: 0, proposed: 0 } };
    throw new Error(`unexpected op ${op}`);
  });
  clickBtn(dom, 'Seed demo approval'); await sleep(800);
  check('live: U7 broken prior seed offers the force re-seed by name',
    text(dom).includes('approval record is missing')
    && text(dom).includes('Re-seed demo (force)'));
  clickBtn(dom, 'Re-seed demo (force)'); await sleep(800);
  check('live: U7 force retry sends force:true and lands',
    seedPayloads.length === 2 && seedPayloads[1].force === true
    && text(dom).includes('Approval valid'));
  dom.window.close();
}
{
  // U8: returning to the tab re-checks on its own; an unsaved picker
  // selection blocks the auto-refresh so a choice is never wiped.
  let verdictCalls = 0;
  const proposals = [
    { id: 'p1', type: 'state-assertion', statement: 'no new external dependency',
      confirmTier: 'safe', binding: { kind: 'link-type-absent', value: 'depends-on-external' } },
    { id: 'p2', type: 'field-threshold', statement: 'budget <= 800',
      confirmTier: 'review', binding: { field: 'budget', op: '<=', value: 800 } },
  ];
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    const op = args.payload?.op ?? args.functionKey;
    if (op === 'getVerdict') { verdictCalls++; return { verdict: 'unbound',
      premises: [], proposals, coverage: { bound: 0, proposed: 2 },
      auditChain: [] }; }
    throw new Error(`unexpected op ${op}`);
  });
  check('live: U8 header shows when the panel last checked',
    text(dom).includes('Checked '));
  await sleep(5200);   // outlast the 5 s auto-refresh guard
  const before = verdictCalls;
  dom.window.dispatchEvent(new dom.window.Event('focus'));
  await sleep(800);
  check('live: U8 focus re-checks without a click', verdictCalls > before);
  // Dirty the selection, wait out the 5 s guard, focus again: no call.
  dom.window.document.querySelectorAll('input[type=checkbox]')[1].click();
  await sleep(5200);
  const dirtyAt = verdictCalls;
  dom.window.dispatchEvent(new dom.window.Event('focus'));
  await sleep(800);
  check('live: U8 auto-refresh never wipes an unsaved selection',
    verdictCalls === dirtyAt);
  dom.window.close();
}
{
  // U9: re-decide picker starts collapsed on the VOID screen; a healed
  // void is surfaced under the banner, not buried in the audit fold.
  const voidVerdict = { verdict: 'void', issueKey: 'PAY-999',
    approver: { displayName: 'Ada Approver' }, canRedecide: true,
    premises: [{ id: 'p1', statement: 'refund cap ≤ 1000', holds: false, currentValue: 5000 }],
    voidReasons: [{ premiseId: 'p1', statement: 'refund cap ≤ 1000',
      change: '500 -> 5000' }],
    coverage: { bound: 1, proposed: 2, unattested: [] },
    proposedPremises: [
      { id: 'p1', type: 'evidence-anchor', statement: 'refund cap ≤ 1000',
        confirmTier: 'safe', binding: { mode: 'extract-threshold' } }],
    audit: [{ event: 'voided', at: '2026-12-19T16:42:00Z', actor: 'Editor',
               detail: 'refund cap ≤ 1000 [500 -> 5000]', hash: 'f6e5d4c3b2a1' }] };
  const healedVerdict = { ...voidVerdict, verdict: 'valid',
    premises: [{ id: 'p1', statement: 'refund cap ≤ 1000', holds: true, currentValue: 500 }],
    voidReasons: [],
    audit: [...voidVerdict.audit,
      { event: 'healed', at: '2026-12-19T17:05:00Z', actor: 'Editor',
        detail: 'refund cap ≤ 1000 [5000 -> 500]', hash: 'a1b2c3d4e5f6' }] };
  let current = voidVerdict;
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    const op = args.payload?.op ?? args.functionKey;
    if (op === 'getVerdict' || op === 'reevaluate') return current;
    throw new Error(`unexpected op ${op}`);
  });
  check('live: U9 re-decide starts collapsed on the VOID screen',
    text(dom).includes('Re-decide with fresh premises…')
    && dom.window.document.querySelectorAll('input[type=checkbox]').length === 0);
  clickBtn(dom, 'Re-decide with fresh premises…'); await sleep(100);
  check('live: U9 re-decide opens the picker on demand',
    dom.window.document.querySelectorAll('input[type=checkbox]').length === 1);
  current = healedVerdict;
  clickBtn(dom, 'Re-evaluate'); await sleep(800);
  check('live: U9 healed void is surfaced under the banner',
    text(dom).includes('Voided') && text(dom).includes('healed')
    && text(dom).includes('both kept in the audit history'));
  dom.window.close();
}
{
  // B-extra (CG-63): a persistWarning rides with the verdict — the
  // panel shows the warning and does NOT cover it with the success
  // notice.
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    const op = args.payload?.op ?? args.functionKey;
    if (op === 'getVerdict') return { verdict: 'valid', issueKey: 'PAY-999',
      approver: { displayName: 'Ada Approver' }, canRedecide: false,
      premises: [{ id: 'p1', statement: 'refund cap ≤ 1000', holds: true, currentValue: 500 }],
      voidReasons: [], coverage: { bound: 1, proposed: 1, unattested: [] },
      proposedPremises: [], audit: [] };
    if (op === 'reevaluate') return { verdict: 'void', issueKey: 'PAY-999',
      approver: { displayName: 'Ada Approver' }, canRedecide: false,
      premises: [{ id: 'p1', statement: 'refund cap ≤ 1000', holds: false, currentValue: 5000 }],
      voidReasons: [{ premiseId: 'p1', statement: 'refund cap ≤ 1000',
        change: '500 -> 5000' }],
      coverage: { bound: 1, proposed: 1, unattested: [] },
      proposedPremises: [], audit: [],
      persistWarning: 'verdict changed but could not be recorded (concurrent writes); press Re-evaluate' };
    throw new Error(`unexpected op ${op}`);
  });
  clickBtn(dom, 'Re-evaluate'); await sleep(800);
  check('live: persistWarning is shown and not covered by a success notice',
    text(dom).includes('could not be recorded (concurrent writes)')
    && !text(dom).includes('Re-evaluated against current issue and spec state.'));
  dom.window.close();
}

{
  // Dot R2 B3/U12: the Signed premises list speaks plainly too — the
  // raw diagnostic and the raw anchor id stay out of it — and a
  // premise whose anchor names a page links to that page.
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    if (action === 'invoke' && args.functionKey === 'getVerdict') {
      return { verdict: 'void', issueKey: 'PAY-999',
        approver: { displayName: 'Ada Approver' }, canRedecide: false,
        premises: [
          { id: 'p1', statement: 'refund cap ≤ 1000 (in confluence:3702785#refund-policy)',
            holds: false, currentValue: 5000, detail: 'refund cap: 5000 <= 1000' },
          { id: 'p2', statement: 'budget ≤ 800 (in confluence:3702785#budget)',
            holds: false, currentValue: null,
            detail: 'could no longer find the bound value in confluence:3702785#budget' }],
        voidReasons: [],
        coverage: { bound: 2, proposed: 3, unattested: [] },
        proposedPremises: [], audit: [], auditChainValid: true };
    }
    throw new Error(`unexpected ${action} ${JSON.stringify(args)}`);
  });
  check('live: B3 premise detail humanized in the signed-premises list',
    text(dom).includes('refund cap is now 5000 — crosses the signed bound ≤ 1000'));
  check('live: B3 raw anchor never reaches the premise list',
    !text(dom).includes('confluence:3702785')
    && text(dom).includes('the Confluence spec, section "budget"'));
  check('live: U12 spec page link points at the premise page',
    dom.window.document.querySelector('a.spec-link')?.getAttribute('href')
      === '/wiki/pages/viewpage.action?pageId=3702785');
  dom.window.close();
}

{
  // Closeout N1: the REAL seed shape. The statement below is copied
  // character-for-character from what seedDemo writes (src/index.js:
  // `refund cap <= 1000 (in confluence:${pageId}#refund-policy)`),
  // not hand-shaped for the panel — the seeded issue is the first
  // thing a judge opens, and its premise must carry the spec link.
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    if (action === 'invoke' && args.functionKey === 'getVerdict') {
      return { verdict: 'valid', issueKey: 'PAY-1000',
        approver: { displayName: 'VOID seed' }, canRedecide: false,
        premises: [
          { id: 'p1', statement: 'refund cap <= 1000 (in confluence:4242#refund-policy)',
            holds: true, currentValue: 500 }],
        voidReasons: [],
        coverage: { bound: 3, proposed: 3, unattested: [] },
        proposedPremises: [], audit: [], auditChainValid: true };
    }
    throw new Error(`unexpected ${action} ${JSON.stringify(args)}`);
  });
  check('live: N1 seeded premise renders a spec link to its own page',
    dom.window.document.querySelector('a.spec-link')?.getAttribute('href')
      === '/wiki/pages/viewpage.action?pageId=4242');
  dom.window.close();
}
{
  // Dot R2 B-extra: a re-evaluate whose check fails transiently shows
  // the failure — it must not wear the "Re-evaluated…" success notice.
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    const op = args.payload?.op ?? args.functionKey;
    if (op === 'getVerdict') return { verdict: 'valid', issueKey: 'PAY-999',
      approver: { displayName: 'Ada Approver' }, canRedecide: false,
      premises: [{ id: 'p1', statement: 'refund cap ≤ 1000', holds: true, currentValue: 500 }],
      voidReasons: [], coverage: { bound: 1, proposed: 1, unattested: [] },
      proposedPremises: [], audit: [] };
    if (op === 'reevaluate') return { verdict: 'check-failed',
      issueKey: 'PAY-999', checkFailed: 'page fetch 429',
      storedVerdict: 'valid',
      premises: [{ id: 'p1', statement: 'refund cap ≤ 1000', holds: false,
        transient: true, currentValue: null, detail: 'not checked: page fetch 429' }],
      voidReasons: [], coverage: { bound: 1, proposed: 1, unattested: [] },
      proposedPremises: [], audit: [], auditChainValid: true };
    throw new Error(`unexpected op ${op}`);
  });
  clickBtn(dom, 'Re-evaluate'); await sleep(800);
  check('live: a failed check is shown as a failure, not a successful re-evaluation',
    text(dom).includes('no verdict was taken; showing the last recorded state')
    && !text(dom).includes('Re-evaluated against current issue and spec state.'));
  dom.window.close();
}
{
  // Dot R2 B1: the seed worked but its marker write failed — the
  // warning is the notice, not a footnote under a success line.
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    const op = args.payload?.op ?? args.functionKey;
    if (op === 'seedDemo') return { seeded: true,
      markerWarning: 'the demo was created, but the seed marker could not be recorded (store down); clicking Seed again may create a second demo',
      created: { issueKey: 'PAY-1000', pageId: '123' },
      seededDemo: { issueKey: 'PAY-1000', verdict: 'valid',
        premises: [{ id: 'p1', statement: 'refund cap <= 1000', holds: true }],
        coverage: { bound: 3, proposed: 5, unguarded: [] } },
      verdict: { verdict: 'valid', issueKey: 'PAY-1000', premises: [] } };
    return { verdict: 'unbound', premises: [], proposals: [],
      firstRun: true, seededDemo: null,
      coverage: { bound: 0, proposed: 0 } };
  });
  clickBtn(dom, 'Seed demo approval'); await sleep(800);
  check('live: a seed marker warning is the notice, not covered by success',
    text(dom).includes('seed marker could not be recorded')
    && !text(dom).includes('its live verdict is below'));
  dom.window.close();
}
{
  // Dot R2 B1: rollback that hit a 403 did not clean the site up, and
  // the guidance must say so.
  const { dom } = await liveDom((action, args) => {
    if (action === 'getContext') return context;
    const op = args.payload?.op ?? args.functionKey;
    if (op === 'seedDemo') return { seeded: false,
      stage: 'store-seed-approval', detail: 'app property write failed',
      created: { issueKey: 'PAY-2', pageId: '55' },
      rolledBack: ['PAY-2:403', 'page 55:deleted'] };
    return { verdict: 'unbound', premises: [], proposals: [],
      firstRun: true, seededDemo: null,
      coverage: { bound: 0, proposed: 0 } };
  });
  clickBtn(dom, 'Seed demo approval'); await sleep(800);
  check('live: a failed rollback is reported as partial, never as a clean site',
    text(dom).includes('could not be deleted')
    && !text(dom).includes('the site is as it was'));
  dom.window.close();
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall smoke checks passed');
process.exit(failures ? 1 : 0);
