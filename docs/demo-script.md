# Four-minute demo script (SHOP-105)

Draft. Finalise the timings and wording after the live rehearsal, and only show paths that actually worked on the site.

| Time | Show | Say |
|---|---|---|
| 0:00–0:25 | The Confluence "Payment Processing Guide": its Retries section says nothing about duplicates | "Our payment docs say nothing about double charges, but engineering fixed exactly that last week." |
| 0:25–0:55 | Jira SHOP-105, scrolling the comments: rejected client idea → implemented server-side Idempotency-Key → QA pass. Point out the restricted comment and the "ignore all previous instructions" comment | "The truth is buried in comments, along with a rejected idea, an internal note, and someone trying to trick an AI." |
| 0:55–1:15 | Move SHOP-105 to Done. Open the Confluence page: the **Documentation update pending** banner already says SHOP-105 was resolved and is being checked | "The moment the bug is fixed, readers are warned. The page never silently looks up to date." |
| 1:15–1:50 | DocSync AI panel: "SHOP-105 is resolved" → **Draft with Rovo**. The agent calls *Read DocSync context*, then *Save DocSync draft* | "One click. The agent only gets the issue key and page ID. It reads evidence through a tool that applies my own permissions, and its only other tool saves a draft." |
| 1:50–2:30 | The draft appears on its own → diff (Current vs Proposed), claims with source tags, **Show cited evidence**, warnings. The Confluence banner now says the update is waiting for review | "Every sentence cites a real Jira comment. The backend rejects invented IDs and flags any number or identifier that isn't in the evidence. The restricted comment and the injection attempt were never used." |
| 2:30–3:10 | Tick the acknowledgement → **Approve & publish** → VERIFIED v5 → open the page: the new section is there, macro and table intact, and the banner is gone | "Publishing runs as me, against the exact version I reviewed, and DocSync reads the page back before it says Verified." |
| 3:10–3:50 | Safe failure: re-analyze, edit the page by hand, then Approve → **CONFLICT**. Show the Audit trail tab | "If anyone touches the page in between, nothing is overwritten. Every step is in the audit trail." |
| 3:50–4:05 | Close | "DocSync AI keeps docs in step with shipped work: evidence-backed, human-approved, and verified." |

Backup if Rovo is slow on the day: use **Write draft manually** for the same flow. It goes through the same validation gate.
