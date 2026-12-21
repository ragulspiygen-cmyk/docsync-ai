# Live checks

Two parts: an automatic test that runs the real backend code against your real site, and a short checklist for the parts only Jira itself can run.

⚠️ Use only the synthetic demo issue and page. The test edits that page several times and adds one Jira comment.

## Part 1: automatic test

1. Create the demo data first (prints the issue key and page ID):
   `node scripts/seed-demo.mjs` (see [docs/judge-setup.md](../../docs/judge-setup.md))
2. In your own terminal:

```powershell
$env:ATLASSIAN_SITE      = "<site>.atlassian.net"
$env:ATLASSIAN_EMAIL     = "<your Atlassian email>"
$env:ATLASSIAN_API_TOKEN = "<token>"
$env:LIVE_ISSUE          = "<issue key from the seed script>"
$env:LIVE_PAGE_ID        = "<page ID from the seed script>"
$env:LIVE_ALLOW_WRITE    = "yes"
npx vitest run tests/live
Remove-Item Env:ATLASSIAN_API_TOKEN
```

| # | Checks |
|---|---|
| 1 | Reads issue, comments and changelog; restricted comments hidden; injection comment flagged |
| 2 | Reads the Confluence page in storage format |
| 3 | Jira edit-permission check works |
| 4 | Links the page |
| 5 | Saves a draft without changing the page |
| 6 | Publishes and the read-back says VERIFIED (real Confluence keeps the markers) |
| 7 | Second update replaces the same section |
| 8 | A hand edit gives CONFLICT and is not overwritten |
| 9 | A new comment needs acknowledgement |
| 10 | The banner notice is set and cleared on the page |
| 11 | Markup in the draft is escaped on the real page |

Not covered here: storage is in memory, not Forge KVS, and the calls use your API token, not Forge's `asUser()`.

## Part 2: manual checklist (needs the app deployed and installed)

```powershell
forge deploy --non-interactive -e development
forge logs -e development --since 15m
```

- [ ] The DocSync AI panel appears on the issue and shows the linked page.
- [ ] **Analyze / Draft with Rovo** opens the agent; the draft appears in the panel by itself.
- [ ] The draft cites the implementation and QA comments, not the rejected idea or the injection comment.
- [ ] **Write draft manually** → save → **Approve & publish** shows VERIFIED with a page link.
- [ ] Moving the issue to Done shows the "update pending" banner on the Confluence page (can take up to 3 minutes; check `forge logs`).
- [ ] Clicking Approve twice quickly updates the page only once (page history).
- [ ] A user without edit permission on the issue cannot link a page.
