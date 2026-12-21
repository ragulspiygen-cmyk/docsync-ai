/**
 * Draft creation: the deterministic validation gate (blueprint §10.3).
 * Rovo's saveDraft action and the manual fallback form both go through here.
 * Nothing in this module can write to Confluence.
 */
import { isSpaceAllowed, type AppConfig } from '../config';
import { buildCatalog, checkCitations, hashAllSources, hashSourceText, type EvidenceCatalog, type EvidenceSource } from '../domain/evidence';
import { findSecrets, findUnsupportedTokens } from '../domain/guards';
import { currentSectionText, listManagedSlugs } from '../domain/managedSection';
import { DraftInputSchema, type Proposal } from '../domain/schemas';
import { isIssueKey, isPageId, slugify } from '../lib/ids';
import { storageToText, truncate } from '../lib/text';
import type { Repository } from '../storage/repository';
import { getPage, type ConfluencePage } from './confluence';
import { ApiError, describeApiError, type ProductHttp } from './http';
import { loadIssueEvidence, type JiraIssueSummary } from './jira';
import { syncNoticeForProposal, type NoticeUpdate } from './pageNotice';

export interface DraftDeps {
  http: ProductHttp;
  repo: Repository;
  config: AppConfig;
  now: () => Date;
  newId: () => string;
}

export type DraftErrorCode = 'VALIDATION' | 'NOT_LINKED' | 'STALE_CONTEXT' | 'NOT_ALLOWED' | 'SECRET' | 'UNSAFE_SECTION' | 'BUSY' | 'API';

export type DraftResult =
  | { ok: true; proposal: Proposal; message: string; /** Whether the Confluence page notice was brought up to date. */ pageNotice: NoticeUpdate }
  | { ok: false; code: DraftErrorCode; errors: string[] };

/** Values the agent saw in readContext. A draft built on older data is refused. */
export interface ContextBinding {
  pageVersion?: number;
  sourceFingerprint?: string;
}

const PAGE_TEXT_LIMIT = 8000;

export function pageSource(page: ConfluencePage): EvidenceSource {
  return {
    id: `confluence-page:${page.id}:v${page.version}`,
    kind: 'page',
    label: `Confluence page "${page.title}" v${page.version}`,
    text: truncate(storageToText(page.body), PAGE_TEXT_LIMIT),
  };
}

export interface LoadedContext {
  issue: JiraIssueSummary;
  page: ConfluencePage;
  catalog: EvidenceCatalog;
  /** Catalog plus the page itself as a citable source. */
  citable: EvidenceCatalog;
}

/** Loads issue evidence and the linked page in parallel, with the caller's permissions. */
export async function loadContext(http: ProductHttp, issueKey: string, pageId: string): Promise<LoadedContext> {
  const [{ issue, catalog }, page] = await Promise.all([loadIssueEvidence(http, issueKey), getPage(http, pageId)]);
  const citable = buildCatalog(issueKey, [...catalog.sources, pageSource(page)], catalog.withheld, catalog.notes);
  // Keep the Jira-only fingerprint: page changes are tracked by version, not by this hash.
  citable.sourceFingerprint = catalog.sourceFingerprint;
  return { issue, page, catalog, citable };
}

/** Resolves which page an issue is linked to, rejecting any other page ID. */
export async function resolveLinkedPage(repo: Repository, issueKey: string, requestedPageId?: string): Promise<{ pageId: string } | { error: string }> {
  if (!isIssueKey(issueKey)) return { error: 'Invalid Jira issue key.' };
  const mapping = await repo.getMapping(issueKey);
  if (!mapping) return { error: `No Confluence page is linked to ${issueKey}. Ask the user to link one in the DocSync AI issue panel first.` };
  if (requestedPageId && requestedPageId !== mapping.pageId) {
    return { error: `Page ${requestedPageId} is not the page linked to ${issueKey} (linked page: ${mapping.pageId}). DocSync AI only drafts for the linked page.` };
  }
  if (!isPageId(mapping.pageId)) return { error: 'Stored page mapping is invalid.' };
  return { pageId: mapping.pageId };
}

export async function createDraft(
  deps: DraftDeps,
  rawInput: unknown,
  origin: 'rovo' | 'manual',
  actor: string,
  binding: ContextBinding = {},
): Promise<DraftResult> {
  const parsed = DraftInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return { ok: false, code: 'VALIDATION', errors: parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`) };
  }
  const input = parsed.data;

  const linked = await resolveLinkedPage(deps.repo, input.issueKey, input.pageId);
  if ('error' in linked) return { ok: false, code: 'NOT_LINKED', errors: [linked.error] };

  let ctx: LoadedContext;
  try {
    ctx = await loadContext(deps.http, input.issueKey, linked.pageId);
  } catch (err) {
    if (err instanceof ApiError) return { ok: false, code: 'API', errors: [describeApiError(err)] };
    throw err;
  }
  const { issue, page, citable } = ctx;

  if (!isSpaceAllowed(deps.config, page.spaceId)) {
    return { ok: false, code: 'NOT_ALLOWED', errors: [`Confluence space ${page.spaceId} is not in the DocSync AI allowlist.`] };
  }

  // Bind the draft to the exact data the agent analysed.
  const staleness: string[] = [];
  if (binding.pageVersion !== undefined && binding.pageVersion !== page.version) {
    staleness.push(`The page is now at version ${page.version}, but the draft was based on version ${binding.pageVersion}.`);
  }
  if (binding.sourceFingerprint && binding.sourceFingerprint !== citable.sourceFingerprint) {
    staleness.push('Jira evidence changed after readContext was called.');
  }
  if (staleness.length) {
    return { ok: false, code: 'STALE_CONTEXT', errors: [...staleness, 'Call readContext again and redo the analysis.'] };
  }

  const citedIds = input.claims.flatMap((c) => c.sourceIds);
  const citations = checkCitations(citable, citedIds);
  const citationErrors = [
    ...citations.unknownIds.map((id) => `Unknown source ID "${id}": cite only IDs returned by readContext.`),
    ...citations.withheldIds.map((id) => `Source "${id}" is restricted and cannot be used as public documentation evidence.`),
  ];
  if (citationErrors.length) return { ok: false, code: 'VALIDATION', errors: citationErrors };

  const secretHits = findSecrets([input.targetSection, input.newText, input.reason, ...input.claims.map((c) => c.text), ...input.warnings].join('\n'));
  if (secretHits.length) {
    return { ok: false, code: 'SECRET', errors: [`Draft appears to contain credentials (${secretHits.join(', ')}). Remove them; secrets must never be documented.`] };
  }

  const systemWarnings: string[] = [];
  let oldText = '';
  let patchMode: Proposal['patchMode'] = 'none';
  const sectionSlug = input.targetSection ? slugify(input.targetSection) : '';

  if (input.decision === 'PROPOSE_UPDATE') {
    const current = currentSectionText(page.body, input.targetSection);
    if ('error' in current) return { ok: false, code: 'UNSAFE_SECTION', errors: [current.error] };
    oldText = current.text;
    patchMode = current.mode;
    if (oldText.trim() === input.newText.trim()) {
      return { ok: false, code: 'VALIDATION', errors: ['Proposed text is identical to the current section. Use NO_CHANGE instead.'] };
    }
    systemWarnings.push(...citable.notes);
    const bySourceId = new Map(citable.sources.map((s) => [s.id, s]));
    const citedTexts = [...new Set(citedIds)].map((id) => bySourceId.get(id)?.text ?? '');
    for (const token of findUnsupportedTokens(input.newText, [...citedTexts, oldText, input.issueKey])) {
      systemWarnings.push(`"${token}" does not appear in any cited source. Confirm it before publishing.`);
    }
    for (const id of new Set(citedIds)) {
      if (bySourceId.get(id)?.flags?.includes('instruction-like-text')) {
        systemWarnings.push(`Cited source ${id} contains instruction-like text. It was treated as data only.`);
      }
    }
    if (issue.statusCategory !== 'done') {
      systemWarnings.push(`${issue.key} is "${issue.status}", not Done. Confirm the change has actually shipped.`);
    }
    if (patchMode === 'append') {
      const existing = listManagedSlugs(page.body);
      systemWarnings.push(
        `A new section "${input.targetSection}" will be appended at the end of the page` +
          (existing.length ? ` (existing managed sections: ${existing.join(', ')}).` : '.'),
      );
    }
  }

  // FR-10: one active proposal per issue+page. A new draft supersedes the previous one.
  const previousId = await deps.repo.getActiveId(input.issueKey, page.id);
  if (previousId) {
    const previous = await deps.repo.getProposal(previousId);
    if (previous?.status === 'PUBLISHING') {
      return { ok: false, code: 'BUSY', errors: ['A publish for this page is in progress. Try again in a moment.'] };
    }
    if (previous && (previous.status === 'IN_REVIEW' || previous.status === 'INFO')) {
      await deps.repo.saveProposal({ ...previous, status: 'SUPERSEDED', updatedAt: deps.now().toISOString() });
    }
  }

  const bySourceId = new Map(citable.sources.map((s) => [s.id, s]));
  const citedSourceHashes: Record<string, string> = {};
  for (const id of new Set(citedIds)) {
    const source = bySourceId.get(id);
    if (source) citedSourceHashes[id] = hashSourceText(source);
  }

  const nowIso = deps.now().toISOString();
  const proposal: Proposal = {
    proposalId: deps.newId(),
    issueKey: input.issueKey,
    pageId: page.id,
    pageTitle: page.title,
    spaceId: page.spaceId,
    origin,
    decision: input.decision,
    reason: input.reason,
    targetSection: input.targetSection,
    sectionSlug,
    patchMode,
    oldText: truncate(oldText, 4000),
    newText: input.newText,
    claims: input.claims,
    warnings: input.warnings,
    systemWarnings,
    pageVersionAtDraft: page.version,
    pageBodyHashAtDraft: page.bodyHash,
    sourceFingerprint: citable.sourceFingerprint,
    citedSourceHashes,
    sourceIdsAtDraft: ctx.catalog.sources.map((s) => s.id),
    sourceHashesAtDraft: hashAllSources(ctx.catalog),
    status: input.decision === 'PROPOSE_UPDATE' ? 'IN_REVIEW' : 'INFO',
    createdBy: actor,
    createdAt: nowIso,
    updatedAt: nowIso,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: null,
    rejectReason: null,
    publishedPageVersion: null,
    lastError: null,
  };

  await deps.repo.saveProposal(proposal);
  await deps.repo.addProposalToIssue(proposal.issueKey, proposal.proposalId);
  await deps.repo.setActiveId(proposal.issueKey, proposal.pageId, proposal.proposalId);
  await deps.repo.clearCandidate(proposal.issueKey);
  await deps.repo.appendAudit({
    at: nowIso,
    action: 'DRAFT_SAVED',
    actor,
    issueKey: proposal.issueKey,
    pageId: proposal.pageId,
    proposalId: proposal.proposalId,
    fromVersion: page.version,
    outcome: `${origin}:${proposal.decision}`,
  });

  // Tell Confluence readers that an update is pending (best-effort, never blocks the draft).
  const pageNotice = await syncNoticeForProposal(deps.http, proposal, deps.now);

  const noticeLine =
    pageNotice === 'failed'
      ? ' The "update pending" notice on the Confluence page could not be set (the user may lack edit permission on the page).'
      : proposal.decision === 'PROPOSE_UPDATE'
        ? ' Readers of the Confluence page now see that an update is pending review.'
        : '';
  const message =
    proposal.decision === 'PROPOSE_UPDATE'
      ? `Draft saved for review (not published). The user must open the DocSync AI panel on ${proposal.issueKey}, review the diff and approve it. The page content has not been changed.${noticeLine}`
      : `Outcome ${proposal.decision} recorded. No Confluence page content will be changed.${noticeLine}`;
  return { ok: true, proposal, message, pageNotice };
}
