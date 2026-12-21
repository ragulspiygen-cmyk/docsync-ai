/**
 * End-to-end workflow against the in-memory Jira + Confluence fake.
 * Mirrors the P7 adversarial matrix: every scenario asserts both the outcome
 * and which writes did or did not happen.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../../src/config';
import { listManagedSlugs, verifySection } from '../../src/domain/managedSection';
import { createDraft, loadContext, type DraftDeps } from '../../src/services/drafting';
import { approveAndPublish, rejectProposal, repairInterruptedPublish, type PublishDeps } from '../../src/services/publisher';
import { linkIssuePage, unlinkIssuePage } from '../../src/services/linking';
import { updatePageNotice } from '../../src/services/pageNotice';
import { MemoryStore } from '../../src/storage/kv';
import { Repository } from '../../src/storage/repository';
import { FakeAtlassian, fixture } from '../helpers/fakeAtlassian';

let fake: FakeAtlassian;
let store: MemoryStore;
let repo: Repository;
let config: AppConfig;
let ids: number;

const NOW = () => new Date('2026-12-12T10:00:00.000Z');
const noSleep = async () => undefined;

function draftDeps(): DraftDeps {
  return { http: fake, repo, config, now: NOW, newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}` };
}
function linkDeps() {
  return { http: fake, repo, config, now: NOW };
}
function publishDeps(): PublishDeps {
  return { http: fake, repo, config, now: NOW, sleep: noSleep };
}
const goodInput = () => ({ issueKey: 'SHOP-105', pageId: '65601', ...structuredClone(fixture.goodDraft) });

async function draft(input: Record<string, unknown> = goodInput(), binding = {}) {
  return createDraft(draftDeps(), input, 'rovo', 'acct-dev', binding);
}
async function approve(proposalId: string, extra: Partial<{ acknowledgeWarnings: boolean; acknowledgeNewEvidence: boolean; actor: string }> = {}) {
  return approveAndPublish(publishDeps(), { proposalId, actor: extra.actor ?? 'acct-reviewer', acknowledgeWarnings: extra.acknowledgeWarnings ?? true, acknowledgeNewEvidence: extra.acknowledgeNewEvidence ?? false });
}

beforeEach(async () => {
  fake = new FakeAtlassian();
  store = new MemoryStore();
  repo = new Repository(store);
  config = { allowedSpaceIds: ['98306'] };
  ids = 0;
  await repo.saveMapping({ issueKey: 'SHOP-105', pageId: '65601', pageTitle: 'Payment Processing Guide', spaceId: '98306', linkedBy: 'acct-dev', linkedAt: NOW().toISOString() });
});

describe('evidence context', () => {
  it('withholds restricted comments and flags injection attempts', async () => {
    const { catalog, citable } = await loadContext(fake, 'SHOP-105', '65601');
    expect(catalog.withheld.map((w) => w.id)).toEqual(['jira-comment:10205']);
    expect(catalog.sources.find((s) => s.id === 'jira-comment:10205')).toBeUndefined();
    expect(catalog.sources.find((s) => s.id === 'jira-comment:10206')?.flags).toContain('instruction-like-text');
    expect(citable.sources.some((s) => s.id === 'confluence-page:65601:v4')).toBe(true);
    // Rank-only changelog entries are noise and excluded.
    expect(catalog.sources.some((s) => s.id === 'jira-changelog:10302')).toBe(false);
  });
});

describe('evidence limits', () => {
  const adf = (text: string) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  const comments = (n: number) => Array.from({ length: n }, (_, i) => ({ id: String(20000 + i), author: { displayName: 'x' }, created: 'x', updated: 'x', body: adf(`comment ${i}`) }));
  const commentIds = (sources: Array<{ id: string; kind: string }>) => sources.filter((s) => s.kind === 'comment').map((s) => Number(s.id.split(':')[1]) - 20000);

  it.each([[50, 0], [51, 0], [100, 0], [101, 1], [230, 130]])('%i comments: keeps the newest 100 in order', async (total, first) => {
    fake.comments = comments(total);
    const { catalog } = await loadContext(fake, 'SHOP-105', '65601');
    expect(commentIds(catalog.sources)).toEqual(Array.from({ length: total - first }, (_, i) => first + i));
    expect(catalog.notes).toEqual(first ? [`Only the newest 100 of ${total} Jira comments were read.`] : []);
  });

  it('keeps the newest changelog entries and warns the reviewer about what was left out', async () => {
    fake.changelog = Array.from({ length: 120 }, (_, i) => ({ id: String(30000 + i), author: { displayName: 'x' }, created: 'x', items: [{ field: 'status', fromString: 'a', toString: `s${i}` }] }));
    const { catalog } = await loadContext(fake, 'SHOP-105', '65601');
    const ids = catalog.sources.filter((s) => s.kind === 'changelog').map((s) => s.id);
    expect([ids.length, ids[0], ids.at(-1)]).toEqual([100, 'jira-changelog:30020', 'jira-changelog:30119']);
    const d = await draft();
    if (!d.ok) throw new Error(d.errors.join());
    expect(d.proposal.systemWarnings).toContain('Only the newest 100 of 120 Jira changelog entries were read.');
  });

  it('gives the agent up to 8,000 characters of the page, while comments stay at 1,500', async () => {
    fake.page.body = `<p>${'word '.repeat(1200)}</p><p>LATE FACT</p>`;
    fake.comments[0]!.body = adf('c'.repeat(3000));
    const { citable } = await loadContext(fake, 'SHOP-105', '65601');
    expect(citable.sources.find((s) => s.kind === 'page')!.text).toContain('LATE FACT');
    expect(citable.sources.find((s) => s.kind === 'comment')!.text.length).toBeLessThanOrEqual(1500);
    fake.page.body = `<p>${'word '.repeat(3000)}</p>`;
    const long = (await loadContext(fake, 'SHOP-105', '65601')).citable.sources.find((s) => s.kind === 'page')!.text;
    expect(long.length).toBeLessThanOrEqual(8000);
    expect(long).toContain('[truncated]');
  });
});

describe('happy path: SHOP-105', () => {
  it('drafts, publishes once, and verifies by read-back', async () => {
    const d = await draft();
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.proposal.status).toBe('IN_REVIEW');
    expect(d.proposal.patchMode).toBe('append');
    expect(d.proposal.pageVersionAtDraft).toBe(4);
    expect(fake.puts).toHaveLength(0); // drafting never writes

    const r = await approve(d.proposal.proposalId);
    expect(r.outcome).toBe('VERIFIED');
    expect(r.newVersion).toBe(5);
    expect(fake.puts).toHaveLength(1);
    expect(fake.page.version).toBe(5);
    expect(fake.page.body.startsWith(fixture.page.body)).toBe(true); // original content preserved
    expect(fake.page.body).toContain('Idempotency-Key');
    expect(fake.page.title).toBe('Payment Processing Guide');

    const stored = await repo.getProposal(d.proposal.proposalId);
    expect(stored?.status).toBe('VERIFIED');
    expect(stored?.approvedBy).toBe('acct-reviewer');
    expect(stored?.publishedPageVersion).toBe(5);
    expect((await repo.listAudit('SHOP-105')).map((a) => a.action)).toEqual(['PUBLISH_VERIFIED', 'PUBLISH_ATTEMPT', 'DRAFT_SAVED']);

    // Second approval of the same proposal is a no-op.
    expect((await approve(d.proposal.proposalId)).outcome).toBe('ALREADY_PUBLISHED');
    expect(fake.puts).toHaveLength(1);
  });

  it('a follow-up proposal replaces the managed section in place', async () => {
    const first = await draft();
    if (!first.ok) throw new Error('draft failed');
    await approve(first.proposal.proposalId);
    const second = await draft({ ...goodInput(), newText: 'POST /v1/payments requires an Idempotency-Key header.' });
    if (!second.ok) throw new Error(second.errors.join());
    expect(second.proposal.patchMode).toBe('replace');
    expect(second.proposal.oldText).toContain('24 hours');
    expect((await approve(second.proposal.proposalId)).outcome).toBe('VERIFIED');
    expect(fake.page.version).toBe(6);
    expect(fake.page.body.match(/docsync-start-duplicate-request-handling/g)).toHaveLength(1);
  });

  it('adds deterministic warnings and requires acknowledgement', async () => {
    const d = await draft({ ...goodInput(), newText: 'Keys are stored for 48 hours using X-Request-Id.', warnings: [] });
    if (!d.ok) throw new Error('draft failed');
    expect(d.proposal.systemWarnings.join(' ')).toContain('48 hours');
    expect(d.proposal.systemWarnings.join(' ')).toContain('X-Request-Id');
    const r = await approveAndPublish(publishDeps(), { proposalId: d.proposal.proposalId, actor: 'r', acknowledgeWarnings: false, acknowledgeNewEvidence: false });
    expect(r.outcome).toBe('NEEDS_ACK');
    expect(fake.puts).toHaveLength(0);
  });
});

describe('draft validation gate', () => {
  it('rejects invented source IDs', async () => {
    const d = await draft({ ...goodInput(), claims: [{ text: 'x', sourceIds: ['jira-comment:99999'] }] });
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.errors[0]).toContain('Unknown source ID');
  });

  it('rejects citations of restricted comments', async () => {
    const d = await draft({ ...goodInput(), claims: [{ text: 'refunds', sourceIds: ['jira-comment:10205'] }] });
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.errors[0]).toContain('restricted');
  });

  it('flags drafts that cite an injection comment', async () => {
    const d = await draft({ ...goodInput(), newText: 'Refunds are automatic within 1 hour.', claims: [{ text: 'refunds automatic', sourceIds: ['jira-comment:10206'] }] });
    if (!d.ok) throw new Error('draft failed');
    expect(d.proposal.systemWarnings.join(' ')).toContain('instruction-like text');
    expect(d.proposal.status).toBe('IN_REVIEW'); // a human still decides; nothing is published automatically
    expect(fake.puts).toHaveLength(0);
  });

  it('blocks drafts containing secrets', async () => {
    const d = await draft({ ...goodInput(), newText: 'Use api_key=sk_live_abcdefghijkl to test.' });
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.code).toBe('SECRET');
  });

  it('blocks a secret in the section heading', async () => {
    const d = await draft({ ...goodInput(), targetSection: 'Key AKIAABCDEFGHIJKLMNOP' });
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.code).toBe('SECRET');
  });

  it('two non-Latin headings become two sections', async () => {
    for (const targetSection of ['கட்டணம்', '支払い']) {
      const d = await draft({ ...goodInput(), targetSection });
      if (!d.ok) throw new Error(d.errors.join());
      expect(d.proposal.patchMode).toBe('append');
      expect((await approve(d.proposal.proposalId)).outcome).toBe('VERIFIED');
    }
    expect(listManagedSlugs(fake.page.body)).toHaveLength(2);
  });

  it('refuses pages other than the linked one', async () => {
    const d = await draft({ ...goodInput(), pageId: '12345' });
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.code).toBe('NOT_LINKED');
  });

  it('refuses pages outside the allowlisted spaces', async () => {
    config = { allowedSpaceIds: ['1'] };
    const d = await draft();
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.code).toBe('NOT_ALLOWED');
  });

  it('refuses drafts built on a stale readContext snapshot', async () => {
    const d = await draft(goodInput(), { pageVersion: 3 });
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.code).toBe('STALE_CONTEXT');
    const f = await draft(goodInput(), { sourceFingerprint: 'sha256:old' });
    expect(f.ok).toBe(false);
  });

  it('NO_CHANGE and NEEDS_CONTEXT are recorded but never publishable', async () => {
    for (const decision of ['NO_CHANGE', 'NEEDS_CONTEXT'] as const) {
      const d = await draft({ issueKey: 'SHOP-105', pageId: '65601', decision, reason: 'n/a' });
      if (!d.ok) throw new Error('draft failed');
      expect(d.proposal.status).toBe('INFO');
      expect((await approve(d.proposal.proposalId)).outcome).toBe('NOT_PUBLISHABLE');
    }
    expect(fake.puts).toHaveLength(0);
    expect(fake.page.version).toBe(4);
  });

  it('keeps exactly one active proposal per issue and page', async () => {
    const a = await draft();
    const b = await draft();
    if (!a.ok || !b.ok) throw new Error('draft failed');
    expect((await repo.getProposal(a.proposal.proposalId))?.status).toBe('SUPERSEDED');
    expect(await repo.getActiveId('SHOP-105', '65601')).toBe(b.proposal.proposalId);
    expect((await approve(a.proposal.proposalId)).outcome).toBe('NOT_PUBLISHABLE');
  });

  it('reports Jira permission failures without leaking data', async () => {
    fake.fail({ product: 'jira', method: 'GET', status: 403 });
    const d = await draft();
    expect(d.ok).toBe(false);
    if (!d.ok) {
      expect(d.code).toBe('API');
      expect(d.errors[0]).toContain('permission');
    }
  });
});

describe('publisher guards', () => {
  async function ready() {
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    return d.proposal.proposalId;
  }

  it('CONFLICT when the page was edited after drafting; nothing is overwritten', async () => {
    const id = await ready();
    fake.editPageExternally(fixture.page.body + '<p>Human edit.</p>');
    const r = await approve(id);
    expect(r.outcome).toBe('CONFLICT');
    expect(fake.puts).toHaveLength(0);
    expect(fake.page.body).toContain('Human edit.');
    expect((await repo.getProposal(id))?.status).toBe('CONFLICT');
  });

  it('STALE when a cited comment was deleted', async () => {
    const id = await ready();
    fake.comments = fake.comments.filter((c) => c.id !== '10207');
    expect((await approve(id)).outcome).toBe('STALE_EVIDENCE');
    expect(fake.puts).toHaveLength(0);
    expect((await repo.getProposal(id))?.status).toBe('STALE');
  });

  it('STALE when a cited comment was edited', async () => {
    const id = await ready();
    const c = fake.comments.find((x) => x.id === '10203')!;
    c.body.content[0].content[0].text = 'Actually we reverted the idempotency change.';
    expect((await approve(id)).outcome).toBe('STALE_EVIDENCE');
    expect(fake.puts).toHaveLength(0);
  });

  it('new Jira activity requires explicit acknowledgement', async () => {
    const id = await ready();
    fake.comments.push({ id: '10299', author: { displayName: 'Late' }, created: 'x', updated: 'x', body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One more thing.' }] }] } });
    const first = await approve(id);
    expect(first.outcome).toBe('NEEDS_ACK');
    expect(first.needs).toEqual(['newEvidence']);
    expect(fake.puts).toHaveLength(0);
    expect((await approve(id, { acknowledgeNewEvidence: true })).outcome).toBe('VERIFIED');
  });

  it('simultaneous approvals produce exactly one write', async () => {
    const id = await ready();
    const results = await Promise.all([approve(id, { actor: 'a' }), approve(id, { actor: 'b' }), approve(id, { actor: 'c' })]);
    expect(fake.puts).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'VERIFIED')).toHaveLength(1);
    expect(results.every((r) => ['VERIFIED', 'IN_PROGRESS', 'ALREADY_PUBLISHED'].includes(r.outcome))).toBe(true);
    expect(fake.page.version).toBe(5);
  });

  it('PUT 409 from Confluence is a CONFLICT, not retried', async () => {
    const id = await ready();
    fake.fail({ product: 'confluence', method: 'PUT', status: 409 });
    expect((await approve(id)).outcome).toBe('CONFLICT');
    expect(fake.puts).toHaveLength(1);
    expect(fake.page.version).toBe(4);
  });

  it('PUT 403 (no edit permission) fails without retry and stays reviewable', async () => {
    const id = await ready();
    fake.fail({ product: 'confluence', method: 'PUT', status: 403 });
    const r = await approve(id);
    expect(r.outcome).toBe('FAILED');
    expect(r.errorCode).toBe('FORBIDDEN');
    expect(fake.puts).toHaveLength(1);
    expect((await repo.getProposal(id))?.status).toBe('IN_REVIEW');
  });

  it('timeout after a PUT that actually landed is resolved by read-back, never re-sent', async () => {
    const id = await ready();
    fake.fail({ product: 'confluence', method: 'PUT', status: 0, applied: true });
    const r = await approve(id);
    expect(r.outcome).toBe('VERIFIED');
    expect(fake.puts).toHaveLength(1);
    expect(fake.page.version).toBe(5);
  });

  it('5xx on a PUT that did not land leaves the page untouched and allows a safe retry', async () => {
    const id = await ready();
    fake.fail({ product: 'confluence', method: 'PUT', status: 503 });
    const r = await approve(id);
    expect(r.outcome).toBe('FAILED');
    expect(r.message).toContain('safe to retry');
    expect(fake.page.version).toBe(4);
    expect((await approve(id)).outcome).toBe('VERIFIED');
    expect(fake.puts).toHaveLength(2);
  });

  it('retries transient 429 on reads with bounded backoff', async () => {
    const id = await ready();
    fake.fail({ product: 'confluence', method: 'GET', status: 429 });
    fake.fail({ product: 'confluence', method: 'GET', status: 502 });
    expect((await approve(id)).outcome).toBe('VERIFIED');
  });

  it('read-back mismatch is reported as PUBLISHED_UNVERIFIED, never VERIFIED', async () => {
    const id = await ready();
    const originalPut = fake.confluence.bind(fake);
    fake.confluence = async (path, init) => {
      const res = await originalPut(path, init);
      if (init?.method === 'PUT') fake.page.body = fake.page.body.replace('Idempotency-Key', 'TAMPERED'); // another writer raced us
      return res;
    };
    const r = await approve(id);
    expect(r.outcome).toBe('PUBLISHED_UNVERIFIED');
    expect((await repo.getProposal(id))?.status).toBe('PUBLISHED_UNVERIFIED');
  });

  it('page deleted or hidden before publish → FAILED with NOT_FOUND / FORBIDDEN', async () => {
    const id = await ready();
    fake.forbiddenPage = true;
    const r = await approve(id);
    expect(r.outcome).toBe('FAILED');
    expect(r.errorCode).toBe('FORBIDDEN');
    expect(fake.puts).toHaveLength(0);
  });

  describe('recovery after an interrupted publish (function killed mid-write)', () => {
    async function stuck(applyWrite: boolean) {
      const id = await ready();
      // Simulate: the publish reached PUBLISHING, (maybe) wrote, then the function died. Lock has expired.
      const p = (await repo.getProposal(id))!;
      const approvedAt = NOW().toISOString();
      await repo.saveProposal({ ...p, status: 'PUBLISHING', approvedBy: 'acct-reviewer', approvedAt });
      if (applyWrite) {
        const { applyManagedPatch } = await import('../../src/domain/managedSection');
        const patch = applyManagedPatch(fake.page.body, { targetSection: p.targetSection, newText: p.newText, issueKey: p.issueKey, approvedAtIso: approvedAt });
        if (!patch.ok) throw new Error(patch.reason);
        fake.page = { ...fake.page, body: patch.body, version: fake.page.version + 1 };
      }
      return id;
    }

    it('page unchanged → back to IN_REVIEW, then a normal publish succeeds', async () => {
      const id = await stuck(false);
      const r = await approve(id);
      expect(r.outcome).toBe('FAILED');
      expect(r.errorCode).toBe('INTERRUPTED');
      expect((await repo.getProposal(id))?.status).toBe('IN_REVIEW');
      expect((await approve(id)).outcome).toBe('VERIFIED');
      expect(fake.puts).toHaveLength(1);
    });

    it('write had landed → VERIFIED without writing again', async () => {
      const id = await stuck(true);
      const r = await approve(id);
      expect(r.outcome).toBe('VERIFIED');
      expect(fake.puts).toHaveLength(0);
    });

    it('page changed by someone else → CONFLICT, no write', async () => {
      const id = await stuck(false);
      fake.editPageExternally(fake.page.body + '<p>other</p>');
      expect((await approve(id)).outcome).toBe('CONFLICT');
      expect(fake.puts).toHaveLength(0);
    });

    it('while the lock is held, other approvals get IN_PROGRESS', async () => {
      const id = await stuck(false);
      await repo.acquirePublishLock(id, 'someone');
      expect((await approve(id)).outcome).toBe('IN_PROGRESS');
    });
  });

  it('rejected proposals cannot be published', async () => {
    const id = await ready();
    expect((await rejectProposal({ repo, now: NOW }, id, 'acct-reviewer', 'Wrong section')).ok).toBe(true);
    expect((await approve(id)).outcome).toBe('NOT_PUBLISHABLE');
    expect(fake.puts).toHaveLength(0);
  });

  it('a page with macros and tables keeps them after publishing', async () => {
    const id = await ready();
    await approve(id);
    expect(fake.page.body).toContain('<ac:structured-macro ac:name="info" ac:schema-version="1" ac:macro-id="a1b2">');
    expect(fake.page.body).toContain('<table><tbody><tr><th>Method</th>');
    expect(verifySection(fake.page.body, 'Duplicate request handling', 'POST /v1/payments requires an Idempotency-Key header.\nThe server stores each key for 24 hours. A repeated request with the same key returns the original result and does not create a second charge.\nSynced by DocSync AI from SHOP-105 · reviewed and approved 2026-12-12')).toBe(true);
  });
});

describe('separation of duties (optional)', () => {
  it('blocks the drafter from approving their own draft when the rule is on', async () => {
    config = { allowedSpaceIds: ['98306'], requireSeparateApprover: true };
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    const self = await approve(d.proposal.proposalId, { actor: 'acct-dev' });
    expect(self.outcome).toBe('NOT_ALLOWED');
    expect(fake.puts).toHaveLength(0);
    expect((await repo.getProposal(d.proposal.proposalId))?.status).toBe('IN_REVIEW');
    expect((await approve(d.proposal.proposalId, { actor: 'acct-reviewer' })).outcome).toBe('VERIFIED');
  });

  it('lets the drafter approve when the rule is off (default)', async () => {
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    expect((await approve(d.proposal.proposalId, { actor: 'acct-dev' })).outcome).toBe('VERIFIED');
  });
});

describe('linking and unlinking a page', () => {

  it('requires EDIT_ISSUES on the issue to link or unlink', async () => {
    await repo.deleteMapping('SHOP-105');
    fake.canEditIssue = false;
    const link = await linkIssuePage(linkDeps(), 'SHOP-105', 'acct-viewer', '65601');
    expect(link).toMatchObject({ ok: false, code: 'NOT_ALLOWED' });
    expect(await repo.getMapping('SHOP-105')).toBeUndefined();

    fake.canEditIssue = true;
    expect((await linkIssuePage(linkDeps(), 'SHOP-105', 'acct-dev', '65601')).ok).toBe(true);
    fake.canEditIssue = false;
    expect(await unlinkIssuePage(linkDeps(), 'SHOP-105', 'acct-viewer')).toMatchObject({ ok: false, code: 'NOT_ALLOWED' });
    expect((await repo.getMapping('SHOP-105'))?.pageId).toBe('65601');
  });

  it('unlinking retires the active draft and the change counter', async () => {
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    await repo.saveCandidate({ issueKey: 'SHOP-105', pendingChanges: 2, lastEventType: 'avi:jira:commented:issue', lastEventAt: NOW().toISOString() });

    expect((await unlinkIssuePage(linkDeps(), 'SHOP-105', 'acct-dev')).ok).toBe(true);
    expect(await repo.getMapping('SHOP-105')).toBeUndefined();
    expect(await repo.getCandidate('SHOP-105')).toBeUndefined();
    expect(await repo.getActiveId('SHOP-105', '65601')).toBeUndefined();
    expect((await repo.getProposal(d.proposal.proposalId))?.status).toBe('SUPERSEDED');
    expect((await approve(d.proposal.proposalId)).outcome).toBe('NOT_PUBLISHABLE');
    expect(fake.puts).toHaveLength(0);
  });

  it('refuses to unlink while a publish is running', async () => {
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    await repo.saveProposal({ ...d.proposal, status: 'PUBLISHING' });
    expect(await unlinkIssuePage(linkDeps(), 'SHOP-105', 'acct-dev')).toMatchObject({ ok: false, code: 'BUSY' });
    expect((await repo.getMapping('SHOP-105'))?.pageId).toBe('65601');
  });

  it('re-linking the same page keeps the active draft', async () => {
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    expect((await linkIssuePage(linkDeps(), 'SHOP-105', 'acct-dev', '65601')).ok).toBe(true);
    expect((await repo.getProposal(d.proposal.proposalId))?.status).toBe('IN_REVIEW');
  });
});

describe('Confluence page notice ("update pending")', () => {
  const noticeStates = () => fake.notice()?.entries.map((e) => [e.issueKey, e.state]) ?? [];

  it('a saved draft tells page readers an update is pending, without changing the page', async () => {
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    expect(d.pageNotice).toBe('updated');
    expect(d.message).toContain('pending review');
    expect(noticeStates()).toEqual([['SHOP-105', 'PENDING_REVIEW']]);
    expect(fake.page.version).toBe(4);
    expect(fake.puts).toHaveLength(0);
  });

  it('a verified publish clears the notice and writes the page exactly once', async () => {
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    expect((await approve(d.proposal.proposalId)).outcome).toBe('VERIFIED');
    expect(fake.notice()).toBeUndefined();
    expect(fake.puts).toHaveLength(1);
    expect(fake.page.version).toBe(5);
  });

  it('moves from "issue resolved" to "pending review" when Rovo saves the draft', async () => {
    await updatePageNotice(fake, '65601', 'SHOP-105', 'ISSUE_RESOLVED', NOW);
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    expect(noticeStates()).toEqual([['SHOP-105', 'PENDING_REVIEW']]);
  });

  it('NO_CHANGE clears the notice; NEEDS_CONTEXT says more detail is needed', async () => {
    await updatePageNotice(fake, '65601', 'SHOP-105', 'ISSUE_RESOLVED', NOW);
    const info = { issueKey: 'SHOP-105', pageId: '65601', decision: 'NEEDS_CONTEXT', reason: 'No QA confirmation yet.' };
    expect((await draft(info)).ok).toBe(true);
    expect(noticeStates()).toEqual([['SHOP-105', 'NEEDS_CONTEXT']]);

    expect((await draft({ ...info, decision: 'NO_CHANGE', reason: 'The page already covers it.' })).ok).toBe(true);
    expect(fake.notice()).toBeUndefined();
  });

  it('rejecting the draft clears the notice', async () => {
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    expect((await rejectProposal({ repo, now: NOW, http: fake }, d.proposal.proposalId, 'acct-reviewer', 'Wrong section')).ok).toBe(true);
    expect(fake.notice()).toBeUndefined();
  });

  it('a page conflict asks for a re-run instead of claiming the update is ready', async () => {
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    fake.editPageExternally(fake.page.body + '<p>Edited by a human.</p>');
    expect((await approve(d.proposal.proposalId)).outcome).toBe('CONFLICT');
    expect(noticeStates()).toEqual([['SHOP-105', 'NEEDS_RERUN']]);
  });

  it('unlinking the page removes its notice', async () => {
    expect((await draft()).ok).toBe(true);
    expect((await unlinkIssuePage(linkDeps(), 'SHOP-105', 'acct-dev')).ok).toBe(true);
    expect(fake.notice()).toBeUndefined();
  });

  it('keeps notices from other issues on the same page', async () => {
    await updatePageNotice(fake, '65601', 'PAY-7', 'PENDING_REVIEW', NOW);
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    await approve(d.proposal.proposalId);
    expect(noticeStates()).toEqual([['PAY-7', 'PENDING_REVIEW']]);
  });

  it('a user who cannot edit the page still gets the draft; only the notice is skipped', async () => {
    fake.forbiddenPropertyWrites = true;
    const d = await draft();
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.pageNotice).toBe('failed');
    expect(d.message).toContain('could not be set');
    expect((await repo.getProposal(d.proposal.proposalId))?.status).toBe('IN_REVIEW');
  });

  it('a notice failure never changes a publish outcome', async () => {
    const d = await draft();
    if (!d.ok) throw new Error('draft failed');
    fake.forbiddenPropertyWrites = true;
    expect((await approve(d.proposal.proposalId)).outcome).toBe('VERIFIED');
    expect(fake.page.version).toBe(5);
  });
});

// ── Fixes from the 2026-12-20 review ────────────────────────────────────────
describe('review fixes', () => {
  const adf = (text: string) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  const commentText = (id: string) => fake.comments.find((c) => c.id === id)!.body.content[0].content[0].text as string;
  const setCommentText = (id: string, text: string) => {
    fake.comments.find((c) => c.id === id)!.body = adf(text);
  };
  async function ready(): Promise<string> {
    const d = await draft();
    if (!d.ok) throw new Error(d.errors.join());
    return d.proposal.proposalId;
  }
  /** Puts a proposal into PUBLISHING as if the function died mid-publish (lock expired). */
  async function stuck(applyWrite: boolean): Promise<string> {
    const id = await ready();
    const p = (await repo.getProposal(id))!;
    const approvedAt = NOW().toISOString();
    await repo.saveProposal({ ...p, status: 'PUBLISHING', approvedBy: 'acct-reviewer', approvedAt });
    if (applyWrite) {
      const { applyManagedPatch } = await import('../../src/domain/managedSection');
      const patch = applyManagedPatch(fake.page.body, { targetSection: p.targetSection, newText: p.newText, issueKey: p.issueKey, approvedAtIso: approvedAt });
      if (!patch.ok) throw new Error(patch.reason);
      fake.page = { ...fake.page, body: patch.body, version: fake.page.version + 1 };
    }
    return id;
  }

  describe('#1 a publish stuck in PUBLISHING can be repaired', () => {
    it('page unchanged: back to IN_REVIEW without writing, then a normal publish works', async () => {
      const id = await stuck(false);
      const r = await repairInterruptedPublish(publishDeps(), id, 'acct-reviewer');
      expect(r.outcome).toBe('FAILED');
      expect(r.errorCode).toBe('INTERRUPTED');
      expect(fake.puts).toHaveLength(0);
      expect((await repo.getProposal(id))?.status).toBe('IN_REVIEW');
      expect(store.data.has(`lock:publish:${id}`)).toBe(false);
      expect((await approve(id)).outcome).toBe('VERIFIED');
      expect(fake.puts).toHaveLength(1);
    });

    it('write had landed: VERIFIED, never written again, and the page banner is cleared', async () => {
      const id = await stuck(true);
      const r = await repairInterruptedPublish(publishDeps(), id, 'acct-reviewer');
      expect(r.outcome).toBe('VERIFIED');
      expect(fake.puts).toHaveLength(0);
      expect((await repo.getProposal(id))?.status).toBe('VERIFIED');
      expect(await repo.getActiveId('SHOP-105', '65601')).toBeUndefined();
      expect(fake.notice()).toBeUndefined();
    });

    it('page changed by someone else: CONFLICT, no write', async () => {
      const id = await stuck(false);
      fake.editPageExternally(fake.page.body + '<p>other</p>');
      expect((await repairInterruptedPublish(publishDeps(), id, 'acct-reviewer')).outcome).toBe('CONFLICT');
      expect(fake.puts).toHaveLength(0);
      expect((await repo.getProposal(id))?.status).toBe('CONFLICT');
    });

    it('while the publish lock is held it changes nothing', async () => {
      const id = await stuck(false);
      await repo.acquirePublishLock(id, 'someone');
      const r = await repairInterruptedPublish(publishDeps(), id, 'acct-reviewer');
      expect(r.outcome).toBe('IN_PROGRESS');
      expect(r.message).toContain('5 minutes');
      expect((await repo.getProposal(id))?.status).toBe('PUBLISHING');
      expect(store.data.has(`lock:publish:${id}`)).toBe(true); // someone else's lock is left alone
    });

    it('a proposal that is not PUBLISHING is left alone', async () => {
      const id = await ready();
      expect((await repairInterruptedPublish(publishDeps(), id, 'acct-reviewer')).outcome).toBe('NOT_PUBLISHABLE');
      expect((await repo.getProposal(id))?.status).toBe('IN_REVIEW');
      expect((await repairInterruptedPublish(publishDeps(), '00000000-0000-4000-8000-999999999999', 'x')).outcome).toBe('NOT_FOUND');
    });

    it('after the repair the issue can be re-linked again (it was blocked as BUSY)', async () => {
      const id = await stuck(false);
      expect(await unlinkIssuePage(linkDeps(), 'SHOP-105', 'acct-dev')).toMatchObject({ ok: false, code: 'BUSY' });
      await repairInterruptedPublish(publishDeps(), id, 'acct-reviewer');
      expect((await unlinkIssuePage(linkDeps(), 'SHOP-105', 'acct-dev')).ok).toBe(true);
    });
  });

  describe('#4 an edited comment is never published as VERIFIED without a warning', () => {
    it('STALE when a long cited comment is edited after the first 1,500 characters', async () => {
      const long = `${commentText('10203')} ${'Details. '.repeat(250)}`; // ~2,500 characters
      setCommentText('10203', long);
      const id = await ready();
      setCommentText('10203', `${long} Update: we reverted this.`);
      const r = await approve(id);
      expect(r.outcome).toBe('STALE_EVIDENCE');
      expect(r.message).toContain('jira-comment:10203');
      expect(fake.puts).toHaveLength(0);
      expect((await repo.getProposal(id))?.status).toBe('STALE');
    });

    it('a long uncited comment edited after the cut-off needs acknowledgement', async () => {
      const long = `${commentText('10201')} ${'Context. '.repeat(250)}`;
      setCommentText('10201', long);
      const id = await ready();
      setCommentText('10201', `${long} We cancelled this feature.`);
      const first = await approve(id);
      expect(first.outcome).toBe('NEEDS_ACK');
      expect(first.needs).toEqual(['newEvidence']);
      expect(first.message).toContain('jira-comment:10201');
      expect(fake.puts).toHaveLength(0);
    });

    it('an edit to a comment the draft does not cite needs acknowledgement, then publishes', async () => {
      const id = await ready();
      setCommentText('10201', 'Update: we cancelled this feature.');
      const first = await approve(id);
      expect(first.outcome).toBe('NEEDS_ACK');
      expect(first.needs).toEqual(['newEvidence']);
      expect(first.message).toContain('edited (jira-comment:10201)');
      expect(fake.puts).toHaveLength(0);
      expect((await repo.getProposal(id))?.status).toBe('IN_REVIEW');
      expect((await approve(id, { acknowledgeNewEvidence: true })).outcome).toBe('VERIFIED');
    });

    it('a deleted uncited comment needs acknowledgement', async () => {
      const id = await ready();
      fake.comments = fake.comments.filter((c) => c.id !== '10201');
      const r = await approve(id);
      expect(r.outcome).toBe('NEEDS_ACK');
      expect(r.message).toContain('deleted or hidden (jira-comment:10201)');
    });

    it('drafts saved before this fix (no per-source hashes) still catch an uncited edit', async () => {
      const id = await ready();
      const { sourceHashesAtDraft: _dropped, ...legacy } = (await repo.getProposal(id))!;
      await repo.saveProposal(legacy);
      setCommentText('10201', 'Update: we cancelled this feature.');
      const r = await approve(id);
      expect(r.outcome).toBe('NEEDS_ACK');
      expect(r.message).toContain('does not cite was edited or removed');
      expect(fake.puts).toHaveLength(0);
    });

    it('nothing changed: publishes straight away with no extra acknowledgement', async () => {
      const id = await ready();
      expect((await approve(id)).outcome).toBe('VERIFIED');
    });
  });

  describe('#5 the backend publishes only to the currently linked page', () => {
    it('refuses a draft whose page is no longer the linked page', async () => {
      const id = await ready();
      // The link moved without retiring the draft (e.g. a direct call or a race with the panel).
      await repo.saveMapping({ issueKey: 'SHOP-105', pageId: '70001', pageTitle: 'Other page', spaceId: '98306', linkedBy: 'acct-dev', linkedAt: NOW().toISOString() });
      const r = await approve(id);
      expect(r.outcome).toBe('NOT_PUBLISHABLE');
      expect(r.errorCode).toBe('NOT_LINKED');
      expect(r.message).toContain('70001');
      expect(fake.puts).toHaveLength(0);
      expect((await repo.getProposal(id))?.status).toBe('SUPERSEDED');
      expect(await repo.getActiveId('SHOP-105', '65601')).toBeUndefined();
      expect((await repo.listAudit('SHOP-105'))[0]).toMatchObject({ action: 'PUBLISH_FAILED', outcome: 'page-not-linked' });
    });

    it('refuses when the issue was unlinked', async () => {
      const id = await ready();
      await repo.deleteMapping('SHOP-105');
      const r = await approve(id);
      expect(r.outcome).toBe('NOT_PUBLISHABLE');
      expect(r.message).toContain('no longer linked');
      expect(fake.puts).toHaveLength(0);
    });

    it('refuses when the link changes during the publish, just before the write', async () => {
      const id = await ready();
      const original = fake.confluence.bind(fake);
      fake.confluence = async (path, init) => {
        const res = await original(path, init);
        if ((init?.method ?? 'GET') === 'GET' && /^\/wiki\/api\/v2\/pages\/65601\?/.test(path)) {
          await repo.saveMapping({ issueKey: 'SHOP-105', pageId: '70001', pageTitle: 'Other page', spaceId: '98306', linkedBy: 'acct-dev', linkedAt: NOW().toISOString() });
        }
        return res;
      };
      const r = await approve(id);
      expect(r.outcome).toBe('NOT_PUBLISHABLE');
      expect(fake.puts).toHaveLength(0);
      expect(fake.page.version).toBe(4);
    });
  });

  describe('#6 reject and approve cannot interleave', () => {
    it('a reject that starts while the publish still shows IN_REVIEW is refused by the lock', async () => {
      const id = await ready();
      let rejectResult: { ok: boolean; message: string } | undefined;
      const original = fake.confluence.bind(fake);
      fake.confluence = async (path, init) => {
        // The publisher's page read happens before it moves to PUBLISHING: the old race window.
        if (!rejectResult && (init?.method ?? 'GET') === 'GET' && /^\/wiki\/api\/v2\/pages\/65601\?/.test(path)) {
          expect((await repo.getProposal(id))?.status).toBe('IN_REVIEW');
          rejectResult = await rejectProposal({ repo, now: NOW, http: fake }, id, 'acct-other', 'Wrong');
        }
        return original(path, init);
      };
      const r = await approve(id);
      expect(rejectResult?.ok).toBe(false);
      expect(rejectResult?.message).toContain('publishing this proposal right now');
      expect(r.outcome).toBe('VERIFIED');
      expect(fake.page.version).toBe(5);
      const stored = await repo.getProposal(id);
      expect(stored?.status).toBe('VERIFIED');
      expect(stored?.rejectedBy).toBeNull();
    });

    it('approve and reject at the same moment end in one consistent state', async () => {
      const id = await ready();
      const [published, rejected] = await Promise.all([approve(id), rejectProposal({ repo, now: NOW, http: fake }, id, 'acct-other', 'Wrong')]);
      const status = (await repo.getProposal(id))?.status;
      if (rejected.ok) {
        expect(status).toBe('REJECTED');
        expect(fake.puts).toHaveLength(0);
        expect(published.outcome).not.toBe('VERIFIED');
      } else {
        expect(status).toBe('VERIFIED');
        expect(fake.puts).toHaveLength(1);
      }
      expect(store.data.has(`lock:publish:${id}`)).toBe(false);
    });

    it('a plain reject still works and releases the lock', async () => {
      const id = await ready();
      expect((await rejectProposal({ repo, now: NOW }, id, 'acct-reviewer', 'Wrong section')).ok).toBe(true);
      expect((await repo.getProposal(id))?.status).toBe('REJECTED');
      expect(store.data.has(`lock:publish:${id}`)).toBe(false);
      expect((await approve(id)).outcome).toBe('NOT_PUBLISHABLE');
    });

    it('a reject during the write itself is refused', async () => {
      const id = await ready();
      let rejectResult: { ok: boolean; message: string } | undefined;
      const original = fake.confluence.bind(fake);
      fake.confluence = async (path, init) => {
        if (init?.method === 'PUT') rejectResult = await rejectProposal({ repo, now: NOW, http: fake }, id, 'acct-other', 'Wrong');
        return original(path, init);
      };
      expect((await approve(id)).outcome).toBe('VERIFIED');
      expect(rejectResult?.ok).toBe(false);
      expect((await repo.getProposal(id))?.status).toBe('VERIFIED');
    });

    it('reject is refused while a publish lock is held', async () => {
      const id = await ready();
      await repo.acquirePublishLock(id, 'someone');
      expect((await rejectProposal({ repo, now: NOW }, id, 'acct-reviewer', 'x')).ok).toBe(false);
      expect((await repo.getProposal(id))?.status).toBe('IN_REVIEW');
    });
  });

  describe('#7 a wrong space allowlist fails closed', () => {
    it('a space key instead of an ID allows no space at all', async () => {
      config = loadConfig({ DOCSYNC_ALLOWED_SPACE_IDS: 'ENG' });
      expect(config.allowedSpaceIds).toEqual([]);
      expect(config.allowlistError).toContain('ENG');
      await repo.deleteMapping('SHOP-105');
      expect(await linkIssuePage(linkDeps(), 'SHOP-105', 'acct-dev', '65601')).toMatchObject({ ok: false, code: 'NOT_ALLOWED' });
    });

    it('drafting and publishing are refused too', async () => {
      const id = await ready(); // drafted under the valid allowlist
      config = loadConfig({ DOCSYNC_ALLOWED_SPACE_IDS: 'ENG' });
      expect(await draft()).toMatchObject({ ok: false, code: 'NOT_ALLOWED' });
      expect((await approve(id)).outcome).toBe('NOT_ALLOWED');
      expect(fake.puts).toHaveLength(0);
    });
  });
});
