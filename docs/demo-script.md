# Four-minute demo script (SHOP-105)

Draft. Finalise the timings and wording after the live rehearsal, and only show paths that actually worked on the site.

| Time | Show | Say |
|---|---|---|
| 0:00–0:25 | The Confluence "Payment Processing Guide": its Retries section says nothing about duplicates | "Our payment docs say nothing about double charges, but engineering fixed exactly that last week." |
| 0:25–0:55 | Jira SHOP-105, scrolling the comments: rejected client idea → implemented server-side Idempotency-Key → QA pass. Point out the restricted comment and the "ignore all previous instructions" comment | "The truth is buried in comments, along with a rejected idea, an internal note, and someone trying to trick an AI." |
| 0:55–1:45 | DocSync AI panel: page linked → **Analyze with Rovo**. The agent calls *Read DocSync context*, then *Save DocSync draft* | "The agent only gets the issue key and page ID. It reads evidence through a tool that applies my own permissions, and its only other tool saves a draft." |
| 1:45–2:30 | Refresh → diff (Current vs Proposed), claims with source tags, **Show cited evidence**, warnings | "Every sentence cites a real Jira comment. The backend rejects invented IDs and flags any number or identifier that isn't in the evidence. The restricted comment and the injection attempt were never used." |
| 2:30–3:10 | Tick the acknowledgement → **Approve & publish** → VERIFIED v5 → open the page and show the new section, with macro and table intact | "Publishing runs as me, against the exact version I reviewed, and DocSync reads the page back before it says Verified." |
| 3:10–3:50 | Safe failure: re-analyze, edit the page by hand, then Approve → **CONFLICT**. Show the Audit trail tab | "If anyone touches the page in between, nothing is overwritten. Every step is in the audit trail." |
| 3:50–4:05 | Close | "DocSync AI keeps docs in step with shipped work: evidence-backed, human-approved, and verified." |

Backup if Rovo is slow on the day: use **Write draft manually** for the same flow. It goes through the same validation gate.
