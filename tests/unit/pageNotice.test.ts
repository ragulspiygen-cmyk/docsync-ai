/**
 * The Confluence-side "update pending" notice: pure rules plus the REST
 * read-modify-write against the in-memory Confluence fake.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_NOTICE_ENTRIES,
  NOTICE_PROPERTY_KEY,
  applyNoticeChange,
  jiraIssueUrl,
  loadNoticeView,
  noticeStateFor,
  parseNotice,
  readPageNotice,
  updatePageNotice,
  type NoticeEntry,
} from '../../src/services/pageNotice';
import { FakeAtlassian } from '../helpers/fakeAtlassian';

const NOW = () => new Date('2026-12-15T09:00:00.000Z');
const entry = (issueKey: string, state: NoticeEntry['state'] = 'PENDING_REVIEW'): NoticeEntry => ({ issueKey, state, updatedAt: '2026-12-14T00:00:00.000Z' });

describe('notice state for a proposal', () => {
  it('maps every proposal status to the right notice', () => {
    expect(noticeStateFor({ status: 'IN_REVIEW', decision: 'PROPOSE_UPDATE' })).toBe('PENDING_REVIEW');
    expect(noticeStateFor({ status: 'PUBLISHING', decision: 'PROPOSE_UPDATE' })).toBe('PENDING_REVIEW');
    expect(noticeStateFor({ status: 'INFO', decision: 'NEEDS_CONTEXT' })).toBe('NEEDS_CONTEXT');
    expect(noticeStateFor({ status: 'INFO', decision: 'NO_CHANGE' })).toBeNull();
    expect(noticeStateFor({ status: 'CONFLICT', decision: 'PROPOSE_UPDATE' })).toBe('NEEDS_RERUN');
    expect(noticeStateFor({ status: 'STALE', decision: 'PROPOSE_UPDATE' })).toBe('NEEDS_RERUN');
    for (const status of ['VERIFIED', 'PUBLISHED_UNVERIFIED', 'REJECTED', 'SUPERSEDED'] as const) {
      expect(noticeStateFor({ status, decision: 'PROPOSE_UPDATE' })).toBeNull();
    }
  });
});

describe('parsing a stored notice (untrusted: page editors can change it)', () => {
  it('keeps only valid issue keys and known states, de-duplicated', () => {
    const parsed = parseNotice({
      entries: [
        entry('SHOP-105'),
        { issueKey: '<script>alert(1)</script>', state: 'PENDING_REVIEW', updatedAt: 'x' },
        { issueKey: 'SHOP-7', state: 'PUBLISH_NOW', updatedAt: 'x' },
        { issueKey: 'SHOP-105', state: 'NEEDS_RERUN', updatedAt: 'x' },
        'not an object',
        entry('PAY-2', 'ISSUE_RESOLVED'),
      ],
    });
    expect(parsed.map((e) => [e.issueKey, e.state])).toEqual([
      ['SHOP-105', 'PENDING_REVIEW'],
      ['PAY-2', 'ISSUE_RESOLVED'],
    ]);
  });

  it('returns nothing for malformed values', () => {
    expect(parseNotice(undefined)).toEqual([]);
    expect(parseNotice('text')).toEqual([]);
    expect(parseNotice({ entries: 'nope' })).toEqual([]);
  });

  it('caps the number of entries shown', () => {
    const many = Array.from({ length: 25 }, (_, i) => entry(`SHOP-${i + 1}`));
    expect(parseNotice({ entries: many })).toHaveLength(MAX_NOTICE_ENTRIES);
  });
});

describe('applying a notice change', () => {
  const iso = NOW().toISOString();

  it('adds a new issue at the front and keeps the others', () => {
    const next = applyNoticeChange([entry('PAY-2')], 'SHOP-105', 'ISSUE_RESOLVED', iso);
    expect(next.map((e) => e.issueKey)).toEqual(['SHOP-105', 'PAY-2']);
    expect(next[0]).toEqual({ issueKey: 'SHOP-105', state: 'ISSUE_RESOLVED', updatedAt: iso });
  });

  it('changes the state of an issue already listed', () => {
    const next = applyNoticeChange([entry('PAY-2'), entry('SHOP-105', 'ISSUE_RESOLVED')], 'SHOP-105', 'PENDING_REVIEW', iso);
    expect(next.map((e) => [e.issueKey, e.state])).toEqual([['SHOP-105', 'PENDING_REVIEW'], ['PAY-2', 'PENDING_REVIEW']]);
  });

  it('is a no-op when the issue is already in that state', () => {
    const entries = [entry('PAY-2'), entry('SHOP-105')];
    expect(applyNoticeChange(entries, 'SHOP-105', 'PENDING_REVIEW', iso)).toBe(entries);
  });

  it('clears only the given issue', () => {
    expect(applyNoticeChange([entry('PAY-2'), entry('SHOP-105')], 'SHOP-105', null, iso)).toEqual([entry('PAY-2')]);
  });
});

describe('Jira link for the banner', () => {
  it('builds the issue URL from the Confluence base', () => {
    expect(jiraIssueUrl('https://one-atlas.atlassian.net/wiki', 'SHOP-105')).toBe('https://one-atlas.atlassian.net/browse/SHOP-105');
  });
  it('refuses non-https bases, bad keys and garbage', () => {
    expect(jiraIssueUrl('http://evil.example/wiki', 'SHOP-105')).toBeNull();
    expect(jiraIssueUrl('javascript:alert(1)', 'SHOP-105')).toBeNull();
    expect(jiraIssueUrl('https://site.atlassian.net/wiki', 'shop-105/../x')).toBeNull();
    expect(jiraIssueUrl(undefined, 'SHOP-105')).toBeNull();
  });
});

describe('updating the notice on a Confluence page', () => {
  it('creates, updates and finally deletes the property, without touching the page', async () => {
    const fake = new FakeAtlassian();
    const versionBefore = fake.page.version;

    expect(await updatePageNotice(fake, '65601', 'SHOP-105', 'ISSUE_RESOLVED', NOW)).toBe('updated');
    expect(fake.notice()?.entries.map((e) => e.state)).toEqual(['ISSUE_RESOLVED']);
    expect(fake.propertyWrites.map((c) => c.method)).toEqual(['POST']);

    expect(await updatePageNotice(fake, '65601', 'SHOP-105', 'PENDING_REVIEW', NOW)).toBe('updated');
    expect(fake.properties.get(NOTICE_PROPERTY_KEY)?.version).toBe(2);

    expect(await updatePageNotice(fake, '65601', 'SHOP-105', null, NOW)).toBe('updated');
    expect(fake.properties.has(NOTICE_PROPERTY_KEY)).toBe(false);
    expect(fake.propertyWrites.map((c) => c.method)).toEqual(['POST', 'PUT', 'DELETE']);

    // Content properties never create a page version and never count as page writes.
    expect(fake.page.version).toBe(versionBefore);
    expect(fake.puts).toHaveLength(0);
  });

  it('skips the write when nothing changes', async () => {
    const fake = new FakeAtlassian();
    expect(await updatePageNotice(fake, '65601', 'SHOP-105', null, NOW)).toBe('unchanged');
    await updatePageNotice(fake, '65601', 'SHOP-105', 'PENDING_REVIEW', NOW);
    expect(await updatePageNotice(fake, '65601', 'SHOP-105', 'PENDING_REVIEW', NOW)).toBe('unchanged');
    expect(fake.propertyWrites).toHaveLength(1);
  });

  it('keeps other issues on the same page', async () => {
    const fake = new FakeAtlassian();
    await updatePageNotice(fake, '65601', 'PAY-2', 'PENDING_REVIEW', NOW);
    await updatePageNotice(fake, '65601', 'SHOP-105', 'ISSUE_RESOLVED', NOW);
    await updatePageNotice(fake, '65601', 'SHOP-105', null, NOW);
    expect(fake.notice()?.entries.map((e) => e.issueKey)).toEqual(['PAY-2']);
  });

  it('retries once after a concurrent writer causes a version conflict', async () => {
    const fake = new FakeAtlassian();
    await updatePageNotice(fake, '65601', 'PAY-2', 'PENDING_REVIEW', NOW);
    fake.fail({ product: 'confluence', method: 'PUT', match: /\/properties\//, status: 409 });
    expect(await updatePageNotice(fake, '65601', 'SHOP-105', 'PENDING_REVIEW', NOW)).toBe('updated');
    expect(fake.notice()?.entries.map((e) => e.issueKey)).toEqual(['SHOP-105', 'PAY-2']);
  });

  it('reports failure instead of throwing when the user cannot edit the page', async () => {
    const fake = new FakeAtlassian();
    fake.forbiddenPropertyWrites = true;
    expect(await updatePageNotice(fake, '65601', 'SHOP-105', 'PENDING_REVIEW', NOW)).toBe('failed');
  });

  it('reports failure for invalid IDs without calling Confluence', async () => {
    const fake = new FakeAtlassian();
    expect(await updatePageNotice(fake, '65601/../1', 'SHOP-105', 'PENDING_REVIEW', NOW)).toBe('failed');
    expect(await updatePageNotice(fake, '65601', 'bad key', 'PENDING_REVIEW', NOW)).toBe('failed');
    expect(fake.calls).toHaveLength(0);
  });
});

describe('banner view', () => {
  it('returns validated notices with Jira links, ignoring tampered entries', async () => {
    const fake = new FakeAtlassian();
    await updatePageNotice(fake, '65601', 'SHOP-105', 'PENDING_REVIEW', NOW);
    const stored = fake.properties.get(NOTICE_PROPERTY_KEY)!;
    stored.value = { entries: [...(stored.value as { entries: unknown[] }).entries, { issueKey: 'Click here!', state: 'PENDING_REVIEW', updatedAt: 'x' }] };

    const views = await loadNoticeView(fake, '65601');
    expect(views).toEqual([
      { issueKey: 'SHOP-105', state: 'PENDING_REVIEW', updatedAt: NOW().toISOString(), issueUrl: 'https://example.atlassian.net/browse/SHOP-105' },
    ]);
  });

  it('is empty for a page without a notice', async () => {
    expect(await readPageNotice(new FakeAtlassian(), '65601')).toEqual([]);
  });

  it('fails when the viewer cannot see the page', async () => {
    const fake = new FakeAtlassian();
    fake.forbiddenPage = true;
    await expect(loadNoticeView(fake, '65601')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
