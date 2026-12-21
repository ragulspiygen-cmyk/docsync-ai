# DocSync AI

**Evidence-verified Jira → Confluence documentation sync.** Forge app for Atlassian Codegeist 2026.

> Detect what changed. Locate the documentation it may affect. Draft only evidence-backed edits.
> Require authorized approval. Publish with version checks. Verify what actually changed.

When a Jira work item changes how a system behaves, the Confluence page that documents it usually goes stale. DocSync AI adds a panel to the Jira issue that:

1. links the issue to the Confluence page it may affect,
2. lets the **DocSync Analyst** Rovo agent read the issue's evidence (summary, status, comments, changelog) and the current page, then decide **PROPOSE_UPDATE / NO_CHANGE / NEEDS_CONTEXT**,
3. saves the result as a **draft only**, with every claim citing real Jira source IDs,
4. shows the reviewer a before/after diff, the cited evidence and automatic warnings,
5. publishes **only after an explicit human approval**, as that user, against the exact page version that was reviewed,
6. **reads the page back** and marks the change *Verified* only if the new version and the section text match.

## What makes it safe

| Risk | Control (where in code) |
|---|---|
| AI publishes on its own | The agent has two tools: read context and save draft. Publishing exists only as a UI resolver (`src/services/publisher.ts`), and a manifest test enforces this. |
| Hallucinated facts | Every claim must cite a source ID from the backend-built catalog. Unknown IDs are rejected. Numbers, identifiers and paths missing from the cited evidence produce reviewer warnings (`src/domain/guards.ts`). |
| Prompt injection in comments | Source text is passed as data, never as instructions. Injection-like text is flagged in the UI, and the agent has no tool that could act on it anyway. |
| Restricted comments leaking into docs | Comments with role or group visibility are withheld and cannot be cited. |
| Overwriting someone's edit | Approval is bound to the page version and body hash. Any change in between gives **CONFLICT**, and nothing is written. |
| Edited or deleted evidence | Cited comments are re-hashed at publish time. An edit or deletion marks the draft **STALE**. New activity needs explicit acknowledgement. |
| Double-click and simultaneous approvals | A KVS `FAIL_IF_EXISTS` lock allows exactly one write per proposal. |
| Breaking macros or tables | Only a managed section between two invisible anchor macros is touched. Everything else stays byte-identical. AI text is XML-escaped. |
| Timeout after a write | Writes are never blindly retried. The read-back decides whether the write landed. |
| Secrets in documentation | Credential patterns block the draft. |
| Wrong page or space | Drafts must target the page linked by a human. An optional space allowlist is set with `DOCSYNC_ALLOWED_SPACE_IDS`. |
| Permission bypass | All reads and writes use `asUser()`, so Jira and Confluence enforce the user's own permissions. Linking or unlinking a page also requires Jira's *Edit work items* permission on the issue (`src/services/linking.ts`). |
| Self-approval | Optional separation of duties: with `DOCSYNC_REQUIRE_SEPARATE_APPROVER=true`, the person who created a draft cannot publish it. |

## Architecture

```mermaid
flowchart LR
  subgraph Jira
    E[Issue events<br/>updated / commented] -->|trigger: dedupe only| T(onIssueChange)
    P[DocSync AI issue panel<br/>UI Kit]
  end
  subgraph Forge app
    T --> KVS[(Forge KVS<br/>mappings · proposals · audit)]
    P -- invoke --> R(Resolvers)
    R -->|asUser GET| JiraAPI[Jira REST v3]
    R -->|asUser GET/PUT + read-back| ConfAPI[Confluence REST v2]
    R --> KVS
    A1(read-docsync-context) -->|asUser GET| JiraAPI
    A1 -->|asUser GET| ConfAPI
    A2(save-docsync-draft<br/>validation gate) --> KVS
  end
  P -- rovo.open --> AG{{Rovo agent<br/>DocSync Analyst}}
  AG -. tool .-> A1
  AG -. tool .-> A2
```

The agent never reaches the publisher. Only a human click in the panel calls `approveAndPublish`.

Proposal lifecycle:

```
IN_REVIEW ──approve──▶ PUBLISHING ──read-back ok──▶ VERIFIED
    │                      ├──read-back mismatch──▶ PUBLISHED_UNVERIFIED
    │                      └──write failed (page unchanged)──▶ IN_REVIEW (retry is safe)
    ├──page edited──▶ CONFLICT        ├──cited evidence edited/deleted──▶ STALE
    ├──reject──▶ REJECTED             └──newer draft──▶ SUPERSEDED
INFO (NO_CHANGE / NEEDS_CONTEXT) is never publishable.
```

## Project layout

```
manifest.yml                 issue panel, rovo:agent, 2 actions, trigger, scopes, multi-app compatibility
src/index.ts                 Forge function entry points
src/frontend/index.tsx       Jira issue panel (UI Kit)
src/resolvers/index.ts       panel backend: link page, evidence, manual draft, approve, reject
src/services/linking.ts      link/unlink with edit-permission check; retires drafts of an unlinked page
src/actions/rovoTools.ts     Rovo tools: readContext, saveDraft (no write path)
src/triggers/onIssueChange.ts  idempotent change detection
src/services/                jira.ts, confluence.ts, drafting.ts (validation gate), publisher.ts
src/domain/                  schemas (Zod + state machine), evidence catalog, guards, managed sections
src/storage/                 KVS adapter + repository
fixtures/SHOP-105.json       synthetic demo data (also used by tests)
scripts/seed-demo.mjs        seeds the demo issue + page on a site
tests/                       Vitest unit + integration tests (in-memory Jira/Confluence fake)
docs/                        judge setup, demo script, architecture notes, AI prompts, checkpoint
```

## Develop

```powershell
npm install
npm run typecheck      # tsc --noEmit, strict
npm test               # vitest
npm run local          # test page for every feature, see local/README.md
forge lint
forge deploy --non-interactive -e development
forge install --non-interactive --site <site>.atlassian.net --product jira -e development
forge install --non-interactive --site <site>.atlassian.net --product confluence -e development
forge logs -e development --since 15m
```

See [docs/judge-setup.md](docs/judge-setup.md) to install and try it, [docs/TECHNICAL.md](docs/TECHNICAL.md) for the full technical implementation report, and [docs/checkpoint.md](docs/checkpoint.md) for what has and has not been verified.

## Scopes

`read:jira-work` (issue, comments, changelog, events) · `read:page:confluence` · `write:page:confluence` (approved publish only, as the user) · `storage:app` (KVS). No admin scopes.

## Data handling

KVS stores page mappings, proposals (proposed text plus source IDs and hashes), detection counters (30-day TTL), event dedupe markers (7-day TTL) and a minimal audit trail of IDs, versions and outcomes, without page or comment bodies. Nothing leaves Atlassian: no external model and no egress. AI reasoning runs in Rovo under the site's Rovo entitlement. All demo data is synthetic.

## License

Proprietary. © The DocSync AI team. Platform APIs, trademarks and dependencies remain subject to their owners' terms.
