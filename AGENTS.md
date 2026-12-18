# Notes for coding agents working on DocSync AI

DocSync AI is a TypeScript Forge app (Jira issue panel in UI Kit, a Rovo agent with two actions, a Jira trigger). Read `README.md` for the design and `docs/checkpoint.md` for what is and is not verified.

## Rules that protect the product's safety claims

- The Rovo agent must never get a tool that writes to Confluence. Publishing lives only in `src/services/publisher.ts` and is reachable only from the `approveAndPublish` UI resolver. `tests/unit/manifest.test.ts` enforces this.
- Product calls from resolvers and actions use `asUser()` (`src/services/forgeHttp.ts`). Do not switch them to `asApp()`.
- Never retry a Confluence write. Reads may retry (`withReadRetry`); the read-back decides whether a write landed.
- Only the managed section between DocSync anchors may change (`src/domain/managedSection.ts`).
- Proposal status changes must follow `TRANSITIONS` in `src/domain/schemas.ts`.

## UI Kit

Use only components from `@forge/react` (no HTML elements, no other React component libraries). The table component is `DynamicTable`.

## Workflow

```powershell
npm run check                                  # tsc, vitest, forge lint
forge deploy --non-interactive -e development
forge logs -e development --since 15m
```

Add a test for every behaviour change. Never put API tokens in code, docs or chat; `scripts/seed-demo.mjs` reads them from environment variables.
