import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../../src/storage/kv';
import { Repository } from '../../src/storage/repository';
import { eventIdentity, handleIssueEvent, type JiraEvent } from '../../src/triggers/onIssueChange';

const comment = (id: string, updated = '2026-12-10T10:00:00Z'): JiraEvent => ({
  eventType: 'avi:jira:commented:issue',
  issue: { id: '10105', key: 'SHOP-105' },
  comment: { id, updated },
});

async function linkedStore() {
  const store = new MemoryStore();
  await new Repository(store).saveMapping({ issueKey: 'SHOP-105', pageId: '65601', pageTitle: 'P', spaceId: '1', linkedBy: 'u', linkedAt: 'now' });
  return store;
}

describe('Jira event trigger', () => {
  it('records a candidate for a linked issue', async () => {
    const store = await linkedStore();
    expect(await handleIssueEvent(store, comment('1'))).toBe('recorded');
    expect((await new Repository(store).getCandidate('SHOP-105'))?.pendingChanges).toBe(1);
  });

  it('drops duplicate deliveries of the same event', async () => {
    const store = await linkedStore();
    expect(await handleIssueEvent(store, comment('1'))).toBe('recorded');
    expect(await handleIssueEvent(store, comment('1'))).toBe('duplicate');
    expect(await handleIssueEvent(store, comment('1'))).toBe('duplicate');
    expect((await new Repository(store).getCandidate('SHOP-105'))?.pendingChanges).toBe(1);
  });

  it('treats an edited comment as a new change', async () => {
    const store = await linkedStore();
    await handleIssueEvent(store, comment('1', 'a'));
    expect(await handleIssueEvent(store, comment('1', 'b'))).toBe('recorded');
    expect(eventIdentity(comment('1', 'a'))).not.toBe(eventIdentity(comment('1', 'b')));
  });

  it('ignores self-generated, unlinked and irrelevant events', async () => {
    const store = await linkedStore();
    expect(await handleIssueEvent(store, { ...comment('1'), selfGenerated: true })).toBe('ignored-self');
    expect(await handleIssueEvent(store, { ...comment('2'), issue: { id: '9', key: 'OTHER-1' } })).toBe('ignored-unlinked');
    const rankOnly: JiraEvent = { eventType: 'avi:jira:updated:issue', issue: { id: '10105', key: 'SHOP-105' }, changelog: { id: '5', items: [{ field: 'Rank' }] } };
    expect(await handleIssueEvent(store, rankOnly)).toBe('ignored-irrelevant');
    const statusChange: JiraEvent = { ...rankOnly, changelog: { id: '6', items: [{ field: 'status' }] } };
    expect(await handleIssueEvent(store, statusChange)).toBe('recorded');
  });
});
