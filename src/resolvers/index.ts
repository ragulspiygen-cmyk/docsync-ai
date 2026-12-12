/**
 * Backend resolvers for the Jira issue panel. These run only when invoked from
 * the app's own UI via @forge/bridge invoke(), with the signed-in user's context.
 *
 * The issue key always comes from the Forge-provided extension context, never
 * from the payload, so a UI call cannot act on a different issue.
 */
import Resolver from '@forge/resolver';
import { randomUUID } from 'node:crypto';
import { AGENT_KEY, AGENT_NAME, isSpaceAllowed, loadConfig } from '../config';
import { parsePageRef } from '../lib/ids';
import { forgeStore } from '../storage/forgeKvs';
import { Repository } from '../storage/repository';
import { getPage } from '../services/confluence';
import { createDraft, loadContext } from '../services/drafting';
import { userHttp } from '../services/forgeHttp';
import { ApiError, describeApiError } from '../services/http';
import { getIssueSummary } from '../services/jira';
import { approveAndPublish, rejectProposal } from '../services/publisher';

interface ResolverContext {
  accountId?: string;
  extension?: { issue?: { key?: string; id?: string } };
}

const resolver = new Resolver();

function issueKeyFrom(context: ResolverContext): string {
  const key = context.extension?.issue?.key;
  if (!key) throw new Error('DocSync AI must be opened from a Jira issue.');
  return key;
}

function actorFrom(context: ResolverContext): string {
  if (!context.accountId) throw new Error('No signed-in user.');
  return context.accountId;
}

function repo() {
  return new Repository(forgeStore);
}

/** Converts known API errors into a UI-friendly result instead of a crash. */
async function guarded<T>(fn: () => Promise<T>): Promise<T | { ok: false; error: string; code?: string }> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError) return { ok: false, error: describeApiError(err), code: err.code };
    console.error('[docsync] resolver error', (err as Error).message);
    return { ok: false, error: (err as Error).message || 'Unexpected error' };
  }
}

resolver.define('getPanelState', async ({ context }) =>
  guarded(async () => {
    const ctx = context as ResolverContext;
    const issueKey = issueKeyFrom(ctx);
    const r = repo();
    const config = loadConfig();
    const http = userHttp();
    const [issue, mapping, proposals, candidate, audit] = await Promise.all([
      getIssueSummary(http, issueKey),
      r.getMapping(issueKey),
      r.listProposals(issueKey),
      r.getCandidate(issueKey),
      r.listAudit(issueKey),
    ]);

    let page: { id: string; title: string; version: number; spaceId: string; webUrl: string | null; allowed: boolean } | null = null;
    let pageError: string | null = null;
    if (mapping) {
      try {
        const p = await getPage(http, mapping.pageId);
        page = { id: p.id, title: p.title, version: p.version, spaceId: p.spaceId, webUrl: p.webUrl, allowed: isSpaceAllowed(config, p.spaceId) };
      } catch (err) {
        pageError = err instanceof ApiError ? describeApiError(err) : 'Could not read the linked page.';
      }
    }

    return {
      ok: true,
      issue,
      mapping: mapping ?? null,
      page,
      pageError,
      proposals: proposals.slice(0, 10),
      candidate: candidate ?? null,
      audit: audit.slice(0, 20),
      agent: { key: AGENT_KEY, name: AGENT_NAME },
      allowlistConfigured: config.allowedSpaceIds !== null,
    };
  }),
);

resolver.define('linkPage', async ({ payload, context }) =>
  guarded(async () => {
    const ctx = context as ResolverContext;
    const issueKey = issueKeyFrom(ctx);
    const actor = actorFrom(ctx);
    const pageId = parsePageRef(String((payload as { pageRef?: unknown }).pageRef ?? ''));
    if (!pageId) return { ok: false, error: 'Enter a numeric Confluence page ID or paste the page URL.' };
    // Read as the user: proves the page exists and that this user can see it (FR-02).
    const page = await getPage(userHttp(), pageId);
    const config = loadConfig();
    if (!isSpaceAllowed(config, page.spaceId)) {
      return { ok: false, error: `That page is in space ${page.spaceId}, which is not in the DocSync AI allowlist.` };
    }
    const r = repo();
    await r.saveMapping({ issueKey, pageId: page.id, pageTitle: page.title, spaceId: page.spaceId, linkedBy: actor, linkedAt: new Date().toISOString() });
    await r.appendAudit({ at: new Date().toISOString(), action: 'PAGE_LINKED', actor, issueKey, pageId: page.id, fromVersion: page.version, outcome: 'linked' });
    return { ok: true, page: { id: page.id, title: page.title, version: page.version } };
  }),
);

resolver.define('unlinkPage', async ({ context }) =>
  guarded(async () => {
    const ctx = context as ResolverContext;
    const issueKey = issueKeyFrom(ctx);
    const r = repo();
    const mapping = await r.getMapping(issueKey);
    await r.deleteMapping(issueKey);
    await r.appendAudit({ at: new Date().toISOString(), action: 'PAGE_UNLINKED', actor: actorFrom(ctx), issueKey, pageId: mapping?.pageId, outcome: 'unlinked' });
    return { ok: true };
  }),
);

/** Evidence for the manual-draft form and the evidence drawer. */
resolver.define('getEvidence', async ({ context }) =>
  guarded(async () => {
    const issueKey = issueKeyFrom(context as ResolverContext);
    const mapping = await repo().getMapping(issueKey);
    if (!mapping) return { ok: false, error: 'Link a Confluence page first.' };
    const { citable, page } = await loadContext(userHttp(), issueKey, mapping.pageId);
    return {
      ok: true,
      pageVersion: page.version,
      sources: citable.sources.map((s) => ({ id: s.id, kind: s.kind, label: s.label, createdAt: s.createdAt, flags: s.flags ?? [], text: s.text })),
      withheld: citable.withheld,
    };
  }),
);

/** Fallback when Rovo is unavailable: the reviewer writes the draft, with the same validation. */
resolver.define('createManualDraft', async ({ payload, context }) =>
  guarded(async () => {
    const ctx = context as ResolverContext;
    const issueKey = issueKeyFrom(ctx);
    const mapping = await repo().getMapping(issueKey);
    if (!mapping) return { ok: false, errors: ['Link a Confluence page first.'] };
    const p = payload as Record<string, unknown>;
    const result = await createDraft(
      { http: userHttp(), repo: repo(), config: loadConfig(), now: () => new Date(), newId: randomUUID },
      { ...p, issueKey, pageId: mapping.pageId },
      'manual',
      actorFrom(ctx),
    );
    return result.ok ? { ok: true, proposalId: result.proposal.proposalId, message: result.message } : { ok: false, code: result.code, errors: result.errors };
  }),
);

resolver.define('approveAndPublish', async ({ payload, context }) =>
  guarded(async () => {
    const ctx = context as ResolverContext;
    const issueKey = issueKeyFrom(ctx);
    const p = payload as { proposalId?: string; acknowledgeWarnings?: boolean; acknowledgeNewEvidence?: boolean };
    const r = repo();
    const proposal = p.proposalId ? await r.getProposal(p.proposalId) : undefined;
    // The proposal must belong to the issue the panel is open on.
    if (!proposal || proposal.issueKey !== issueKey) return { outcome: 'NOT_FOUND', message: 'Proposal not found for this issue.' };
    return approveAndPublish(
      { http: userHttp(), repo: r, config: loadConfig(), now: () => new Date() },
      { proposalId: proposal.proposalId, actor: actorFrom(ctx), acknowledgeWarnings: p.acknowledgeWarnings === true, acknowledgeNewEvidence: p.acknowledgeNewEvidence === true },
    );
  }),
);

resolver.define('rejectProposal', async ({ payload, context }) =>
  guarded(async () => {
    const ctx = context as ResolverContext;
    const issueKey = issueKeyFrom(ctx);
    const p = payload as { proposalId?: string; reason?: string };
    const r = repo();
    const proposal = p.proposalId ? await r.getProposal(p.proposalId) : undefined;
    if (!proposal || proposal.issueKey !== issueKey) return { ok: false, message: 'Proposal not found for this issue.' };
    return rejectProposal({ repo: r, now: () => new Date() }, proposal.proposalId, actorFrom(ctx), String(p.reason ?? '').trim() || 'No reason given');
  }),
);

export const handler = resolver.getDefinitions();
