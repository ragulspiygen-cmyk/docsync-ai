/**
 * Backend resolvers for the app's own UI (the Jira issue panel and the
 * Confluence page banner). They run only when invoked via @forge/bridge
 * invoke(), with the signed-in user's context.
 *
 * The issue key always comes from the Forge-provided extension context, never
 * from the payload, so a UI call cannot act on a different issue.
 */
import Resolver from '@forge/resolver';
import { randomUUID } from 'node:crypto';
import { AGENT_KEY, AGENT_NAME, isSpaceAllowed, loadConfig } from '../config';
import { isPageId } from '../lib/ids';
import { forgeStore } from '../storage/forgeKvs';
import { Repository } from '../storage/repository';
import { getPage } from '../services/confluence';
import { createDraft, loadContext } from '../services/drafting';
import { userHttp } from '../services/forgeHttp';
import { ApiError, describeApiError } from '../services/http';
import { getIssueSummary } from '../services/jira';
import { linkIssuePage, unlinkIssuePage } from '../services/linking';
import { loadNoticeView, readPageNotice, type NoticeState } from '../services/pageNotice';
import { approveAndPublish, rejectProposal, repairInterruptedPublish } from '../services/publisher';

interface ResolverContext {
  accountId?: string;
  extension?: { issue?: { key?: string; id?: string }; content?: { id?: string | number } };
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

function linkDeps() {
  return { http: userHttp(), repo: repo(), config: loadConfig(), now: () => new Date() };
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
    // What Confluence readers currently see for this issue: a state, 'NONE', or 'UNKNOWN' if unreadable.
    let pageNotice: NoticeState | 'NONE' | 'UNKNOWN' = 'NONE';
    if (mapping) {
      const [pageResult, noticeResult] = await Promise.allSettled([getPage(http, mapping.pageId), readPageNotice(http, mapping.pageId)]);
      if (pageResult.status === 'fulfilled') {
        const p = pageResult.value;
        page = { id: p.id, title: p.title, version: p.version, spaceId: p.spaceId, webUrl: p.webUrl, allowed: isSpaceAllowed(config, p.spaceId) };
      } else {
        const err = pageResult.reason;
        pageError = err instanceof ApiError ? describeApiError(err) : 'Could not read the linked page.';
      }
      pageNotice = noticeResult.status === 'fulfilled' ? (noticeResult.value.find((n) => n.issueKey === issueKey)?.state ?? 'NONE') : 'UNKNOWN';
    }

    return {
      ok: true,
      issue,
      mapping: mapping ?? null,
      page,
      pageError,
      pageNotice,
      proposals: proposals.slice(0, 10),
      candidate: candidate ?? null,
      audit: audit.slice(0, 20),
      agent: { key: AGENT_KEY, name: AGENT_NAME },
      allowlistConfigured: config.allowedSpaceIds !== null,
      allowlistError: config.allowlistError ?? null,
    };
  }),
);

resolver.define('linkPage', async ({ payload, context }) =>
  guarded(async () => {
    const ctx = context as ResolverContext;
    const pageRef = String((payload as { pageRef?: unknown }).pageRef ?? '');
    return linkIssuePage(linkDeps(), issueKeyFrom(ctx), actorFrom(ctx), pageRef);
  }),
);

resolver.define('unlinkPage', async ({ context }) =>
  guarded(async () => {
    const ctx = context as ResolverContext;
    return unlinkIssuePage(linkDeps(), issueKeyFrom(ctx), actorFrom(ctx));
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

/** "Check and repair" for a publish left in PUBLISHING. Reads the page as the user; never writes to it. */
resolver.define('repairPublish', async ({ payload, context }) =>
  guarded(async () => {
    const ctx = context as ResolverContext;
    const issueKey = issueKeyFrom(ctx);
    const p = payload as { proposalId?: string };
    const r = repo();
    const proposal = p.proposalId ? await r.getProposal(p.proposalId) : undefined;
    if (!proposal || proposal.issueKey !== issueKey) return { outcome: 'NOT_FOUND', message: 'Proposal not found for this issue.' };
    return repairInterruptedPublish({ http: userHttp(), repo: r, config: loadConfig(), now: () => new Date() }, proposal.proposalId, actorFrom(ctx));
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
    return rejectProposal({ repo: r, now: () => new Date(), http: userHttp() }, proposal.proposalId, actorFrom(ctx), String(p.reason ?? '').trim() || 'No reason given');
  }),
);

/**
 * Confluence page banner: pending DocSync notices for the page being viewed.
 * The page ID comes from the Confluence extension context; everything is read
 * as the viewer, so Confluence decides whether they may see the page at all.
 */
resolver.define('getPageNotice', async ({ payload, context }) =>
  guarded(async () => {
    const ctx = context as ResolverContext;
    const pageId = String(ctx.extension?.content?.id ?? (payload as { pageId?: unknown })?.pageId ?? '');
    if (!isPageId(pageId)) return { ok: false, error: 'DocSync AI notices are shown on Confluence pages only.' };
    return { ok: true, notices: await loadNoticeView(userHttp(), pageId) };
  }),
);

export const handler = resolver.getDefinitions();
