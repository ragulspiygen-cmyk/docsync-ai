/**
 * Forge function entry points (referenced from manifest.yml as index.<name>).
 */
import { forgeStore } from './storage/forgeKvs';
import { handleIssueEvent, type JiraEvent } from './triggers/onIssueChange';

export { handler } from './resolvers';
export { readContext, saveDraft } from './actions/rovoTools';

export async function onIssueChange(event: JiraEvent): Promise<void> {
  try {
    const outcome = await handleIssueEvent(forgeStore, event);
    // Log only the event type, issue key and outcome; never payload content.
    console.log(`[docsync] ${event.eventType ?? 'event'} ${event.issue?.key ?? '?'} -> ${outcome}`);
  } catch (err) {
    console.error('[docsync] trigger failed', (err as Error).message);
  }
}
