# VOID — judge install and test guide

Others expire approvals when things change. VOID expires them when the
reasons stop being true.

> What ran live, exactly: on 2026-12-21 the dev site's seeded
> issue (CLSD-9, dev deployment of the v2.1.0 code) ran all six walk steps — valid, a
> typo edit, a $900 edit, a void, a heal, an unbound issue. The
> judgetest site (production v2.1.0) ran valid → void → healed on
> KAN-7, plus the unbound check on a second issue; the typo and
> $900 steps did not run there. A fresh site installed from the
> link below (void-fresh-1222, v2.1.0) ran seed-failure, then
> valid → void → healed. On the next build (v2.2.0, later that
> night) the panel checks passed on KAN-7 and CLSD-9, and a spec
> edit made with no panel open voided KAN-7 in the production log
> (2026-12-21 23:51:53 CST). The seeded issue key is
> site-dependent — the panel prints yours, as a link. On 2026-12-22 the full walk ran again on the judgetest site on the morning build (production v2.5.0) — valid, a typo-only edit, a $900 edit, a void at $5,000, a heal on rollback, and an unbound issue — and on the submitted build (production v2.6.0) a confirmation pass made with no panel open voided KAN-7 through the page trigger alone and healed it on rollback (production log: 2026-12-22T15:45:12.967Z, origin trigger.page, storedVerdict void → valid, chainLength 13). The only code change between v2.5.0 and v2.6.0 is the G1 partial-read refusal, which does not touch the walk's normal-value flows.

## Install

Before you start, three things the seed needs. The space item
bit me on a brand-new site; the other two are just how the demo
is built. All three are at the top:

- Jira and Confluence on the **same site** (the demo approval lives
  in Jira; one premise is bound inside a Confluence page).
- A Jira project you can create issues in, with at least one issue
  in it — the seed builds the demo in the project of the issue you
  are viewing.
- A **non-personal Confluence space**. A brand-new site has none
  until someone opens Confluence and finishes the welcome steps.
  Without one, the first seed fails and creates nothing; the panel
  says exactly that and offers the retry in place once a space
  exists.

1. Open the [installation link](https://developer.atlassian.com/console/install/965d300b-b5d1-4b95-a1e3-538ede345a50?signature=AYABeGv7V3f5pmV33%2FLvw0zq0e4AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBJs0xSE%2BhhCBfD7f8GYvQyQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDNg7FkLMl8nuxVN3WAIBEIA7xTBkkLbDbg3jJJerzX7FQPP5acWl7yb8yfQuzjyci9oX1Il%2F3Glw7RaPCqCmdnRdRr7woxXBK5oTgXEAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHV7UpStoG8777W3EIdO25sAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMwl61nntj5bz1Bv1vAgEQgDsIcvgcW77vxE4V0uTOi8tlo7wEteyUuaHxwIwTXOVXqnKJ6NlsHtojAPkBBOhkAGEcXLfJwOC7zaiJpgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAZsdPUc3NKu6%2FF2cfSLZkx4AAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAzidYqZyPlubvqHriICARCAO3%2Fs9kA37FPiglP2acfWPzQXUtc%2FqUGFOYFlzVsKHHItIUgX8g6tea3US7Gm6JF%2B6EAxLsE9ujVep6gPAgAAAAAMAAAQAAAAAAAAAAAAAAAAAFSoUYTGww1K9asjjELfofP%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKkRc2vYolcf1PruLnycoekyVdRougl4e7R8e8GfMCcTQlNwOYKu6HNqhg1EeG1XjvbIcbNuthGlTLl2U1qZvIjiiI%3D&product=confluence&product=jira)
   and install onto a site where you are an admin. The link carries
   both products; if the installer asks per product, complete it for
   Jira and for Confluence on that same site. On my 2026-12-21
   fresh-site run the new site did not appear in the install picker
   until Confluence had been added to it, so adding Confluence first
   is the safe order. If the Confluence install fails on the first
   attempt, retry it — on the 2026-12-18 fresh-site run it failed
   once and succeeded on the retry.
2. Approve the scopes (13; each is justified in the README scope
   table). The Jira and Confluence content write scopes belong to
   the one-click seed: they create the demo artifacts as you, the
   installing user, and delete them again if the seed fails
   partway. One write scope is not the seed's: write:app-data:jira
   stores VOID's own state — the verdicts, the premise indexes and
   the audit chain — in Forge app properties. Premise evaluation
   reads Jira and Confluence; it writes only that app state.
3. Open any Jira issue, click the **•••** menu at the top right of
   the issue, choose **View app actions**, then **VOID — approval
   premises**. The panel is not in the issue view's panel area and
   not in a collapsed Apps section — the app-actions menu is the way
   in.

## Seed (one click)

In the panel, click **Seed demo approval**. It creates three scope
issues and a new release-approval issue in the project of the issue
you are viewing, plus a Confluence spec page ("Payments checkout v2 —
spec", refund cap $500), links them, and
binds three premises. The seed lands on the new issue, not the one
you clicked from: the panel prints the new issue's key — as a link —
and its live verdict (**valid**), and the issue you started from
stays **Unbound** with a pointer to the seeded one. Open the seeded
issue for the steps below; its premise list links to the spec page,
so open the spec from there. Click Seed once; a second click is
unnecessary.

Confirmed live on 2026-12-21, twice. On the judgetest site
(production v2.1.0), seeding created KAN-7 and the valid → void →
healed sequence passed there, with the audit history showing
"Audit chain verified"; the typo and $900 steps ran on the dev
site's seeded issue, not on judgetest. On a brand-new site
(void-fresh-1222.atlassian.net) installed from the link above, the
first seed failed — the site had no Confluence space yet, and
nothing was created; after the welcome wizard created a space,
the second seed succeeded and the valid → void → healed sequence
passed there too. Your seeded key will differ.

## Reproduction (five steps)

For every step: edit in Confluence, then go back to the seeded
issue's tab. The panel re-checks on its own when the tab becomes
visible again — the header shows when it last checked. The change
triggers also re-evaluate in the background: on 2026-12-21 a spec
edit made with no panel open voided the seeded approval in the
production log (23:51:53 CST, routed and appended). If you want it
now, press **Re-evaluate**.

1. **Words change, approval stays.** In the seeded spec, introduce a
   typo (change a word, e.g. "business" → "buisness") without
   touching the $500. Save, then return to the issue tab.
   Expected: still **valid**, no diff.
2. **Facts move inside the bound.** Edit the cap $500 to $900, then
   return to the tab. Expected: still **valid** — under the signed
   $1,000 bound.
3. **Facts cross the bound.** Edit the cap to $5,000, then return.
   Expected: **void**, exact diff, falsified premise named, original
   approver on record as the one who must re-decide.
4. **Rollback heals.** Restore $500, then return. Expected:
   **valid** again, and the panel says the void happened and healed
   — both stay in the audit history.
5. **No premises, no blessing.** Open an issue never seeded. Expected:
   **unbound** — never valid.

## Bonus surfaces — not claimed

No bonus surface is claimed: the Rovo agent and `rovo:mcp`
declarations an earlier build carried were removed from the
manifest (never invoked live), and the panel path above is the
complete reproduction.

## Logic check without Atlassian

In the repo (Node 18+): `npm test` (209 tests), `npm run benchmark` (13-task
fixture set, opponents modelled), `npm run demo`. That verifies the
logic; the install path above is the real test, and it was run end
to end from a fresh-site install on 2026-12-21 (see Seed).

One contract worth knowing when you edit the spec: currencies are
identity, not formatting. USD, EUR and GBP are fully supported; a
value restated in another recognized currency (C$, AUD$, ₹, ¥,
CAD, …) falsifies a premise signed in a different currency, and an
unrecognized or ambiguous currency marker makes the premise
unverifiable rather than silently matching. Numbers are compared
at the precision written: 20 fractional digits is the input-format
bound, a comparison is exact only where the value is exactly
representable, and a value that is not — or that needs more than
the bound — is unverifiable rather than rounded to a neighbour.

## Honest limits

VOID guards the premises the approver signed and prints its coverage.
Changes on a path no signed premise watches are reported as
unattested, not silently passed. A number written against a
non-currency unit with no separator (500ms, 500seats) is not read
as a value: the premise reports unverifiable rather than guessing —
only number-and-unit written apart is supported. Inside a section a premise watches,
wording that does not move a bound value is not separately flagged —
VOID guards the signed facts, not every sentence around them.
An approval with no premises reads **unbound**, never valid. Deleted
or moved evidence fails closed. Evidence the app can no longer read
(a permission change, say) reports **Check failed** and the stored
verdict stands — not silently passed, and not voided over a fetch
problem. Concurrent writes are last-write-wins: a re-check that
finds no change never writes, transitions are read back and the
panel warns when one did not land as computed, but two genuine
transitions racing can still overwrite each other and lose an
entry; the next check re-derives the verdict from live evidence.
The audit chain catches altered or reordered entries; removing the
newest entries is not detectable. The seeded approval is fictional
demo data created on your site.

Built with AI assistance for implementation; concept, design
decisions, and review are mine.
