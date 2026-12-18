/**
 * Linking a Jira issue to the Confluence page it documents.
 *
 * Rules:
 *  - Only a user who can EDIT the issue may link or unlink its page. Viewing the
 *    issue is not enough, because the link decides which page DocSync AI drafts
 *    for and later publishes to.
 *  - The page is read as the user, which proves it exists and that they can see it.
 *  - When the link moves to another page, or is removed, the drafts and change
 *    counter that belonged to the old page are retired, so the panel never shows
 *    a stale draft or a "may be out of date" banner for a page no longer linked.
 */
import { isSpaceAllowed, type AppConfig } from '../config';
import { parsePageRef } from '../lib/ids';
import type { Repository } from '../storage/repository';
import { getPage } from './confluence';
import type { ProductHttp } from './http';
import { canEditIssue } from './jira';
import { updatePageNotice } from './pageNotice';

export interface LinkDeps {
  http: ProductHttp;
  repo: Repository;
  config: AppConfig;
  now: () => Date;
}

export type LinkResult =
  | { ok: true; page?: { id: string; title: string; version: number } }
  | { ok: false; error: string; code?: 'NOT_ALLOWED' | 'BAD_INPUT' | 'BUSY' };

const noEditPermission = (issueKey: string): LinkResult => ({
  ok: false,
  code: 'NOT_ALLOWED',
  error: `You need permission to edit ${issueKey} to change its linked Confluence page.`,
});

/**
 * Retires the active draft and the change counter for an issue+page pair.
 * Returns false when a publish is running, in which case nothing is changed.
 */
async function retirePageState(deps: LinkDeps, issueKey: string, pageId: string, reason: string): Promise<boolean> {
  const activeId = await deps.repo.getActiveId(issueKey, pageId);
  if (activeId) {
    const active = await deps.repo.getProposal(activeId);
    if (active?.status === 'PUBLISHING') return false;
    if (active && (active.status === 'IN_REVIEW' || active.status === 'INFO')) {
      await deps.repo.saveProposal({ ...active, status: 'SUPERSEDED', lastError: reason, updatedAt: deps.now().toISOString() });
    }
    await deps.repo.clearActiveId(issueKey, pageId);
  }
  await deps.repo.clearCandidate(issueKey);
  // The issue no longer documents this page, so its notice there goes too (best-effort).
  await updatePageNotice(deps.http, pageId, issueKey, null, deps.now);
  return true;
}

export async function linkIssuePage(deps: LinkDeps, issueKey: string, actor: string, pageRef: string): Promise<LinkResult> {
  const pageId = parsePageRef(pageRef);
  if (!pageId) return { ok: false, code: 'BAD_INPUT', error: 'Enter a numeric Confluence page ID or paste the page URL.' };
  if (!(await canEditIssue(deps.http, issueKey))) return noEditPermission(issueKey);

  // Read as the user: proves the page exists and that this user can see it (FR-02).
  const page = await getPage(deps.http, pageId);
  if (!isSpaceAllowed(deps.config, page.spaceId)) {
    return { ok: false, code: 'NOT_ALLOWED', error: `That page is in space ${page.spaceId}, which is not in the DocSync AI allowlist.` };
  }

  const previous = await deps.repo.getMapping(issueKey);
  if (previous && previous.pageId !== page.id) {
    const retired = await retirePageState(deps, issueKey, previous.pageId, `Issue was re-linked to page ${page.id}`);
    if (!retired) return { ok: false, code: 'BUSY', error: 'A publish to the currently linked page is in progress. Try again in a moment.' };
  }

  const nowIso = deps.now().toISOString();
  await deps.repo.saveMapping({ issueKey, pageId: page.id, pageTitle: page.title, spaceId: page.spaceId, linkedBy: actor, linkedAt: nowIso });
  await deps.repo.appendAudit({ at: nowIso, action: 'PAGE_LINKED', actor, issueKey, pageId: page.id, fromVersion: page.version, outcome: previous && previous.pageId !== page.id ? `relinked-from:${previous.pageId}` : 'linked' });
  return { ok: true, page: { id: page.id, title: page.title, version: page.version } };
}

export async function unlinkIssuePage(deps: LinkDeps, issueKey: string, actor: string): Promise<LinkResult> {
  if (!(await canEditIssue(deps.http, issueKey))) return noEditPermission(issueKey);
  const mapping = await deps.repo.getMapping(issueKey);
  if (!mapping) return { ok: true };

  const retired = await retirePageState(deps, issueKey, mapping.pageId, 'Page was unlinked from the issue');
  if (!retired) return { ok: false, code: 'BUSY', error: 'A publish to this page is in progress. Try again in a moment.' };

  await deps.repo.deleteMapping(issueKey);
  await deps.repo.appendAudit({ at: deps.now().toISOString(), action: 'PAGE_UNLINKED', actor, issueKey, pageId: mapping.pageId, outcome: 'unlinked' });
  return { ok: true };
}
