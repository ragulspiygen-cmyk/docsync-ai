/**
 * Jira product-event trigger. Its job is cheap, idempotent change detection:
 *  - it records that a linked issue has new activity, so the panel can suggest a review;
 *  - when a linked issue is RESOLVED (moved to Done), it flags it, so the panel
 *    offers a one-click Rovo draft, and asks for the Confluence page notice
 *    "SHOP-105 was resolved; the docs are being checked".
 * It never calls an AI model and never changes page content.
 *
 * Why the trigger does not draft by itself: Rovo agents run only when a user
 * opens them, and Forge documents that agents started by Automation rules do
 * not call CREATE actions such as save-docsync-draft. So drafting stays a
 * one-click, user-started step (see docs/TECHNICAL.md, "Resolved issues").
 *
 * Event delivery is asynchronous and may be repeated, so a hash of each event's
 * identity is stored with FAIL_IF_EXISTS and duplicates are dropped.
 */
import { sha256 } from '../lib/hash';
import { isIssueKey } from '../lib/ids';
import type { KeyValueStore } from '../storage/kv';
import { Repository } from '../storage/repository';

/**
 * A Jira changelog item. Jira names the new value "toString", which collides
 * with Object.prototype.toString, so it is typed loosely and read only through
 * changelogText(), which checks for an own string property.
 */
export interface ChangelogItem {
  field?: string;
  fromString?: string | null;
  [jiraField: string]: unknown;
}

/** Own string value of a changelog item field ('' when absent or null). Never returns an inherited method. */
export function changelogText(item: ChangelogItem, name: 'fromString' | 'toString'): string {
  if (!Object.prototype.hasOwnProperty.call(item, name)) return '';
  const value = item[name];
  return typeof value === 'string' ? value.trim() : '';
}

export interface JiraEvent {
  eventType?: string;
  selfGenerated?: boolean;
  timestamp?: number | string;
  issue?: {
    id?: string;
    key?: string;
    fields?: { status?: { name?: string; statusCategory?: { key?: string } }; resolution?: { name?: string } | null };
  };
  comment?: { id?: string; updated?: string; created?: string };
  changelog?: { id?: string; items?: ChangelogItem[] };
}

/** Tells the Confluence page that a linked issue was resolved. Must not throw. */
export type ResolvedNotifier = (issueKey: string, pageId: string) => Promise<unknown>;

/** Issue-field changes worth a documentation review; everything else (rank, assignee…) is noise. */
const RELEVANT_FIELDS = new Set(['status', 'resolution', 'description', 'summary', 'fix version', 'fixversions', 'labels']);

/** Status names that mean "finished" on Jira workflows without a usable status category. */
const DONE_NAMES = /^(done|closed|resolved|complete|completed|fixed|released)$/i;

export function eventIdentity(event: JiraEvent): string {
  return sha256(
    [
      event.eventType ?? '',
      event.issue?.id ?? event.issue?.key ?? '',
      event.comment?.id ?? '',
      event.comment?.updated ?? '',
      event.changelog?.id ?? '',
      // Fall back to the timestamp only when nothing else distinguishes the event.
      event.comment?.id || event.changelog?.id ? '' : String(event.timestamp ?? ''),
    ].join('|'),
  );
}

export function isRelevant(event: JiraEvent): boolean {
  if (event.eventType === 'avi:jira:commented:issue') return true;
  if (event.eventType === 'avi:jira:updated:issue') {
    return (event.changelog?.items ?? []).some((i) => RELEVANT_FIELDS.has(String(i.field ?? '').toLowerCase()));
  }
  return false;
}

/**
 * How an update event moves the issue's resolution:
 *   'resolved'  status changed into the Done category, or a resolution was set
 *   'reopened'  status changed out of Done, or the resolution was cleared
 *   'none'      no status or resolution change
 * The status category in the event payload is preferred; status names are a fallback.
 */
export function resolutionChange(event: JiraEvent): 'resolved' | 'reopened' | 'none' {
  if (event.eventType !== 'avi:jira:updated:issue') return 'none';
  const items = event.changelog?.items ?? [];
  const status = items.find((i) => String(i.field ?? '').toLowerCase() === 'status');
  const resolution = items.find((i) => String(i.field ?? '').toLowerCase() === 'resolution');
  if (!status && !resolution) return 'none';

  const category = event.issue?.fields?.status?.statusCategory?.key;
  if (status) {
    const nowDone = category ? category === 'done' : DONE_NAMES.test(changelogText(status, 'toString'));
    if (nowDone) return 'resolved';
    if (category || DONE_NAMES.test(changelogText(status, 'fromString'))) return 'reopened';
  }
  if (resolution) return changelogText(resolution, 'toString') ? 'resolved' : 'reopened';
  return 'none';
}

export type TriggerOutcome = 'ignored-self' | 'ignored-irrelevant' | 'ignored-unlinked' | 'duplicate' | 'recorded' | 'recorded-resolved';

export async function handleIssueEvent(
  store: KeyValueStore,
  event: JiraEvent,
  now: () => Date = () => new Date(),
  notifyResolved?: ResolvedNotifier,
): Promise<TriggerOutcome> {
  if (event.selfGenerated) return 'ignored-self';
  const issueKey = event.issue?.key ?? '';
  if (!isIssueKey(issueKey) || !isRelevant(event)) return 'ignored-irrelevant';

  const repo = new Repository(store);
  // Only issues that someone linked to a page are tracked, which bounds storage.
  const mapping = await repo.getMapping(issueKey);
  if (!mapping) return 'ignored-unlinked';
  if (!(await repo.markEventSeen(eventIdentity(event)))) return 'duplicate';

  const nowIso = now().toISOString();
  const change = resolutionChange(event);
  const previous = await repo.getCandidate(issueKey);
  const resolvedAt = change === 'resolved' ? nowIso : change === 'reopened' ? undefined : previous?.resolvedAt;
  await repo.saveCandidate({
    issueKey,
    pendingChanges: (previous?.pendingChanges ?? 0) + 1,
    lastEventType: event.eventType ?? 'unknown',
    lastEventAt: nowIso,
    ...(resolvedAt ? { resolvedAt } : {}),
  });
  if (change !== 'resolved') return 'recorded';

  // A draft already waiting for review keeps its stronger "pending review" notice.
  const activeId = await repo.getActiveId(issueKey, mapping.pageId);
  const active = activeId ? await repo.getProposal(activeId) : undefined;
  if (notifyResolved && active?.status !== 'IN_REVIEW' && active?.status !== 'PUBLISHING') {
    try {
      await notifyResolved(issueKey, mapping.pageId);
    } catch (err) {
      // The change is already recorded; a notice failure must not lose it.
      console.warn(`[docsync] resolved notice for ${issueKey} failed`, (err as Error).message);
    }
  }
  return 'recorded-resolved';
}
