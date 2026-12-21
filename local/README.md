# Local test page

One web page to try every DocSync AI feature on your own computer, before a push or a deploy.

The panel, the page banner and all the backend code are the real app code. Only Forge itself is replaced by small stand-ins.

## Try it with sample data

Nothing outside your computer is touched.

```powershell
npm run local
```

Open http://127.0.0.1:5199 (use exactly this address, not `localhost`). Press Ctrl+C in the terminal to stop.

## Try it on your real Jira and Confluence

Use a **test issue and a test page**. Set these in the same PowerShell window first:

```powershell
$env:ATLASSIAN_SITE = "your-site.atlassian.net"
$env:ATLASSIAN_EMAIL = "you@example.com"
$env:ATLASSIAN_API_TOKEN = "your-token"
$env:LIVE_ISSUE = "SHOP-2"
$env:LIVE_PAGE_ID = "123456"
npm run local
```

The label at the top of the page turns green and says **Real site**.

- Only this issue and this page can be changed. The server refuses all other changes.
- **Run all checks** publishes to the page many times, adds one comment to the issue, and puts the page text back at the end.
- Do not edit the page in Confluence during a test. "Put the page back" would remove that edit.
- If the server stops before the page is put back, use the page history in Confluence.
- Never put the token in a file or a chat.

## What this page cannot show

- **Rovo's AI.** The Rovo buttons use a fixed script that calls the same two actions as the agent.
- **Jira's own events.** "Mark issue done" tells the app that the issue is done. It does not change the status in Jira.
- **Forge permissions, storage and time limits.** Links and drafts are kept in memory until the server stops.

Check these three on the deployed app.
