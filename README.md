# VOID — approvals bound to premises

Others expire approvals when things change. VOID expires them when the
reasons stop being true.

An approver confirms up to five machine-checkable premises —
for example a refund-cap bound read from the number inside a
Confluence spec (the demo signs ≤ 1000 over a spec that says $500),
`scope = {three linked stories}`, `no new external dependency`.
Deterministic code re-evaluates them on change or on demand. Wording edits
stay silent. A falsified premise voids the approval with the exact diff
and the original approver on record to re-decide. Rollback heals it; the void
stays in a hash-chained audit log. No premises signed reads
**unbound**, never valid. Coverage is printed, not implied.

Forge app: Jira issue panel, Jira/Confluence change triggers,
site-scoped Forge app properties. An earlier build also declared a Rovo agent, `rovo:mcp` and
two read-only actions over the same checks; none of those surfaces
was invoked live, so their manifest declarations were removed for
this submission rather than shipped unexercised (the backend
handlers remain in `src`, tested and unwired). No LLM
decides anything; verdicts are reached by code alone.
Install it from the [installation link](https://developer.atlassian.com/console/install/965d300b-b5d1-4b95-a1e3-538ede345a50?signature=AYABeGv7V3f5pmV33%2FLvw0zq0e4AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBJs0xSE%2BhhCBfD7f8GYvQyQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDNg7FkLMl8nuxVN3WAIBEIA7xTBkkLbDbg3jJJerzX7FQPP5acWl7yb8yfQuzjyci9oX1Il%2F3Glw7RaPCqCmdnRdRr7woxXBK5oTgXEAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHV7UpStoG8777W3EIdO25sAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMwl61nntj5bz1Bv1vAgEQgDsIcvgcW77vxE4V0uTOi8tlo7wEteyUuaHxwIwTXOVXqnKJ6NlsHtojAPkBBOhkAGEcXLfJwOC7zaiJpgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAZsdPUc3NKu6%2FF2cfSLZkx4AAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAzidYqZyPlubvqHriICARCAO3%2Fs9kA37FPiglP2acfWPzQXUtc%2FqUGFOYFlzVsKHHItIUgX8g6tea3US7Gm6JF%2B6EAxLsE9ujVep6gPAgAAAAAMAAAQAAAAAAAAAAAAAAAAAFSoUYTGww1K9asjjELfofP%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKkRc2vYolcf1PruLnycoekyVdRougl4e7R8e8GfMCcTQlNwOYKu6HNqhg1EeG1XjvbIcbNuthGlTLl2U1qZvIjiiI%3D&product=confluence&product=jira)
(production, Sharing distribution; judge steps in `JUDGES.md`). Demo
video is added at filing. A fresh-site install from that link was
run on 2026-12-21 (see Status).

## Status (2026-12-21)

Production is deployed (Forge deployment v2.1.0, 2026-12-21) with
Sharing distribution on; the installation link above installs it.
Two live runs on 2026-12-21, both on sites the author created for
testing, not judges' sites. On the judgetest site, the seeded
approval KAN-7 read valid, voided on the $5,000 edit with the exact
diff, and healed on rollback; a never-seeded issue read unbound.
On a brand-new site (void-fresh-1222.atlassian.net), installed from
the link above: the first seed failed because the site had no
Confluence space yet — nothing was created — and after the
Confluence welcome wizard created one, the second seed succeeded
and the same valid → void → healed sequence passed. I keep the
first-seed failure in this paragraph because it is the likeliest
thing a judge hits; the panel in this checkout explains that
failure in plain words and offers the retry in place. Local
evidence on this checkout: 209 automated tests,
13-task fixture benchmark, 55 panel smoke checks. The full
2026-12-21 record is `23-run-2026-12-21.md` in the submission pack;
screen prints are in `live-proof-shots/`.

## Versions — two numbers, two different things

- **Code version: 0.1.0** (`package.json`). Anything quoting a VOID
  version means this number.
- **Forge deployment version** counts deploys per environment, not
  releases (production v2.1.0 on 2026-12-21 = dev v5.2.0, same
  code). Never compare the two numbers.

The seed is site-dependent by design: it creates the demo approval in
the project of the issue you are viewing (falling back to a discovered
project), in a non-personal Confluence space, and the panel prints the
real seeded issue key and spec title. There is no fixed demo key to
look for. That placement is the current code; the 2026-12-16 live
run, on the then-installed older build, seeded from MOBL-57 into
project CLSD instead.

## Scopes — all thirteen, each justified

Evaluation reads Jira and Confluence; it writes only VOID's own
state. The content write scopes (Jira work, Confluence content and
pages) exist solely for the one-click seed, and the seed creates
artifacts **as the installing user** (falling back to the app
identity only when no user context exists, and saying which ran —
current code, covered by local tests; which identity ran was not
recorded in the live run). `write:app-data:jira` is not the seed's:
it stores the approvals, premise indexes and the audit chain in
Forge app properties — that write is the product working.

| Scope | Used by | Why |
|---|---|---|
| `read:jira-work` | evaluation, panel, actions | read the issue, its fields, links and labels a premise binds to |
| `write:jira-work` | seed only | create the demo issue + scope issues and link them; delete them again if the seed fails partway |
| `read:confluence-content.all` | evaluation | read the full body of a spec page an evidence anchor binds to |
| `read:confluence-content.summary` | Confluence page trigger | Required for the page events the trigger consumes — Atlassian's Confluence events reference states it verbatim: "Required for all page, live doc, and blog post events" (developer.atlassian.com/platform/forge/events-reference/confluence/). The adapter makes no summary REST call; the scope exists for the event subscription. Not a deletion candidate — an earlier draft of this table called it unused, which was wrong. |
| `write:confluence-content` | seed only | create the demo spec page; delete it on seed-failure rollback |
| `read:confluence-space.summary` | seed only | list spaces to discover a non-personal space for the demo spec page |
| `read:page:confluence` | evaluation | granular scope for the Confluence v2 page-read endpoint the adapter calls |
| `read:space:confluence` | seed only | granular scope for the Confluence v2 spaces endpoint used in space discovery |
| `write:page:confluence` | seed only | granular scope for the Confluence v2 page-create endpoint the seed calls |
| `delete:page:confluence` | seed only | delete the demo spec page if the seed fails partway (rollback) |
| `read:app-data:jira` | engine state | read approvals, premise indexes and the hash-chained audit log from site-scoped Forge app properties — shared by the Jira and Confluence installations, whose KVS namespaces cannot see each other |
| `write:app-data:jira` | engine state | write the same app properties (approvals, indexes, audit chain) |
| `storage:app` | legacy migration only | read pre-existing approvals from this installation's Forge KVS once and migrate them into app properties |

Known redundancy, stated plainly: classic and granular Confluence
scopes are both declared for the same endpoints (content.all +
page, space.summary + space). Whether one family alone suffices
can only be settled on a live site; a reduced-scope dev deploy is
the cheapest test. Production shipped with all thirteen on
2026-12-17 rather than risk a consent change mid-submission; every
scope that survives that test should be cut before a Marketplace
listing — the consent screen is part of the product.
The per-scope argument from the actual route inventory, the
deletion-candidate list and the live test procedure are in
`scope-minimization.md`.

One post-contest item, stated plainly: restoring the Rovo surfaces
needs `app.rovo` metadata in `manifest.yml`, which the current Forge
CLI schema rejects; it becomes required for `rovo:mcp` apps from
2027-01-05 and will be enabled, with live evidence, when the modules
are restored.

```bash
npm test            # 209 tests
npm run benchmark   # 13 fixture tasks, opponents modelled (see below)
npm run demo        # demo scenes through the engine (fictional fixture)
npm run panel:test  # 55 panel jsdom smoke checks
node verify-submission.mjs   # submission gate: stale-copy/secret checks
node live-proof.mjs --help   # live-proof log init/check/local evidence
```

## Design decisions

1. **Typo silence needs extract-threshold anchors.** No hash survives a
   word change; binding to the number inside the text
   (`refund cap <= 1000`) does. Hash mode remains for sections where
   the substance itself is the premise.
2. **Fail closed.** Deleted or moved evidence, missing fields, a
   bound value that vanishes: all void, with the unreachability as
   the stated reason. Evidence the app can no longer read (a
   permission change, say) is a different case: the check reports
   Check failed and the stored verdict stands — not silently
   passed, and not voided over a fetch problem. VOID never guesses.
3. **Coverage is printed, not implied.** Unconfirmed proposals are
   named as unguarded, and changes on paths no premise watches are
   reported as unattested. Inside a watched section, wording that does
   not move a bound value is not separately flagged — VOID guards the
   signed facts, not every sentence around them. An approval with no
   signed premises is unbound.
4. **Code decides.** No LLM runs when a premise is evaluated, and
   there is no Forge LLM dependency. The Rovo agent and MCP action
   surfaces an earlier build declared were removed from the manifest
   for this submission; their handlers remain in `src`, unwired, and
   the panel resolver no longer exposes them.
5. **Seed failure leaves no orphans.** If artifact creation fails
   partway, created demo issues/page are deleted best-effort and the
   rollback result is reported in the seed response.
6. **Currency and precision are contracts, not guesses.** Fully
   supported currencies are USD, EUR and GBP (symbol, code or word).
   A marker for another recognized currency (C$, AUD$, ₹, ¥, CAD, …)
   reads as that currency: it falsifies a binding signed in a
   different one, and never passes as USD or as an unmarked number.
   A marker that names no single currency, or an unrecognized
   currency symbol, is indeterminate — the premise cannot be
   verified as written. Numbers are compared at the precision the
   author wrote. 20 fractional digits is the input-format bound,
   not a promise of exactness at every magnitude: a comparison is
   exact only where the value is exactly representable, and a value
   that cannot be represented exactly — or that needs more than
   the bound — is indeterminate too, never rounded to a neighbour
   or to zero.

## Benchmark, labelled honestly

13 hand-built fixture tasks check the engine against modelled
stale-dismissal and suspect-link behaviour — my models, hand-built
tasks, not field data and not a comparison against any shipped
product. Three tasks are cases VOID misses by design, including a
change nobody signed a premise for, and one fail-closed case where
evidence merely moved and the approval voided anyway. I would rather
void an approval whose evidence I can no longer check than bless it.

## Layout

| Path | What |
|---|---|
| `src/engine/` | Premise predicates, approval lifecycle, proposer, normalization, SHA-256 |
| `src/atlassian.js` | Jira/Confluence REST to live snapshot; seed creation + rollback |
| `src/index.js` | Forge entry: panel resolver (five ops), triggers, site-scoped app-properties store + indexes; action handlers kept unwired |
| `static/void-panel/` | Custom UI panel (single-file build, no external assets) |
| `benchmark/`, `demo/`, `fixtures/` | Fixture tasks, fictional demo scenario (logic check only) |
| `JUDGES.md` | Judge install, seed, reproduction steps, bonus surfaces (not claimed) |
| `verify-submission.mjs` | Local submission gate (stale copy, secrets, placeholders) |
| `live-proof.mjs` | Live-proof log template, validator, local-evidence capture |

Built with AI assistance; concept, design decisions, and review are
the author's.
