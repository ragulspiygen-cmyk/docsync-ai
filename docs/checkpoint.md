# Checkpoint: what is verified and what is not

Updated 2026-12-20. Rule from prompt P0/P8: nothing is listed as passed without terminal output.

## Verified (terminal output observed)

| Item | Evidence |
|---|---|
| Forge CLI 16.1.0 on Node 24.22.3, logged in | `forge --version`, `forge whoami` |
| Developer Space and demo site `one-atlas-gvrc.atlassian.net` (Jira, Confluence, Rovo; expires 2027-03-12) | `forge developer-spaces create`, `forge site provision` |
| Manifest valid: issue panel, `rovo:agent`, 2 `action`s, trigger, scopes, `app.compatibility` | `forge lint`: *No issues found* |
| Strict TypeScript compiles | `tsc --noEmit` exit 0 |
| 120 unit and integration tests pass | `vitest run`: *120 passed (120)* (2026-12-15) |
| Review fixes #1 #4 #5 #6 #7 (2026-12-20): repair for a stuck PUBLISHING, edited comments (past the 1,500-char cut-off and uncited) need acknowledgement, backend refuses a draft for a page no longer linked, reject takes the publish lock, a bad space allowlist allows no space | `vitest run`: *145 passed (145)*; undoing each fix makes its tests fail (1–4 failures each) |
| Page-notice tests can fail: removing the notice update from `createDraft` makes them fail | mutation run: *4 failed / 116 passed* |
| The new link-permission test can fail: removing the EDIT_ISSUES check makes it fail | mutation run: *1 failed / 77 passed* |
| The tests can fail: disabling the version guard makes the CONFLICT test fail | mutation run: *1 failed / 69 passed* |
| Deployed to the development environment (v2.2.0, with resolved-issue flagging and the Confluence page banner). No egress or external services | `forge deploy -e development` (2026-12-15) |
| `forge lint` clean with the new `confluence:pageBanner` module; no new scopes, so the installation stays *Up-to-date* | `npm run check`, `forge install list` |
| Installed in Jira (required) **and** Confluence on the demo site as one installation | `forge install list` |

## Covered by automated tests (in-memory Jira/Confluence fake, not the live site)

Happy path append and replace · version-pinned CONFLICT · STALE on deleted or edited cited comment · new evidence needs acknowledgement · simultaneous approvals produce exactly one PUT · PUT 409/403/503 · timeout after a successful PUT resolved by read-back with no second PUT · 429/502 read retry · read-back mismatch gives PUBLISHED_UNVERIFIED · interrupted-publish recovery (three outcomes) · invented and restricted source IDs refused · secrets blocked · injection-flagged sources warned · NO_CHANGE/NEEDS_CONTEXT never publishable · one active proposal per issue+page · wrong page and non-allowlisted space refused · macros and tables preserved · AI text cannot inject markup · trigger dedupe, self and irrelevant-event filtering · manifest gives the agent no write tool · linking/unlinking needs EDIT_ISSUES · unlinking or re-linking retires the old page's draft and change counter, and is refused while a publish runs · optional separation of duties blocks self-approval · plain words after `password:`/`api_key=` are not treated as secrets.

## Not yet verified on the live site (needs seeded data and a browser session)

| Item | How to verify |
|---|---|
| Panel renders on a real issue; `asUser` reads of Jira and Confluence from the Jira context | Seed, open the issue, link the page |
| The Confluence v2 `PUT` with our payload is accepted; the version increments | Approve a draft and check page history |
| Confluence keeps the anchor macros so read-back verification matches (real reserialization) | Expect VERIFIED, not PUBLISHED_UNVERIFIED |
| `rovo.open` opens the DocSync Analyst agent; the agent calls both actions; the payload shape and accountId in the action context match our handler | Click Analyze with Rovo, then `forge logs` |
| Agent output quality on SHOP-105 (cites 10203/10207, ignores 10201/10204/10206) | Manual review of the saved draft |
| Jira trigger delivers `avi:jira:commented:issue` with `issue.key` (delivery can lag up to about 3 minutes) | Add a comment, then `forge logs`; the panel shows the "may be out of date" banner |
| KVS `FAIL_IF_EXISTS` error behaviour in the real runtime | Double-click Approve; the logs show a single PUT |
| `GET /rest/api/3/mypermissions?issueKey=…&permissions=EDIT_ISSUES` as the user returns `havePermission` (scope `read:jira-work`, per the Jira v3 OpenAPI spec) | Link a page as an editor, then as a view-only user |
| Moving a linked issue to Done sets `resolvedAt` (the `avi:jira:updated:issue` payload carries `issue.fields.status.statusCategory` and changelog `toString`) | Transition SHOP-105 to Done, then `forge logs`: `-> recorded-resolved`; the panel shows "SHOP-105 is resolved" |
| The trigger's `asApp()` content-property write is allowed in Confluence (the app may need page or space permission) | After the transition, the page shows the banner; if not, `forge logs` shows `page notice … not updated (FORBIDDEN)` |
| `confluence:pageBanner` renders on the page, and the resolver gets `extension.content.id` | Open the linked page while a draft is in review |
| Content properties written through `/wiki/api/v2/pages/{id}/properties` (POST/PUT/DELETE) behave as the fake does, and don't change the page version | Page history unchanged after a notice update |
| Panel auto-refresh shows the Rovo draft without clicking Refresh | Click **Draft with Rovo**, wait for the agent to finish |

## Known limitations (by design for the MVP)

- Drafting a resolved issue takes one click (**Draft with Rovo**). Forge documents that agents started by Automation rules do not call CREATE actions, so drafting can't be fully automatic without bypassing that rule.
- One linked page per issue. No automatic discovery of affected pages.
- Edits only DocSync-managed sections (appended or replaced). Arbitrary paragraphs elsewhere on the page are never rewritten.
- The manual-draft form cites selected sources for the whole text, which is coarser than the agent's per-claim citations.
- Restricted comments are excluded from evidence entirely, even when the reviewer can see them.
- The space allowlist is an environment variable, not an admin UI.
