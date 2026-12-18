/**
 * approveAndPublish: the ONLY code path in DocSync AI that writes to Confluence.
 *
 * It is exposed solely as a UI resolver, so it runs when a signed-in user
 * clicks "Approve & publish" in the Jira panel. No Rovo action maps to it, so
 * the agent has no way to call it.
 *
 * Guarantees (blueprint §8.3, §9.4, P6):
 *  - only IN_REVIEW PROPOSE_UPDATE proposals can be published
 *  - one write per proposal, even with simultaneous approvals (KVS FAIL_IF_EXISTS lock)
 *  - cited Jira evidence must be unchanged; new evidence needs explicit acknowledgement
 *  - page version AND body hash must match the drafted snapshot, else CONFLICT
 *  - only the managed section changes; everything else is byte-identical
 *  - the write runs as the approving user, so Confluence enforces edit permission
 *  - VERIFIED only after a fresh read-back shows the expected version and text
 *  - a write with an uncertain outcome (timeout/5xx) is never blindly retried
 */
import { isSpaceAllowed, type AppConfig } from '../config';
import { detectDrift } from '../domain/evidence';
import { applyManagedPatch, verifySection } from '../domain/managedSection';
import { assertTransition, type Proposal, type ProposalStatus } from '../domain/schemas';
import type { AuditAction, Repository } from '../storage/repository';
import { getPage, putPage, type ConfluencePage } from './confluence';
import { ApiError, describeApiError, type ProductHttp, type Sleep } from './http';
import { loadIssueEvidence } from './jira';
import { syncNoticeForProposal } from './pageNotice';

export interface PublishDeps {
  http: ProductHttp;
  repo: Repository;
  config: AppConfig;
  now: () => Date;
  sleep?: Sleep;
}

export interface PublishRequest {
  proposalId: string;
  actor: string;
  /** Reviewer ticked "I have reviewed the warnings". */
  acknowledgeWarnings: boolean;
  /** Reviewer accepts that new Jira activity exists since the draft. */
  acknowledgeNewEvidence: boolean;
}

export type PublishOutcome =
  | 'VERIFIED'
  | 'PUBLISHED_UNVERIFIED'
  | 'ALREADY_PUBLISHED'
  | 'CONFLICT'
  | 'STALE_EVIDENCE'
  | 'NEEDS_ACK'
  | 'IN_PROGRESS'
  | 'NOT_PUBLISHABLE'
  | 'NOT_FOUND'
  | 'NOT_ALLOWED'
  | 'FAILED';

export interface PublishResult {
  outcome: PublishOutcome;
  message: string;
  newVersion?: number;
  pageUrl?: string | null;
  errorCode?: string;
  /** For NEEDS_ACK: what the reviewer must confirm. */
  needs?: Array<'warnings' | 'newEvidence'>;
}

export async function approveAndPublish(deps: PublishDeps, req: PublishRequest): Promise<PublishResult> {
  const proposal = await deps.repo.getProposal(req.proposalId);
  if (!proposal) return { outcome: 'NOT_FOUND', message: 'Proposal not found.' };

  if (proposal.status === 'VERIFIED' || proposal.status === 'PUBLISHED_UNVERIFIED') {
    return { outcome: 'ALREADY_PUBLISHED', message: `Already published as page version ${proposal.publishedPageVersion}.`, newVersion: proposal.publishedPageVersion ?? undefined };
  }
  if (proposal.status === 'PUBLISHING') {
    // Either a publish is running (lock held) or a previous run died mid-write
    // (e.g. function timeout skipped `finally`) and its lock has expired.
    if (!(await deps.repo.acquirePublishLock(proposal.proposalId, req.actor))) {
      return { outcome: 'IN_PROGRESS', message: 'Another approval is publishing this proposal right now.' };
    }
    try {
      return await recoverInterruptedPublish(deps, req, proposal);
    } finally {
      await deps.repo.releasePublishLock(proposal.proposalId);
      await refreshNotice(deps, proposal.proposalId, proposal.status);
    }
  }
  if (proposal.status !== 'IN_REVIEW' || proposal.decision !== 'PROPOSE_UPDATE') {
    return { outcome: 'NOT_PUBLISHABLE', message: `Proposal is ${proposal.status} and cannot be published.` };
  }

  // Optional separation of duties: whoever created the draft cannot approve it.
  if (deps.config.requireSeparateApprover && proposal.createdBy === req.actor) {
    return { outcome: 'NOT_ALLOWED', message: 'This site requires a different person to approve a draft than the one who created it. Ask a teammate to review and publish.' };
  }

  const hasWarnings = proposal.warnings.length + proposal.systemWarnings.length > 0;
  if (hasWarnings && !req.acknowledgeWarnings) {
    return { outcome: 'NEEDS_ACK', message: 'Review and acknowledge the warnings before publishing.', needs: ['warnings'] };
  }

  // Exactly one approval proceeds; concurrent ones stop here.
  if (!(await deps.repo.acquirePublishLock(proposal.proposalId, req.actor))) {
    return { outcome: 'IN_PROGRESS', message: 'Another approval is publishing this proposal right now.' };
  }

  try {
    return await publishLocked(deps, req, proposal);
  } finally {
    await deps.repo.releasePublishLock(proposal.proposalId);
    await refreshNotice(deps, proposal.proposalId, proposal.status);
  }
}

/**
 * After a publish attempt, update the Confluence notice when the proposal's
 * status changed: VERIFIED clears it, CONFLICT/STALE asks for a re-run.
 * Runs after the lock is released and never changes the publish outcome.
 */
async function refreshNotice(deps: PublishDeps, proposalId: string, statusBefore: ProposalStatus): Promise<void> {
  try {
    const after = await deps.repo.getProposal(proposalId);
    if (after && after.status !== statusBefore) await syncNoticeForProposal(deps.http, after, deps.now);
  } catch (err) {
    console.warn('[docsync] page notice refresh failed', (err as Error).message);
  }
}

async function publishLocked(deps: PublishDeps, req: PublishRequest, proposalAtStart: Proposal): Promise<PublishResult> {
  // Re-read after acquiring the lock: a concurrent publisher may have finished between our first read and the lock.
  const proposal = (await deps.repo.getProposal(proposalAtStart.proposalId)) ?? proposalAtStart;
  if (proposal.status !== 'IN_REVIEW') {
    return proposal.status === 'VERIFIED' || proposal.status === 'PUBLISHED_UNVERIFIED'
      ? { outcome: 'ALREADY_PUBLISHED', message: `Already published as page version ${proposal.publishedPageVersion}.` }
      : { outcome: 'NOT_PUBLISHABLE', message: `Proposal is ${proposal.status} and cannot be published.` };
  }

  const audit = (action: AuditAction, outcome: string, extra: { fromVersion?: number; toVersion?: number; errorClass?: string } = {}) =>
    deps.repo.appendAudit({ at: deps.now().toISOString(), action, actor: req.actor, issueKey: proposal.issueKey, pageId: proposal.pageId, proposalId: proposal.proposalId, outcome, ...extra });

  const transition = async (to: ProposalStatus, patch: Partial<Proposal> = {}) => {
    const current = (await deps.repo.getProposal(proposal.proposalId)) ?? proposal;
    assertTransition(current.status, to);
    const next: Proposal = { ...current, ...patch, status: to, updatedAt: deps.now().toISOString() };
    await deps.repo.saveProposal(next);
    if (to !== 'IN_REVIEW' && to !== 'PUBLISHING') await deps.repo.clearActiveId(next.issueKey, next.pageId);
    return next;
  };

  const apiFailure = async (err: ApiError, stage: string): Promise<PublishResult> => {
    const message = describeApiError(err);
    await audit('PUBLISH_FAILED', `${stage}:${err.code}`, { errorClass: err.code });
    return { outcome: 'FAILED', message, errorCode: err.code };
  };

  // 1. Re-read Jira evidence as the approver and check that cited sources are intact.
  let evidence;
  try {
    evidence = await loadIssueEvidence(deps.http, proposal.issueKey);
  } catch (err) {
    if (err instanceof ApiError) return apiFailure(err, 'jira-read');
    throw err;
  }
  const drift = detectDrift(evidence.catalog, proposal.citedSourceHashes, proposal.sourceFingerprint, proposal.sourceIdsAtDraft);
  if (drift.missingCited.length || drift.changedCited.length) {
    const detail = [
      drift.missingCited.length ? `deleted or hidden: ${drift.missingCited.join(', ')}` : '',
      drift.changedCited.length ? `edited: ${drift.changedCited.join(', ')}` : '',
    ].filter(Boolean).join('; ');
    await transition('STALE', { lastError: `Cited evidence changed (${detail})` });
    await audit('PUBLISH_STALE_EVIDENCE', detail, { errorClass: 'STALE_EVIDENCE' });
    return { outcome: 'STALE_EVIDENCE', message: `Cited Jira evidence changed after drafting (${detail}). Re-run the analysis.` };
  }
  if (drift.addedCount > 0 && !req.acknowledgeNewEvidence) {
    return { outcome: 'NEEDS_ACK', message: `${drift.addedCount} new Jira change(s) arrived after this draft. Confirm they do not affect the proposal, or re-run the analysis.`, needs: ['newEvidence'] };
  }

  // 2. Fresh page read immediately before the write.
  let page: ConfluencePage;
  try {
    page = await getPage(deps.http, proposal.pageId);
  } catch (err) {
    if (err instanceof ApiError) return apiFailure(err, 'page-read');
    throw err;
  }
  if (!isSpaceAllowed(deps.config, page.spaceId)) {
    await audit('PUBLISH_FAILED', 'space-not-allowed', { errorClass: 'NOT_ALLOWED' });
    return { outcome: 'NOT_ALLOWED', message: `Space ${page.spaceId} is not in the DocSync AI allowlist.` };
  }
  if (page.version !== proposal.pageVersionAtDraft || page.bodyHash !== proposal.pageBodyHashAtDraft) {
    await transition('CONFLICT', { lastError: `Page changed from v${proposal.pageVersionAtDraft} to v${page.version} after drafting` });
    await audit('PUBLISH_CONFLICT', 'page-changed-before-write', { fromVersion: proposal.pageVersionAtDraft, toVersion: page.version, errorClass: 'CONFLICT' });
    return { outcome: 'CONFLICT', message: `"${page.title}" was edited after this draft (v${proposal.pageVersionAtDraft} → v${page.version}). Nothing was overwritten. Re-run the analysis against the current page.` };
  }

  // 3. Build the patched body. Only the managed section changes.
  const approvedAt = deps.now().toISOString();
  const patch = applyManagedPatch(page.body, { targetSection: proposal.targetSection, newText: proposal.newText, issueKey: proposal.issueKey, approvedAtIso: approvedAt });
  if (!patch.ok) {
    await audit('PUBLISH_FAILED', 'unsafe-patch', { errorClass: 'UNSAFE_PATCH' });
    return { outcome: 'FAILED', message: `Cannot patch safely: ${patch.reason}`, errorCode: 'UNSAFE_PATCH' };
  }

  const expectedVersion = page.version + 1;
  await transition('PUBLISHING', { approvedBy: req.actor, approvedAt });
  await audit('PUBLISH_ATTEMPT', patch.mode, { fromVersion: page.version, toVersion: expectedVersion });

  // 4. Single write as the approving user.
  let writeError: ApiError | null = null;
  try {
    await putPage(deps.http, { page, newBody: patch.body, versionMessage: `DocSync AI: approved update from ${proposal.issueKey}` });
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    writeError = err;
  }

  if (writeError && !writeError.retryable) {
    // Definite failure (400/401/403/404/409): nothing was written.
    if (writeError.code === 'CONFLICT') {
      await transition('CONFLICT', { approvedBy: null, approvedAt: null, lastError: 'Confluence reported a version conflict' });
      await audit('PUBLISH_CONFLICT', 'put-409', { fromVersion: page.version, errorClass: 'CONFLICT' });
      return { outcome: 'CONFLICT', message: 'Confluence reported a version conflict. Someone edited the page at the same moment. Nothing was overwritten.' };
    }
    await transition('IN_REVIEW', { approvedBy: null, approvedAt: null, lastError: describeApiError(writeError) });
    return apiFailure(writeError, 'page-write');
  }

  // 5. Read back. This also resolves uncertain writes (timeout/429/5xx) without re-sending them.
  let fresh: ConfluencePage | null = null;
  try {
    fresh = await getPage(deps.http, proposal.pageId);
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
  }

  const verified = fresh !== null && fresh.version === expectedVersion && verifySection(fresh.body, proposal.targetSection, patch.expectedSectionText);

  if (verified) {
    await transition('VERIFIED', { publishedPageVersion: expectedVersion, lastError: null });
    await audit('PUBLISH_VERIFIED', 'readback-match', { fromVersion: page.version, toVersion: expectedVersion });
    return { outcome: 'VERIFIED', message: `Published and verified: "${page.title}" is now version ${expectedVersion}.`, newVersion: expectedVersion, pageUrl: fresh?.webUrl ?? page.webUrl };
  }

  if (writeError) {
    // The write outcome was uncertain and the read-back shows it did not land (or could not be read).
    if (fresh && fresh.version === page.version) {
      await transition('IN_REVIEW', { approvedBy: null, approvedAt: null, lastError: describeApiError(writeError) });
      await audit('PUBLISH_FAILED', `put-${writeError.code}-not-applied`, { fromVersion: page.version, errorClass: writeError.code });
      return { outcome: 'FAILED', message: `${describeApiError(writeError)} The page was not changed, so it is safe to retry.`, errorCode: writeError.code };
    }
    await transition('PUBLISHED_UNVERIFIED', { lastError: `Write outcome uncertain (${writeError.code}); read-back did not confirm` });
    await audit('PUBLISH_UNVERIFIED', `put-${writeError.code}-uncertain`, { fromVersion: page.version, toVersion: fresh?.version, errorClass: writeError.code });
    return { outcome: 'PUBLISHED_UNVERIFIED', message: 'The write outcome is uncertain and the read-back did not confirm it. Check the page manually before trying again.', pageUrl: page.webUrl, errorCode: writeError.code };
  }

  await transition('PUBLISHED_UNVERIFIED', { publishedPageVersion: fresh?.version ?? null, lastError: 'Read-back did not match the approved content' });
  await audit('PUBLISH_UNVERIFIED', 'readback-mismatch', { fromVersion: page.version, toVersion: fresh?.version, errorClass: 'READBACK_MISMATCH' });
  return { outcome: 'PUBLISHED_UNVERIFIED', message: 'Confluence accepted the update, but the read-back did not match the approved content. Check the page.', pageUrl: page.webUrl, newVersion: fresh?.version };
}

/**
 * Resolves a proposal left in PUBLISHING by an interrupted run, using the page
 * itself as the source of truth. It never writes:
 *   page unchanged since draft        → back to IN_REVIEW (a retry is safe)
 *   page at draft+1 with our section  → VERIFIED
 *   anything else                     → CONFLICT (a human must look)
 */
async function recoverInterruptedPublish(deps: PublishDeps, req: PublishRequest, proposal: Proposal): Promise<PublishResult> {
  let page: ConfluencePage;
  try {
    page = await getPage(deps.http, proposal.pageId);
  } catch (err) {
    if (err instanceof ApiError) return { outcome: 'FAILED', message: describeApiError(err), errorCode: err.code };
    throw err;
  }
  const save = async (status: ProposalStatus, patch: Partial<Proposal>) => {
    assertTransition('PUBLISHING', status);
    await deps.repo.saveProposal({ ...proposal, ...patch, status, updatedAt: deps.now().toISOString() });
    if (status !== 'IN_REVIEW') await deps.repo.clearActiveId(proposal.issueKey, proposal.pageId);
  };
  const audit = (action: AuditAction, outcome: string, toVersion?: number) =>
    deps.repo.appendAudit({ at: deps.now().toISOString(), action, actor: req.actor, issueKey: proposal.issueKey, pageId: proposal.pageId, proposalId: proposal.proposalId, outcome, fromVersion: proposal.pageVersionAtDraft, toVersion });

  if (page.version === proposal.pageVersionAtDraft && page.bodyHash === proposal.pageBodyHashAtDraft) {
    await save('IN_REVIEW', { approvedBy: null, approvedAt: null, lastError: 'A previous publish was interrupted before writing; the page is unchanged.' });
    await audit('PUBLISH_FAILED', 'recovered-not-applied');
    return { outcome: 'FAILED', message: 'A previous publish was interrupted before it wrote anything. The page is unchanged; you can approve again.', errorCode: 'INTERRUPTED' };
  }
  const expected = applyManagedPatch('', { targetSection: proposal.targetSection, newText: proposal.newText, issueKey: proposal.issueKey, approvedAtIso: proposal.approvedAt ?? deps.now().toISOString() });
  if (expected.ok && page.version === proposal.pageVersionAtDraft + 1 && verifySection(page.body, proposal.targetSection, expected.expectedSectionText)) {
    await save('VERIFIED', { publishedPageVersion: page.version, lastError: null });
    await audit('PUBLISH_VERIFIED', 'recovered-readback-match', page.version);
    return { outcome: 'VERIFIED', message: `The interrupted publish had completed. Verified "${page.title}" version ${page.version}.`, newVersion: page.version, pageUrl: page.webUrl };
  }
  await save('CONFLICT', { lastError: `Interrupted publish: page is now v${page.version}; could not confirm our change` });
  await audit('PUBLISH_CONFLICT', 'recovered-unknown-state', page.version);
  return { outcome: 'CONFLICT', message: `A previous publish was interrupted and the page is now version ${page.version}. Check the page and re-run the analysis.` };
}

/** Human rejection of an IN_REVIEW proposal. INFO outcomes are never publishable and are simply superseded by the next draft. */
export async function rejectProposal(
  deps: Pick<PublishDeps, 'repo' | 'now'> & { http?: ProductHttp },
  proposalId: string,
  actor: string,
  reason: string,
): Promise<{ ok: boolean; message: string }> {
  const proposal = await deps.repo.getProposal(proposalId);
  if (!proposal) return { ok: false, message: 'Proposal not found.' };
  if (proposal.status !== 'IN_REVIEW') return { ok: false, message: `Proposal is ${proposal.status}; only proposals in review can be rejected.` };
  const nowIso = deps.now().toISOString();
  await deps.repo.saveProposal({ ...proposal, status: 'REJECTED', rejectedBy: actor, rejectReason: reason.slice(0, 500), updatedAt: nowIso });
  await deps.repo.clearActiveId(proposal.issueKey, proposal.pageId);
  await deps.repo.appendAudit({ at: nowIso, action: 'PROPOSAL_REJECTED', actor, issueKey: proposal.issueKey, pageId: proposal.pageId, proposalId, outcome: 'rejected' });
  // The reviewer decided the page needs no change from this draft: clear the "pending" notice.
  if (deps.http) await syncNoticeForProposal(deps.http, { ...proposal, status: 'REJECTED' }, deps.now);
  return { ok: true, message: 'Proposal rejected. The page content was not changed.' };
}
