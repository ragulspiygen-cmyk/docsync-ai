/**
 * Forge function entry points (referenced from manifest.yml as index.<name>).
 */
import { appHttp } from './services/forgeHttp';
import { updatePageNotice } from './services/pageNotice';
import { forgeStore } from './storage/forgeKvs';
import { handleIssueEvent, type JiraEvent } from './triggers/onIssueChange';

export { handler } from './resolvers';
export { readContext, saveDraft } from './actions/rovoTools';

export async function onIssueChange(event: JiraEvent): Promise<void> {
  try {
    // A resolved issue puts "resolved, docs being checked" on its linked page.
    // There is no user in a trigger, so this one property write runs as the app.
    const notifyResolved = (issueKey: string, pageId: string) => updatePageNotice(appHttp(), pageId, issueKey, 'ISSUE_RESOLVED');
    const outcome = await handleIssueEvent(forgeStore, event, undefined, notifyResolved);
    // Log only the event type, issue key and outcome; never payload content.
    console.log(`[docsync] ${event.eventType ?? 'event'} ${event.issue?.key ?? '?'} -> ${outcome}`);
  } catch (err) {
    console.error('[docsync] trigger failed', (err as Error).message);
  }
}
