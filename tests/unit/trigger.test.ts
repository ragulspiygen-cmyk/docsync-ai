import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../../src/storage/kv';
import { Repository } from '../../src/storage/repository';
import { changelogText, eventIdentity, handleIssueEvent, resolutionChange, type JiraEvent } from '../../src/triggers/onIssueChange';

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

describe('resolved issues (one-click Rovo draft and page notice)', () => {
  const statusChange = (id: string, from: string, to: string, category?: string): JiraEvent => ({
    eventType: 'avi:jira:updated:issue',
    issue: { id: '10105', key: 'SHOP-105', ...(category ? { fields: { status: { name: to, statusCategory: { key: category } } } } : {}) },
    changelog: { id, items: [{ field: 'status', fromString: from, toString: to }] },
  });

  function recorder() {
    const calls: Array<[string, string]> = [];
    const notify = async (issueKey: string, pageId: string) => { calls.push([issueKey, pageId]); };
    return { calls, notify };
  }

  it('flags the issue and notifies the linked page when it moves to Done', async () => {
    const store = await linkedStore();
    const { calls, notify } = recorder();
    const now = () => new Date('2026-12-15T08:00:00.000Z');
    expect(await handleIssueEvent(store, statusChange('20', 'In Review', 'Done', 'done'), now, notify)).toBe('recorded-resolved');
    expect((await new Repository(store).getCandidate('SHOP-105'))?.resolvedAt).toBe('2026-12-15T08:00:00.000Z');
    expect(calls).toEqual([['SHOP-105', '65601']]);
  });

  it('uses the status category over the name, and the name only as a fallback', () => {
    expect(resolutionChange(statusChange('1', 'Open', 'Shipped', 'done'))).toBe('resolved');
    expect(resolutionChange(statusChange('2', 'Open', 'Done', 'indeterminate'))).toBe('reopened');
    expect(resolutionChange(statusChange('3', 'In Review', 'Closed'))).toBe('resolved');
    expect(resolutionChange(statusChange('4', 'Done', 'In Progress'))).toBe('reopened');
    expect(resolutionChange(statusChange('5', 'To Do', 'In Progress'))).toBe('none');
  });

  it('treats a resolution change on its own as resolve or reopen', () => {
    const resolution = (items: JiraEvent['changelog']): JiraEvent => ({ eventType: 'avi:jira:updated:issue', issue: { key: 'SHOP-105' }, changelog: items });
    expect(resolutionChange(resolution({ id: '1', items: [{ field: 'resolution', fromString: null, toString: 'Fixed' }] }))).toBe('resolved');
    expect(resolutionChange(resolution({ id: '2', items: [{ field: 'resolution', fromString: 'Fixed', toString: null }] }))).toBe('reopened');
  });

  it('never reads the built-in toString as a Jira value', () => {
    // A changelog item WITHOUT a toString field must not count as "resolution set".
    const item = { field: 'resolution', fromString: 'Fixed' };
    expect(changelogText(item, 'toString')).toBe('');
    expect(resolutionChange({ eventType: 'avi:jira:updated:issue', issue: { key: 'SHOP-105' }, changelog: { id: '9', items: [item] } })).toBe('reopened');
  });

  it('ignores non-update events and unrelated fields', () => {
    expect(resolutionChange(comment('1'))).toBe('none');
    expect(resolutionChange({ eventType: 'avi:jira:updated:issue', changelog: { items: [{ field: 'summary' }] } })).toBe('none');
  });

  it('clears the flag when the issue is reopened, without notifying', async () => {
    const store = await linkedStore();
    const { calls, notify } = recorder();
    await handleIssueEvent(store, statusChange('20', 'In Review', 'Done', 'done'), undefined, notify);
    expect(await handleIssueEvent(store, statusChange('21', 'Done', 'In Progress', 'indeterminate'), undefined, notify)).toBe('recorded');
    const candidate = await new Repository(store).getCandidate('SHOP-105');
    expect(candidate?.resolvedAt).toBeUndefined();
    expect(candidate?.pendingChanges).toBe(2);
    expect(calls).toHaveLength(1);
  });

  it('keeps the resolved flag across later comments', async () => {
    const store = await linkedStore();
    await handleIssueEvent(store, statusChange('20', 'In Review', 'Done', 'done'));
    await handleIssueEvent(store, comment('77'));
    expect((await new Repository(store).getCandidate('SHOP-105'))?.resolvedAt).toBeDefined();
  });

  it('does not downgrade a page that already shows a draft pending review', async () => {
    const store = await linkedStore();
    const repo = new Repository(store);
    await repo.setActiveId('SHOP-105', '65601', 'p1');
    await repo.saveProposal({ proposalId: 'p1', status: 'IN_REVIEW' } as never);
    const { calls, notify } = recorder();
    expect(await handleIssueEvent(store, statusChange('20', 'In Review', 'Done', 'done'), undefined, notify)).toBe('recorded-resolved');
    expect(calls).toHaveLength(0);
  });

  it('records the change even when the page notice fails', async () => {
    const store = await linkedStore();
    const failing = async () => { throw new Error('Confluence down'); };
    expect(await handleIssueEvent(store, statusChange('20', 'In Review', 'Done', 'done'), undefined, failing)).toBe('recorded-resolved');
    expect((await new Repository(store).getCandidate('SHOP-105'))?.resolvedAt).toBeDefined();
  });

  it('does nothing for an unlinked issue', async () => {
    const { calls, notify } = recorder();
    expect(await handleIssueEvent(new MemoryStore(), statusChange('20', 'In Review', 'Done', 'done'), undefined, notify)).toBe('ignored-unlinked');
    expect(calls).toHaveLength(0);
  });
});
