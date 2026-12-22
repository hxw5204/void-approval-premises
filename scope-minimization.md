# Scope minimization — CG-09 local analysis (2026-12-16)

Local half of CG-09: every one of the 10 manifest scopes argued from
the routes the adapter actually calls (`src/atlassian.js` is the only
file that talks to Atlassian), plus the deletion-candidate list. The
other half — proving a reduced manifest still works — needs a live
dev deploy and stays on the 12/17 session checklist below. **No scope
is removed from `manifest.yml` by this document.**

## Route inventory (all of them, from src/atlassian.js)

Jira:
- `GET /rest/api/3/field` — custom-field name metadata (evaluation)
- `GET /rest/api/3/issue/{key}?fields=*all` — snapshot issue read (evaluation)
- `GET /rest/api/3/issue/{key}/remotelink` — evidence discovery (evaluation)
- `GET /rest/api/3/project/search` — seed project discovery
- `GET /rest/api/3/issue/createmeta…` (+ issuetypes fallback) — seed
- `GET /rest/api/3/serverInfo` — seed remote-link base URL
- `POST /rest/api/3/issue`, `POST /rest/api/3/issueLink`,
  `POST /rest/api/3/issue/{key}/remotelink` — seed creation
- `DELETE /rest/api/3/issue/{key}` — seed-failure rollback

Confluence:
- `GET /wiki/api/v2/pages/{id}?body-format=storage` — evidence read (evaluation)
- `GET /wiki/api/v2/spaces?limit=50` — seed space discovery
- `POST /wiki/api/v2/pages` — seed page creation
- `DELETE /wiki/api/v2/pages/{id}` — seed-failure rollback

There is no other Atlassian call in the codebase. In particular there
is **no** content search / CQL / content-summary call anywhere: page
discovery runs off Jira remote links, description links, premise
bindings and stored page ids only.

## Per-scope verdict

| # | Scope | Verdict | Argument |
|---|---|---|---|
| 1 | `read:jira-work` | KEEP | Covers every Jira GET above; evaluation cannot run without it. |
| 2 | `write:jira-work` | KEEP | Seed-only: issue create/link/remotelink + rollback delete. Removing it removes the one-click seed and its cleanup. |
| 3 | `read:confluence-content.all` | DELETE CANDIDATE (family duplicate) | The only Confluence content read is the v2 page GET, which granular `read:page:confluence` also covers. One of the pair is dead weight; which one is operative is a live question (see procedure). |
| 4 | `read:confluence-content.summary` | KEEP (event subscription) | No route in the adapter calls any summary/search endpoint — but the scope is not for REST calls. Atlassian's Confluence events reference states it is "Required for all page, live doc, and blog post events": without it, the page trigger receives nothing. An earlier draft of this file called it deletion candidate #1 on the strength of the missing REST call alone; that was wrong — the events reference settles it, and the README scope table says the same. |
| 5 | `write:confluence-content` | DELETE CANDIDATE (family duplicate) | v2 page POST/DELETE are also covered by granular `write:page:confluence`. |
| 6 | `read:confluence-space.summary` | DELETE CANDIDATE (family duplicate) | v2 spaces GET is also covered by granular `read:space:confluence`. |
| 7 | `read:page:confluence` | KEEP (presumptive) | Granular cover for the v2 page GET — the evaluation's core read. Kept unless the live test shows the classic family is the operative one, in which case the granular set is cut instead. |
| 8 | `read:space:confluence` | KEEP (presumptive) | Granular cover for the v2 spaces GET (seed discovery). Same caveat as #7. |
| 9 | `write:page:confluence` | KEEP (presumptive) | Granular cover for v2 page POST/DELETE (seed + rollback). Same caveat as #7. |
| 10 | `storage:app` | KEEP (migration window) | Legacy KVS reads only: pre-CG-47 approvals migrate into app properties on first read. Deletion candidate once no pre-migration installs remain. |
| 11 | `read:app-data:jira` | KEEP | Site-scoped app properties hold approvals, indexes, audit chain — the only store both product installations can see (CG-47). |
| 12 | `write:app-data:jira` | KEEP | Writes the same app properties. |
| 13 | `delete:page:confluence` | KEEP | Seed rollback deletes the demo spec page (CG-29). |

Target end state if the classic family proves removable:
**9 scopes** — `read:jira-work`, `write:jira-work`,
`read:confluence-content.summary` (event subscription, row 4),
`read:page:confluence`, `read:space:confluence`,
`write:page:confluence`, `delete:page:confluence`,
`read:app-data:jira`, `write:app-data:jira`
(`storage:app` drops after the legacy-migration window).

## Live verification procedure (12/17 dev session, needs Haosen's login)

1. Build a variant manifest with the three family-duplicate
   candidates removed (content.all, space.summary,
   write:confluence-content); deploy to the dev environment only.
   `read:confluence-content.summary` is not a candidate — the page
   trigger needs it (see row 4), and removing it would silence the
   trigger rather than test a scope family.
2. Exercise every route family against it, in this order:
   seed (spaces GET, page POST, issue POST, issueLink POST,
   remotelink POST, serverInfo GET) → bind + evaluate (issue GET,
   field GET, remotelink GET, page GET) → page-edit trigger → void →
   rollback → heal → forced seed failure (rollback: page DELETE,
   issue DELETE).
3. Any 403: Forge logs name the missing scope. Restore **that one
   only**, record here which endpoint actually required it, and
   continue. If a v2 endpoint turns out to require the classic scope,
   the granular twin becomes the deletion candidate instead — the
   goal is one family, not a specific family.
4. Record the outcome in this file and in register CG-09; only then
   change the shipped `manifest.yml`, and re-run
   `node verify-submission.mjs` (scope count line) after the change.
