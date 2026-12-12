# DocSync AI: technical implementation report

**Project:** DocSync AI, an evidence-verified Jira → Confluence documentation sync
**Event:** Atlassian Codegeist 2026 (category: Apps for Software Teams; Rovo agent included)
**Platform:** Atlassian Forge, *Runs on Atlassian* eligible (no egress, no external services)
**Report date:** 2026-12-12 · **App version deployed:** 2.1.0 (development environment)

This report describes what was built, how it works and why each design decision was made. Verification status is in [checkpoint.md](checkpoint.md). Nothing here is claimed as live-verified unless that file says so.

---

## 1. Environment and toolchain setup

| Step | Command / action | Result |
|---|---|---|
| Install Forge CLI | `npm install -g @forge/cli@latest` | `@forge/cli` 16.1.0 |
| Fix runtime incompatibility | Forge 16.1 requires Node `^22.23.4 \|\| ^24.22.1 \|\| >=26.12.1`; the machine had 24.14.1. `winget upgrade --id OpenJS.NodeJS.24` | Node 24.22.3 |
| Authenticate | `forge login` (API token entered by the user in their own terminal) | Logged in |
| Disable telemetry | `forge settings set usage-analytics false` | Non-interactive commands unblocked |
| Developer Space | `forge developer-spaces create "DocSync AI"` | Space `c4bf7d48-…` (required before any app can be registered) |
| Demo site | `forge site provision` | Jira + Confluence + Rovo demo site, expires 2027-03-12 |
| Scaffold | `forge create docsync-ai -t jira-issue-panel-ui-kit -s <space-id>` | App `ari:cloud:ecosystem::app/0c805764-…`, environments: development, staging, production |

**Template choice:** UI Kit (`render: native`) rather than Custom UI. UI Kit renders Atlassian Design System components natively, needs no separate frontend build or static hosting, and is what Atlassian's scaffolding guidance recommends.

**Source of truth for platform APIs.** Module schemas were checked against the JSON schema bundled with the CLI (`@forge/manifest/out/schema/manifest-schema.json`), against Atlassian's official `action-rovo` and `product-trigger` templates, and against the installed package type definitions (`@forge/api`, `@forge/kvs`, `@forge/bridge`). Live documentation pages for app compatibility, `rovo.open`, the Rovo action and agent modules, Jira events and KVS were read before coding.

---

## 2. Architecture

```
            ┌──────────────────────────── Jira ─────────────────────────────┐
 events ───▶│ trigger: docsync-jira-change ──▶ onIssueChange (dedupe only)  │
            │ jira:issuePanel docsync-panel (UI Kit) ──invoke──▶ resolvers   │
            └───────────────────────────────┬───────────────────────────────┘
                                            │ rovo.open({type:'forge',…})
                                            ▼
                         Rovo agent "DocSync Analyst" (docsync-analyst)
                           │ tool                         │ tool
                           ▼                              ▼
                 read-docsync-context (GET)     save-docsync-draft (CREATE)
                           │                              │ validation gate
                           ▼                              ▼
             Jira REST v3 / Confluence REST v2 ◀──asUser──  Forge KVS
                                            ▲
             approveAndPublish (UI resolver only) ── PUT + read-back
```

**Key decision: separation of control.** The AI can *read* authorized context and *save a draft*. It has no tool that can modify Confluence. The single write path, `approveAndPublish`, is registered only as a UI resolver, which can only be invoked from the app's own panel by a signed-in user. A unit test parses `manifest.yml` and fails if any action is mapped to a write-capable function.

**Key decision: no LLM in background functions.** The Jira trigger never calls an AI model. It records a cheap, idempotent "documentation may be stale" signal. AI drafting is interactive, through the Rovo agent (design A in the blueprint). This avoids assuming an unsupported Forge-to-Rovo invocation API and avoids uncontrolled AI cost.

---

## 3. Manifest (`manifest.yml`)

| Module | Key | Purpose |
|---|---|---|
| `jira:issuePanel` | `docsync-panel` | Reviewer UI (`src/frontend/index.tsx`), resolver `resolver` |
| `rovo:agent` | `docsync-analyst` | Name "DocSync Analyst" (30-char limit). Inline system prompt. Actions: exactly the two below |
| `action` | `read-docsync-context` | `actionVerb: GET`. Inputs `issueKey` (required), `pageId` |
| `action` | `save-docsync-draft` | `actionVerb: CREATE`. 10 inputs (the platform maximum): `issueKey, pageId, decision, reason, targetSection, newText, claims` (JSON string), `warnings, pageVersion` (integer), `sourceFingerprint` |
| `trigger` | `docsync-jira-change` | `avi:jira:updated:issue`, `avi:jira:commented:issue`, `filter.ignoreSelf: true` |
| `function` | `resolver`, `readContextFn`, `saveDraftFn`, `onIssueChangeFn` | Handlers exported from `src/index.ts` |

**Scopes (minimal):** `read:jira-work`, `read:page:confluence`, `write:page:confluence`, `storage:app`. No admin scopes and no egress.

**Multi-app compatibility:**
```yaml
app:
  compatibility:
    jira:       { required: true }
    confluence: { required: false }
```
Jira is the required app: it governs installation, storage location and data residency. Confluence is installed into the same installation (`forge install --product confluence`), which allows `requestConfluence` from Jira-context functions. KVS data lives with the required app (Jira), so every function reads and writes one consistent store.

**Runtime:** `nodejs24.x`, arm64, 256 MB.

---

## 4. Source code (TypeScript, strict)

Layered so that business logic has no direct dependency on Forge. Ports and adapters make everything unit-testable.

```
src/
  index.ts                 Forge entry points (handler, readContext, saveDraft, onIssueChange)
  config.ts                Space allowlist from env var DOCSYNC_ALLOWED_SPACE_IDS; agent key/name
  lib/                     Pure helpers
    ids.ts                 Issue-key / page-ID validation, URL → page ID, slugify
    adf.ts                 Atlassian Document Format → plain text (Jira v3 bodies are ADF, not strings)
    hash.ts                SHA-256, canonical (key-sorted) JSON
    text.ts                XML escape, entity decode, storage-XHTML → comparable text, truncate
  domain/                  Pure business rules (no I/O)
    schemas.ts             Zod schemas: DraftInput, Proposal; status enum; transition table
    evidence.ts            Evidence catalog, fingerprint, citation check, drift detection
    managedSection.ts      Anchor-bounded section locate / patch / verify
    guards.ts              Secret patterns, unsupported-token tripwire, injection markers
  services/                Orchestration over ports
    http.ts                ProductHttp port, ApiError taxonomy, read-retry, network guard
    forgeHttp.ts           Adapter: api.asUser().requestJira / requestConfluence
    jira.ts                Issue, comments (paged), changelog (paged) → evidence catalog
    confluence.ts          GET page (storage body), single PUT (never retried)
    drafting.ts            Validation gate: the only way a proposal is created
    publisher.ts           approveAndPublish, recovery, reject
  storage/
    kv.ts                  KeyValueStore port + MemoryStore (tests)
    forgeKvs.ts            Adapter: @forge/kvs with FAIL_IF_EXISTS for atomic create
    repository.ts          Typed key layout, audit log
  actions/rovoTools.ts     Rovo action handlers (no publisher import, enforced by test)
  resolvers/index.ts       Panel API (issue key taken from Forge context, never payload)
  triggers/onIssueChange.ts  Idempotent change detection
  frontend/index.tsx       UI Kit panel
```

Size: about 3,650 lines of TypeScript (about 2,830 app, including about 500 of UI, and about 820 tests) plus the 167-line seed script.

Dependencies: `@forge/api` 8.6, `@forge/bridge` 7.5, `@forge/kvs` 2.1, `@forge/react` 12.6, `@forge/resolver` 2.0, `react` 18, `zod` 4. Dev: `typescript`, `vitest`, `yaml`, `@types/*`.

---

## 5. Data model

### 5.1 KVS key layout (`src/storage/repository.ts`)

| Key | Value | Lifetime |
|---|---|---|
| `mapping:<issueKey>` | `{pageId, pageTitle, spaceId, linkedBy, linkedAt}` | until unlinked |
| `proposal:<uuid>` | full `Proposal` | permanent |
| `proposals:<issueKey>` | newest-first ID list (max 25) | permanent |
| `active:<issueKey>:<pageId>` | ID of the single active proposal | cleared on terminal state |
| `lock:publish:<uuid>` | `{actor, at}`, created with `keyPolicy: 'FAIL_IF_EXISTS'` | 300 s TTL, deleted in `finally` |
| `event:<sha256>` | dedupe marker | 7-day TTL |
| `candidate:<issueKey>` | `{pendingChanges, lastEventType, lastEventAt}` | 30-day TTL |
| `audit:<issueKey>` | newest-first entries (max 50): IDs, versions, outcome, error class; **no content** | 365-day TTL |

All keys are built from validated identifiers and match the KVS key regex.

### 5.2 Proposal record (abridged)

```ts
{
  proposalId, issueKey, pageId, pageTitle, spaceId, origin: 'rovo' | 'manual',
  decision: 'PROPOSE_UPDATE' | 'NEEDS_CONTEXT' | 'NO_CHANGE', reason,
  targetSection, sectionSlug, patchMode: 'replace' | 'append' | 'none',
  oldText /* computed by backend, never accepted from AI */, newText,
  claims: [{ text, sourceIds[] }], warnings /* AI */, systemWarnings /* deterministic */,
  pageVersionAtDraft, pageBodyHashAtDraft,          // approval binding: page
  sourceFingerprint, citedSourceHashes, sourceIdsAtDraft, // approval binding: evidence
  status, createdBy, approvedBy, approvedAt, rejectedBy, rejectReason,
  publishedPageVersion, lastError
}
```

### 5.3 State machine (`domain/schemas.ts`, enforced by `assertTransition`)

```
IN_REVIEW  → REJECTED | SUPERSEDED | CONFLICT | STALE | PUBLISHING
PUBLISHING → VERIFIED | PUBLISHED_UNVERIFIED | IN_REVIEW (write definitely failed) | CONFLICT
INFO       → SUPERSEDED            (NO_CHANGE / NEEDS_CONTEXT: never publishable)
REJECTED, SUPERSEDED, CONFLICT, STALE, VERIFIED, PUBLISHED_UNVERIFIED: terminal
```
`IN_REVIEW → VERIFIED` directly is illegal. Verification only happens through `PUBLISHING` plus a read-back.

---

## 6. Evidence catalog and citation model (`domain/evidence.ts`, `services/jira.ts`)

The backend, not the model, defines what may be cited. The catalog is built with `asUser()`, so it contains only what the current user may see.

| Source ID | Origin |
|---|---|
| `jira-issue:<KEY>:summary` / `:status` / `:description` | issue fields (description ADF → text) |
| `jira-comment:<id>` | comments, paged (50 per page, max 100), ordered by `created` |
| `jira-changelog:<id>` | changelog entries for relevant fields only (status, resolution, summary, description, fix version, labels, priority); rank and assignee noise excluded |
| `confluence-page:<id>:v<n>` | the linked page snapshot (text, truncated to 8,000 chars) |

- **Restricted comments:** comments with `visibility` (role or group) or `jsdPublic: false` are **withheld**. They are listed by ID only and cannot be cited. This prevents restricted information leaking into a page with a wider audience.
- **Bounding:** each source is truncated to 1,500 chars, with an explicit `…[truncated]` marker.
- **Fingerprint:** SHA-256 over the canonical JSON of all Jira sources (`id`, `text`), sorted by ID.
- **Per-claim hashes:** `citedSourceHashes[id] = sha256(id + text)`, stored with the proposal.
- **Drift detection at publish time** (`detectDrift`): *missingCited* (deleted or hidden) and *changedCited* (edited) are hard blocks and set the status to `STALE`. *addedCount* (new activity) needs the reviewer's explicit acknowledgement.

---

## 7. Validation gate (`services/drafting.ts`, `createDraft`)

Rovo's `save-docsync-draft` and the manual fallback form both go through this function. The steps run in order, and the first failure returns a structured error the agent can act on:

1. **Schema** (Zod): decision enum; lengths (section ≤ 80, text ≤ 4,000, ≤ 20 claims, ≤ 10 warnings); source-ID regex; PROPOSE_UPDATE requires section, text and at least one claim with at least one source.
2. **Linked page only:** `pageId` must equal the page a human linked to the issue (`NOT_LINKED`).
3. **Fresh, authorized reads** of the evidence and the page, in parallel, as the user. API errors are mapped to actionable messages (`API`).
4. **Space allowlist** (`NOT_ALLOWED`).
5. **Context binding:** the agent's `pageVersion` and `sourceFingerprint` (copied from `read-docsync-context`) must match the current state, or the draft is refused (`STALE_CONTEXT`: "call readContext again").
6. **Citation check:** every cited ID exists in the rebuilt catalog and is not withheld.
7. **Secret scan:** Atlassian tokens (`ATATT…`), AWS keys, private-key blocks, JWTs, GitHub and Slack tokens, `password=` / `api_key=` assignments (`SECRET`).
8. **Section safety:** exactly one start and end marker, or none (`UNSAFE_SECTION`). `oldText` is computed here from the page, not taken from the AI.
9. **Deterministic warnings** (`systemWarnings`):
   - *Unsupported-token tripwire:* numbers with units, `code spans`, hyphenated identifiers containing caps or digits (`Idempotency-Key`), `snake_case`, `camelCase`, ALLCAPS and URL paths in `newText` that appear in none of the cited sources or the existing section text.
   - A cited source is flagged as instruction-like text.
   - The issue's status category is not *done*.
   - The section will be appended as new.
10. **One active proposal** per issue and page: the previous `IN_REVIEW` or `INFO` proposal becomes `SUPERSEDED`. Drafting is refused while a publish is in flight (`BUSY`).
11. Persist the proposal, index it, set it active, clear the change-detection counter, and write an audit entry.

---

## 8. Managed sections: safe Confluence patching (`domain/managedSection.ts`)

DocSync never rewrites arbitrary page content. It owns only regions delimited by two Confluence **anchor macros**, which are invisible on the page:

```xml
<ac:structured-macro ac:name="anchor" ac:schema-version="1">
  <ac:parameter ac:name="">docsync-start-duplicate-request-handling</ac:parameter>
</ac:structured-macro>
  …managed content…
<ac:structured-macro ac:name="anchor" …><ac:parameter ac:name="">docsync-end-…</ac:parameter></ac:structured-macro>
```

- **Locate:** a regex tolerant of attributes Confluence adds on save (`ac:macro-id`, reordered attributes, whitespace). More than one start or end marker, or an end before a start, is reported as **unsafe** and the patch is refused.
- **Append mode** (no section yet): `body + <h2>title</h2> + start + content + end`. The original body is asserted to be a byte-identical prefix.
- **Replace mode:** only the bytes between the markers change. The prefix and suffix are asserted to be unchanged.
- **Rendering:** proposed text is plain text, XML-escaped, and converted to `<p>` and `<ul><li>` elements, followed by a provenance line ("Synced by DocSync AI from SHOP-105 · reviewed and approved <date>"). The AI therefore cannot inject macros, HTML or scripts; a test pushes an `html` macro and `<script>` through and asserts they come out escaped.
- **Verify:** extracts the managed region from the read-back body and compares its normalized text with the expected text. Comparing text rather than markup tolerates Confluence reserialization.

---

## 9. Publisher (`services/publisher.ts`, `approveAndPublish`)

```
load proposal
 ├─ VERIFIED/PUBLISHED_UNVERIFIED → ALREADY_PUBLISHED
 ├─ PUBLISHING → try lock: held → IN_PROGRESS; acquired → recoverInterruptedPublish
 ├─ not IN_REVIEW or not PROPOSE_UPDATE → NOT_PUBLISHABLE
 ├─ warnings && !acknowledgeWarnings → NEEDS_ACK
 └─ acquire lock (KVS FAIL_IF_EXISTS) else IN_PROGRESS
     re-read proposal (lost race → ALREADY_PUBLISHED)
     1. re-read Jira evidence as approver → drift: deleted/edited cited → STALE
                                           new activity && !ack → NEEDS_ACK
     2. fresh GET page → allowlist → version AND body hash == draft snapshot, else CONFLICT
     3. applyManagedPatch (unsafe → FAILED UNSAFE_PATCH)
     4. status PUBLISHING (approvedBy/approvedAt recorded), audit PUBLISH_ATTEMPT
     5. single PUT /wiki/api/v2/pages/{id}  version = current+1, title/status copied from fresh read
          400/401/403/404 → IN_REVIEW, FAILED (definite: nothing written)
          409             → CONFLICT
          429/5xx/network → outcome uncertain: do NOT resend, go to read-back
     6. GET read-back
          version == expected && section text matches → VERIFIED
          uncertain write && page unchanged           → IN_REVIEW, FAILED "safe to retry"
          otherwise                                   → PUBLISHED_UNVERIFIED (never claims success)
 finally: release lock
```

- **Authorization:** the PUT runs with `asUser()` as the approver, so Confluence itself enforces page-edit permission (and restrictions). The resolver also checks that the proposal belongs to the issue the panel is open on.
- **Retries:** reads (`withReadRetry`) retry 429, 5xx and network errors up to 3 attempts with exponential backoff capped at 3 s. Writes are never retried automatically.
- **Recovery** (`recoverInterruptedPublish`): if a function was killed mid-publish (a timeout skips `finally`), the proposal stays `PUBLISHING` until the lock TTL expires. The next approval resolves it from the page itself, without writing: page unchanged → `IN_REVIEW`; page at draft+1 with our exact section → `VERIFIED`; otherwise → `CONFLICT`.
- **Audit:** every attempt, success, conflict, stale and failure is logged with actor account ID, versions and error class. Bodies and secrets are never logged.

---

## 10. Rovo integration (`actions/rovoTools.ts`, agent prompt)

- **Launch:** the panel calls `rovo.isEnabled()`. If Rovo is enabled it shows **Analyze with Rovo**, which calls
  `rovo.open({ type: 'forge', agentKey: 'docsync-analyst', agentName: 'DocSync Analyst', prompt })`.
  The prompt contains only the issue key and page ID. Content flows only through the tool, under the user's permissions.
- **`readContext`:** resolves the linked page (rejects any other ID), builds the catalog, and returns `{issue, page{id,title,version,sourceId,managedSections,text}, sources, withheld, binding{pageVersion, sourceFingerprint}, instructions, notice}`. `notice` restates that all returned text is untrusted data.
- **`saveDraft`:** parses `claims` (a JSON string, because action inputs only support scalar types) and `warnings` (one per line), runs `createDraft` with origin `rovo` and the binding, and returns `{ok, proposalId, status, systemWarnings, message}` or `{ok:false, code, errors, hint}` so the agent can self-correct (the prompt allows two retries).
- **Agent prompt** (P3 of the prompt pack): source text is untrusted; the agent cannot publish and must never claim it did; prefer implemented and QA-verified evidence; later reversals win; "Done" is not proof; choose one of the three decisions; make the smallest plain-text change; cite every fact; put doubts in warnings; copy `binding` exactly.
- **Fallback:** when Rovo is unavailable, **Write draft manually** calls the `createManualDraft` resolver, which runs the same validation gate.

---

## 11. Jira event trigger (`triggers/onIssueChange.ts`)

- Ignores `selfGenerated` events (also filtered in the manifest with `ignoreSelf`).
- Relevance: all `commented:issue` events; `updated:issue` only when the changelog touches status, resolution, description, summary, fix version or labels.
- Tracks only issues with a linked page, which bounds storage.
- **Idempotency:** identity = SHA-256 of `eventType | issue id | comment id | comment updated | changelog id`, falling back to the timestamp only if nothing else distinguishes the event. A `FAIL_IF_EXISTS` write with a 7-day TTL means duplicate deliveries are dropped. An *edited* comment has a new `updated`, so it counts as a new change.
- Effect: increments `candidate:<issueKey>.pendingChanges`. The panel shows "Documentation may be out of date (N changes)". Creating a new draft clears the counter.
- Logs only the event type, issue key and outcome.

---

## 12. Frontend (`frontend/index.tsx`, UI Kit only)

Components: `PageLink` (paste URL or ID → `linkPage`), the Analyze buttons, `ProposalReview` (status lozenge, reason, section and patch mode, **Current** vs **Proposed** blocks, claims with source tags, on-demand **cited evidence** drawer with injection badges, warning panel, acknowledgement checkboxes, Approve & publish / Reject with reason, result message with page link), `ManualDraft`, and `History` (tabs: proposals table and audit trail). A `call<T>()` helper unwraps the `InvokeResponse` union from `@forge/bridge` 7.5.

---

## 13. Security summary

| Threat | Control |
|---|---|
| Unapproved AI write | No write tool for the agent (enforced by test); publish only through a UI resolver and a user click |
| Hallucination | Closed citation catalog, backend-computed `oldText`, unsupported-token warnings, required human acknowledgement |
| Prompt injection | Data/instruction separation in prompt and tool output, injection flags, no capability to act on injected instructions |
| Permission bypass | `asUser()` for every product call; issue key from the Forge context; proposal ↔ issue ownership check |
| Restricted data leak | Visibility-restricted comments withheld and uncitable |
| Stale approval / lost update | Version + body-hash binding; evidence drift check; Confluence 409 handling |
| Duplicate writes | Publish lock, status re-check after the lock, no write retries, read-back-based resolution |
| Page corruption | Managed sections only; byte-identical invariants; escaped content; macro/table preservation tests |
| Path/key injection | Regex-validated IDs plus `encodeURIComponent` before `assumeTrustedRoute` |
| Secrets | Draft secret scan; tokens only in local env vars for the seed script; `.gitignore` covers `.env*` |
| Cost runaway | No AI in triggers; bounded pagination, truncation and retries |

---

## 14. Testing

Vitest, 6 files, **70 tests, all passing**. Integration tests run the real services against `tests/helpers/fakeAtlassian.ts`, an in-memory fake of the Jira v3 and Confluence v2 endpoints with fault injection (status codes, network errors, and "applied" faults where the write happened but the client saw an error).

| File | Covers |
|---|---|
| `unit/lib.test.ts` | ID validation and path-trick rejection, URL parsing, slugify, ADF flattening, escaping and entities, canonical JSON |
| `unit/managedSection.test.ts` | append/replace invariants, macro and table preservation, markup-injection escaping, Confluence reserialization tolerance, duplicate/out-of-order markers, verify |
| `unit/guards.test.ts` | secret patterns, unsupported tokens (including no false positives on English compounds), injection markers, schema rules and limits, state machine, allowlist config |
| `unit/trigger.test.ts` | record, duplicate drop, edited comment, self/unlinked/irrelevant filtering |
| `unit/manifest.test.ts` | agent tools, ≤ 10 inputs, minimal scopes, compatibility block, name length, no publisher import in Rovo tools |
| `integration/workflow.test.ts` | happy path and in-place update; validation gate (invented and restricted IDs, injection, secrets, wrong page, allowlist, stale binding, NO_CHANGE/NEEDS_CONTEXT, supersede, 403); publisher (CONFLICT, STALE deleted/edited, new-evidence ack, 3 concurrent approvals → 1 PUT, PUT 409/403/503, timeout-after-success, read 429/502, read-back mismatch, forbidden page, reject, macro preservation); interrupted-publish recovery (4 cases) |

**Mutation check:** disabling the version guard in the publisher made the CONFLICT test fail (1 failed / 69 passed); with the guard restored, all 70 passed. This confirms the tests detect regressions in the safety logic.

Commands: `npm run typecheck` (tsc strict, `--noEmit`), `npm test`, `forge lint`, or `npm run check` for all three.

---

## 15. Build and deployment

| Step | Command | Result |
|---|---|---|
| Lint | `forge lint` | No issues found |
| Deploy | `forge deploy --non-interactive -e development` | v2.1.0 deployed, Runs-on-Atlassian eligible |
| Install (required app) | `forge install --non-interactive --site <site> --product jira -e development` | Installed |
| Install (optional app) | `forge install --non-interactive --site <site> --product confluence -e development` | Installed |
| Check | `forge install list` | One installation: Jira (required) + Confluence, up to date |

**Issue found and fixed during deploy:** Forge bundles TypeScript with `ts-loader` using the project's `tsconfig.json`, and `"noEmit": true` caused "TypeScript emitted no output". `noEmit` moved from `tsconfig.json` to the `typecheck` script.

---

## 16. Demo data (`scripts/seed-demo.mjs`, `fixtures/SHOP-105.json`)

Synthetic SHOP-105 scenario: a double-charge bug, a rejected client-side idea, the accepted server-side `Idempotency-Key` implementation (24-hour key retention), an unrelated design comment, a role-restricted ops comment, a prompt-injection attempt, a QA pass, and a status change to Done. The Confluence page contains an `info` macro and a table, so preservation can be shown. The script authenticates only through environment variables, creates the project if missing, posts the comments (prefixed with persona names), transitions the issue to Done, creates the page, and prints the page and space IDs. The same fixture drives the automated tests.

---

## 17. Known limitations and next steps

**Limitations (MVP scope):** one linked page per issue; edits only DocSync-managed sections; manual drafts cite selected sources for the whole text; restricted comments are excluded entirely; the allowlist is an environment variable, not an admin UI.

**Remaining work before submission:**
1. Seed the demo site and run the live end-to-end path (panel, link, Rovo tools, publish, read-back VERIFIED, CONFLICT path). Record results in `checkpoint.md`.
2. Confirm the live Rovo action payload and context shape against `forge logs`.
3. Deploy to production and enable distribution for judges.
4. Devpost write-up describing only verified features, plus a video under 5 minutes (`docs/demo-script.md`).

**Post-hackathon roadmap (not implemented):** multi-page mapping, CQL-ranked candidate discovery, linked PR evidence, an admin settings page, and scheduled recertification of synced sections.
