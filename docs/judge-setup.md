# DocSync AI: install and try it (about 10 minutes)

## Prerequisites

- An Atlassian Cloud site with **Jira** and **Confluence**. A free [Forge demo site](https://developer.atlassian.com/platform/forge/provision-a-demo-development-site/) works and includes Rovo.
- **Rovo** enabled on the site, for the AI path. Without Rovo, the manual-draft path still demonstrates review, publish and verification.
- Site admin rights, to install the app.
- Node.js 22.23.4+ or 24.22.1+ and the Forge CLI (`npm i -g @forge/cli`), only if you deploy it yourself.

## Option A: install from the distribution link

1. Open the installation link from the Devpost submission and pick your site.
2. Install into **Jira** first. Jira is the required app.
3. Then install into **Confluence** on the same site. This grants page read/write. Without it, the panel shows "install DocSync AI in Confluence".

## Option B: deploy from source

```powershell
git clone <repo> ; cd docsync-ai ; npm install
forge register            # registers your own copy of the app
forge deploy --non-interactive -e development
forge install --non-interactive --site <site>.atlassian.net --product jira -e development
forge install --non-interactive --site <site>.atlassian.net --product confluence -e development
```

## Seed the synthetic SHOP-105 demo

Run this in **your own terminal**. The token is read from environment variables only and never written to disk.

```powershell
$env:ATLASSIAN_SITE      = "<site>.atlassian.net"
$env:ATLASSIAN_EMAIL     = "<your Atlassian email>"
$env:ATLASSIAN_API_TOKEN = "<token from https://id.atlassian.com/manage/api-tokens>"
node scripts/seed-demo.mjs
Remove-Item Env:ATLASSIAN_API_TOKEN
```

The script creates a Jira project `SHOP` if it is missing, an issue with seven synthetic comments (a rejected idea, the accepted fix, QA confirmation, an unrelated remark, a restricted comment and a prompt-injection attempt), moves the issue to Done, and creates a "Payment Processing Guide" page with a macro and a table. It prints the issue URL, page URL, page ID and space ID.

## Walk through

1. Open the seeded Jira issue and scroll to the **DocSync AI** panel.
2. Paste the page URL and click **Link page**. The panel shows the page title and version.
3. Click **Analyze with Rovo**. The DocSync Analyst agent opens with a prompt containing only the issue key and page ID. It calls *Read DocSync context*, reasons over the evidence, and calls *Save DocSync draft*. Expect it to cite the implementation and QA comments, ignore the rejected client-side idea and the unrelated comment, and leave out the restricted comment.
   - No Rovo? Click **Write draft manually**. The draft goes through the same validation gate.
4. Click **Refresh** in the panel. Review the **Current / Proposed** diff, the cited claims (**Show cited evidence**) and the warnings.
5. Tick the acknowledgement and click **Approve & publish**. Expect **VERIFIED**, a new page version, and a link to the page. On the page, only a new "Duplicate request handling" section is added. The macro and table are untouched.
6. **Safe-failure demo:** analyze again, then edit the Confluence page by hand before approving. Approving now returns **CONFLICT**, and your manual edit is preserved.
7. The **Audit trail** tab lists every step with versions.

## Optional: restrict which spaces can be edited

```powershell
forge variables set -e development DOCSYNC_ALLOWED_SPACE_IDS <spaceId>[,<spaceId>]
forge deploy --non-interactive -e development
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Confluence rejected the request as unauthenticated" | Install the app into Confluence on the same site (step 3 of option A). |
| Analyze with Rovo is missing | Rovo is not enabled on the site. Use the manual draft path. |
| Agent says "No Confluence page is linked" | Link the page in the panel first. The agent only drafts for the linked page. |
| "Space not allowed" | The page's space is not in `DOCSYNC_ALLOWED_SPACE_IDS`. |
| Panel errors | `forge logs -e development --since 15m` |
