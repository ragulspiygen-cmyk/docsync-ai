/**
 * Jira product-event trigger. Its only job is cheap, idempotent change
 * detection: it records that a linked issue has new activity so the panel can
 * suggest a review. It never calls an AI model and never touches Confluence.
 *
 * Event delivery is asynchronous and may be repeated, so a hash of each event's
 * identity is stored with FAIL_IF_EXISTS and duplicates are dropped.
 */
import { sha256 } from '../lib/hash';
import { isIssueKey } from '../lib/ids';
import type { KeyValueStore } from '../storage/kv';
import { Repository } from '../storage/repository';

export interface JiraEvent {
  eventType?: string;
  selfGenerated?: boolean;
  timestamp?: number | string;
  issue?: { id?: string; key?: string };
  comment?: { id?: string; updated?: string; created?: string };
  changelog?: { id?: string; items?: Array<{ field?: string }> };
}

/** Issue-field changes worth a documentation review; everything else (rank, assignee…) is noise. */
const RELEVANT_FIELDS = new Set(['status', 'resolution', 'description', 'summary', 'fix version', 'fixversions', 'labels']);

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
    return (event.changelog?.items ?? []).some((i) => RELEVANT_FIELDS.has((i.field ?? '').toLowerCase()));
  }
  return false;
}

export type TriggerOutcome = 'ignored-self' | 'ignored-irrelevant' | 'ignored-unlinked' | 'duplicate' | 'recorded';

export async function handleIssueEvent(store: KeyValueStore, event: JiraEvent, now: () => Date = () => new Date()): Promise<TriggerOutcome> {
  if (event.selfGenerated) return 'ignored-self';
  const issueKey = event.issue?.key ?? '';
  if (!isIssueKey(issueKey) || !isRelevant(event)) return 'ignored-irrelevant';

  const repo = new Repository(store);
  // Only issues that someone linked to a page are tracked, which bounds storage.
  if (!(await repo.getMapping(issueKey))) return 'ignored-unlinked';
  if (!(await repo.markEventSeen(eventIdentity(event)))) return 'duplicate';

  const previous = await repo.getCandidate(issueKey);
  await repo.saveCandidate({
    issueKey,
    pendingChanges: (previous?.pendingChanges ?? 0) + 1,
    lastEventType: event.eventType ?? 'unknown',
    lastEventAt: now().toISOString(),
  });
  return 'recorded';
}
