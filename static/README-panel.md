# VOID panel — Forge Custom UI

The Jira issue panel (`jira:issuePanel`, resource `main` →
`static/void-panel`). One self-contained file is deployed:
`void-panel/index.html` (CSS + JS inlined, **no external assets, no
CDN** — system fonts only, so it runs under Forge's CSP as-is).

## Build

```sh
npm --prefix static install   # @forge/bridge + esbuild (dev)
npm --prefix static run build # -> static/void-panel/index.html
npm --prefix static run check # verify built file (ops present, no external refs)
npm --prefix static test      # jsdom smoke: demo fallback + fake-bridge live path
```

Source lives in `void-panel/src/main.js` + `void-panel/src/panel-logic.js`
(pure confirm-tier / coverage-meter / first-run logic, unit-tested) +
`void-panel/src/styles.css`;
`static/build.mjs` bundles them (esbuild, minified) into the single
`index.html`. **Edit the sources, never the generated file.**
`void-panel/icon.svg` is the manifest icon and is not generated.

## How it connects

- `@forge/bridge` is bundled and loaded **dynamically**, only after
  `globalThis.__bridge.callBridge` is confirmed present — the bridge
  module throws at import time outside an Atlassian host.
- `view.getContext()` supplies the issue key
  (`context.extension.issue.key`), the viewer `accountId`, and the
  theme (`context.theme.colorMode` → light/dark). A context failure
  does not block the verdict: the resolver receives the issue from its
  own invocation context.
- All data flows through resolver `invoke(...)` calls (below). The
  panel holds no state of its own; after every mutation it renders the
  returned verdict, or re-fetches with `getVerdict` if the mutation
  returned only an acknowledgement.

## Resolver contract

Backend: `@forge/resolver` definitions on the panel's resolver
function. The panel calls exactly these five operations:

| Call | When | Payload |
|---|---|---|
| `invoke('getVerdict', { op })` | panel load, retry, after ack-only mutations | `{ op: 'getVerdict' }` |
| `invoke('bindPremises', { op, mode, confirmMode, selectedIds, proposals })` | unbound / no-approval: one-click confirm-all-safe, or approver checks premises and binds | `{ op: 'bindPremises', mode: 'confirm', confirmMode: 'confirm-all-safe'\|'manual' (advisory; backend re-derives), selectedIds: string[] (≥1; UI blocks 0), proposals: <the exact proposal objects shown> }` |
| `invoke('redecide', { op, confirmMode, selectedIds, proposals })` | void: approver signs fresh premises (safe tier pre-checked, one-click confirm-all-safe offered) | `{ op: 'redecide', confirmMode, selectedIds, proposals }` |
| `invoke('reevaluate', { op })` | "Re-evaluate" button: re-check premises against current issue/spec state | `{ op: 'reevaluate' }` |
| `invoke('seedDemo', { op })` | no-approval / unbound, first run: "Seed demo approval" (judge install path; one click, label states what it creates) | `{ op: 'seedDemo' }` |

`op` rides in the payload as well as the invoke key: the backend is a
single resolver handler dispatching on `payload.op` (falling back to
the invoke functionKey), so either routing convention works.
`proposals` echoes the exact objects the approver saw, so selected ids
can never silently remap if the snapshot moved between proposal and
confirm. `bindPremises` without `mode: 'confirm'` is the backend's
propose-only mode; the panel gets proposals from `getVerdict` instead
and always confirms.

The resolver derives the issue from its invocation context
(`context.extension.issue.key`); the panel does not send an issue key
in payloads, so a payload can never point at a different issue than
the one on screen.

### Response shape (all five ops)

Return the full verdict object (preferred), or an ack object without
`verdict`/`status`, in which case the panel immediately calls
`getVerdict`. Errors may be thrown/rejected **or** returned as
`{ error: '…' }` (the backend's convention, e.g. only the original
approver may re-decide) — both render the error state with the
message and a retry. An `error` travelling *with* a verdict (snapshot
unreachable) renders the verdict plus a warning banner. The panel
never falls back to demo data when the bridge is present, and never
renders an unknown verdict as valid (unrecognized `verdict` values
are treated as errors).

Proposals carry `confirmTier: 'safe'|'review'` + `tierReason` (safe =
voids only on fact changes; review = churn-sensitive, opt-in). Only the
safe tier is pre-checked. The picker meter names what signing now would
leave unguarded, and the signed record (`confirmation: { mode, by, at,
boundIds, declined }`, echoed in the audit detail) names what was left
unguarded and how it was signed — the backend derives `mode` from the
signed set, so claiming `confirm-all-safe` while signing review
premises records as `manual`.

`seedDemo` is the one non-verdict response:
`{ seeded: true, created: { issueKey, pageId }, verdict: {…},
firstRunVerdict: {…}, seededDemo: { issueKey, verdict, premises,
coverage } }` (or `{ seeded: false, stage, detail }`). The demo approval
lives on its own seeded issue, so the panel keeps showing the current
issue's real verdict — and renders the seeded demo's live verdict inline
below it, so the first verdict needs no navigation. `getVerdict` on an
unguarded issue likewise returns `firstRun: true` (nothing seeded yet;
panel leads with the seed) or `seededDemo: {…}` evaluated live at read
time, never replayed from seed time. Re-seeding is idempotent and also
returns the fresh verdict. The current backend
reports a missing approval as `verdict: 'unbound'`; the panel also
renders a distinct `no-approval` state if the backend ever sends it.

```jsonc
{
  "verdict": "valid" | "void" | "unbound" | "no-approval" | "check-failed",
  // "check-failed": the check itself failed transiently (429/5xx/network);
  // no premise was re-evaluated, the stored verdict stands, and premises
  // carry transient: true. It is never a void and never a fresh valid.
  "issueKey": "PAY-142",
  "approver": { "accountId": "…", "displayName": "Ada Approver" },
  "approvedAt": "2026-12-19T15:00:00Z",
  "voidedAt": "2026-12-19T16:42:00Z",        // void only
  "evaluatedAt": "2026-12-19T16:43:00Z",
  "canRedecide": true,                        // viewer is the approver;
                                              // false → panel names the
                                              // approver and hides the
                                              // action; omit → panel
                                              // shows it, backend enforces
  "premises": [                               // signed premises + results
    { "id": "p1", "statement": "refund cap ≤ 1000 (in spec#refund-policy)",
      "holds": false, "unreachable": false,
      "capturedValue": 500, "currentValue": 5000, "detail": "…" }
  ],
  "voidReasons": [                            // void only: the exact diff
    { "premiseId": "p1", "statement": "refund cap ≤ 1000 …",
      "change": "500 -> 5000", "detail": "…",
      "sourceRef": "spec#refund-policy",
      "changedBy": { "displayName": "Editor" },
      "changedAt": "2026-12-19T16:42:00Z" }
  ],
  "proposedPremises": [                       // for bind / re-decide pickers
    { "id": "p1", "statement": "…", "rationale": "why this is proposed",
      "confirmTier": "safe", "tierReason": "voids only if …" }
  ],
  "coverage": { "bound": 3, "proposed": 5, "safe": 2, "review": 1,
                "unguarded": ["budget <= 800"],
                "unattested": ["fields.labels"] },
  "confirmation": { "mode": "confirm-all-safe", "by": "…", "at": "…",
                    "boundIds": ["p1"], "declined": [{ "statement": "…" }] },
  "firstRun": false,                          // unguarded + nothing seeded
  "seededDemo": null,                         // or live demo verdict summary
  "audit": [                                  // optional; shown if present
    { "event": "capture|voided|healed|redecide", "at": "…",
      "actor": "…", "detail": "…", "hash": "…" }
  ],
  "note": "optional human-readable line (shown for unbound/no-approval)"
}
```

Field-name tolerance (so engine-native payloads work unchanged):
`results` for `premises`, `auditChain`/`history` for `audit`,
`proposals` for `proposedPremises`, `premiseId` for `id`,
`viewerIsApprover`/`isApprover` for `canRedecide`, string `approver`/
`changedBy`/`actor`, and a `{ body: { … } }` wrapper are all accepted.
`change` strings in `"500 -> 5000"` form render with a `→`.

Authorization is the backend's job: `bindPremises` and `redecide`
must verify the caller is entitled to sign (re-decide: the original
approver). The panel's `canRedecide` handling is presentation only.

## States rendered

`loading` (skeleton, `aria-busy`) · `valid` · `void` + exact diff +
approver re-decide (checkbox picker over fresh proposals, or
confirm-only when none are returned) · `unbound` + bind flow ·
`no-approval` + bind flow + seed-demo · `error` (verdict unknown —
explicitly "unchecked, not valid", with retry). Every verdict view
shows signed premises (holds / falsified / unreachable-fail-closed),
coverage (`bound/proposed` bar + unattested changes), and audit
history when returned.

## Local preview (no bridge)

Opened outside Jira (file, static host, design review) there is no
host bridge. The panel then renders **clearly labelled demo data** —
an amber "Local preview — demo data. Not connected to Jira" banner
with a state switcher (Valid / Void / Unbound / No approval) — and
bind / re-decide / seed actions simulate locally, with notices that
say "(simulated in local preview)". Demo data mirrors
`fixtures/demo-scenario.js` (PAY-142). This path can never trigger
inside Jira, and a live resolver failure can never degrade into it.

## Accessibility & design

Atlassian design-token colours (light + dark via
`prefers-color-scheme` and the Forge theme), status never conveyed by
colour alone (icon + lozenge + text), real buttons/checkboxes with a
`fieldset`/`legend` picker, `aria-live` action announcements,
`role="alert"` errors, visible focus rings, `prefers-reduced-motion`
respected, all resolver-supplied strings rendered via `textContent`
(no `innerHTML` with data).
