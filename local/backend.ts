/**
 * Everything the local test page can ask for. The app code (resolvers, Rovo
 * actions, Jira trigger) is the real one; only Forge itself is replaced.
 */
import { currentSectionText, listManagedSlugs } from '../src/domain/managedSection';
import { handler, onIssueChange, readContext, saveDraft } from '../src/index';
import { getPage, putPage } from '../src/services/confluence';
import { userHttp } from '../src/services/forgeHttp';
import { readPageNotice, updatePageNotice } from '../src/services/pageNotice';
import { Repository } from '../src/storage/repository';
import { issueKey, pageId, real, send, site } from './forge-api';
import { store } from './forge-kvs';

type Json = Record<string, any>;
const http = userHttp();
const repo = new Repository(store);
const page = () => getPage(http, pageId);

export const info = { real, site, issueKey, pageId };

const context = { accountId: 'local-tester', extension: { issue: { key: issueKey }, content: { id: pageId } } };
export async function invoke(key: string, payload: Json = {}) {
  if (key === 'approveAndPublish') await remember();
  return (handler as unknown as (r: Json) => Promise<Json>)({ key, payload, context });
}

// ── What the Confluence side looks like now ─────────────────────────────────
export async function viewPage() {
  const p = await page();
  const sections = listManagedSlugs(p.body).map((slug) => {
    const s = currentSectionText(p.body, slug);
    return { slug, text: 'text' in s ? s.text : s.error };
  });
  return { title: p.title, version: p.version, url: p.webUrl, sections };
}

// ── Actions that normally happen outside the panel ──────────────────────────
let original: string | null = null;
/** Remembers the page as it was before the first change, so it can be put back. */
const remember = async () => {
  original ??= (await page()).body;
};
let events = 0;
const eventId = () => `local-${Date.now()}-${++events}`;

/**
 * Rovo's AI runs only inside Atlassian. This fixed script takes its place: it
 * uses the app's two real Rovo actions the way the agent does.
 */
async function rovo(change: Json = {}): Promise<Json> {
  const ctx = (await readContext({ issueKey })) as Json;
  if (!ctx.ok) return ctx;
  const cite = (text: string) => ctx.sources.filter((s: Json) => s.kind === 'comment' && s.text.includes(text)).map((s: Json) => s.id);
  const implemented = cite('Implemented:');
  const draft = implemented.length
    ? {
        decision: 'PROPOSE_UPDATE',
        reason: 'The issue added server-side idempotency and the page does not describe it.',
        targetSection: 'Duplicate request handling',
        newText:
          'POST /v1/payments requires an Idempotency-Key header.\n\n' +
          'The server stores each key for 24 hours. A repeated request with the same key returns the original result.',
        claims: JSON.stringify([{ text: 'Payments require an Idempotency-Key header, stored for 24 hours', sourceIds: [...implemented, ...cite('QA verified')] }]),
        warnings: 'Confirm that this applies to every API version.',
      }
    : { decision: 'NEEDS_CONTEXT', reason: 'No comment on this issue says what was implemented.' };
  return saveDraft({ issueKey, pageId, ...ctx.binding, ...draft, ...change });
}

async function resolve() {
  if (!(await repo.getMapping(issueKey))) throw new Error('Link the page in the panel first.');
  await remember();
  await onIssueChange({
    eventType: 'avi:jira:updated:issue',
    issue: { id: issueKey, key: issueKey, fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } },
    changelog: { id: eventId(), items: [{ field: 'status', fromString: 'In Progress', ['toString' as string]: 'Done' }] },
  });
  return 'The app was told that the issue is done.';
}

async function comment() {
  const body = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Local test page: one more comment.' }] }] };
  const res = await send('jira', `/rest/api/3/issue/${issueKey}/comment`, { method: 'POST', body: JSON.stringify({ body }) });
  if (!res.ok) throw new Error(`Jira refused the comment (HTTP ${res.status}).`);
  await onIssueChange({ eventType: 'avi:jira:commented:issue', issue: { id: issueKey, key: issueKey }, comment: { id: eventId() } });
  return 'A comment was added to the Jira issue.';
}

async function edit() {
  await remember();
  const p = await page();
  await putPage(http, { page: p, newBody: `${p.body}<p>Edited by hand (${new Date().toISOString()})</p>`, versionMessage: 'DocSync local test page: simulated hand edit' });
  return 'Someone else edited the page.';
}

async function restore() {
  const p = await page();
  if (original !== null && p.body !== original) await putPage(http, { page: p, newBody: original, versionMessage: 'DocSync local test page: restore' });
  original = null;
  if ((await updatePageNotice(http, pageId, issueKey, null)) === 'failed') throw new Error('The page text is back, but its banner could not be cleared.');
  store.data.clear();
  return 'The page text is back to how it was. Links and drafts in this test page are cleared.';
}

export const tools: Record<string, () => Promise<string>> = {
  async rovo() {
    await remember();
    const r = await rovo();
    if (!r.ok) throw new Error(r.error ?? r.errors.join(' '));
    return 'Draft saved. It appears in the panel within 5 seconds.';
  },
  resolve,
  comment,
  edit,
  restore,
};

// ── Automatic checks ────────────────────────────────────────────────────────
function expect(ok: unknown, problem: string): asserts ok {
  if (!ok) throw new Error(problem);
}
const notice = async () => (await readPageNotice(http, pageId)).find((n) => n.issueKey === issueKey)?.state ?? 'none';
const slugCount = async () => listManagedSlugs((await page()).body).length;
async function newDraft(change?: Json): Promise<string> {
  const r = await rovo(change);
  expect(r.ok, `The draft was refused: ${r.error ?? r.errors?.join(' ')}`);
  expect(r.decision === 'PROPOSE_UPDATE', 'The issue has no "Implemented:" comment. Use an issue made by scripts/seed-demo.mjs.');
  return r.proposalId;
}
const publish = (proposalId: string, acknowledgeNewEvidence = false, acknowledgeWarnings = true) =>
  invoke('approveAndPublish', { proposalId, acknowledgeWarnings, acknowledgeNewEvidence });
async function publishOk(proposalId: string, acknowledgeNewEvidence = false) {
  const r = await publish(proposalId, acknowledgeNewEvidence);
  expect(r.outcome === 'VERIFIED', `Expected VERIFIED, got ${r.outcome ?? 'an error'}: ${r.message ?? r.error}`);
}
async function expectOutcome(result: Promise<Json>, outcome: string) {
  const r = await result;
  expect(r.outcome === outcome, `Expected ${outcome}, got ${r.outcome ?? 'an error'}: ${r.message ?? r.error}`);
}
async function expectNotice(state: string) {
  const now = await notice();
  expect(now === state, `Expected the page notice ${state}, got ${now}.`);
}

const checks: Array<[name: string, run: () => Promise<string>]> = [
  ['Link the Jira issue to the page', async () => {
    const r = await invoke('linkPage', { pageRef: pageId });
    expect(r.ok, r.error);
    const s = await invoke('getPanelState');
    expect(s.ok && s.page, s.error ?? s.pageError ?? 'The page could not be read.');
    return `${issueKey} is linked to "${s.page.title}" v${s.page.version}`;
  }],
  ['Issue marked done: the page shows a banner', async () => {
    await resolve();
    await expectNotice('ISSUE_RESOLVED');
    return 'Readers are told that the page is being checked';
  }],
  ['Bad drafts are blocked', async () => {
    const secret = await rovo({ targetSection: 'Key AKIAABCDEFGHIJKLMNOP' });
    expect(secret.code === 'SECRET', 'A secret in the heading was not refused.');
    const invented = await rovo({ claims: '[{"text":"x","sourceIds":["jira-comment:1"]}]' });
    expect(!invented.ok && invented.code === 'VALIDATION', 'A made-up source was not refused.');
    return 'A secret and a made-up source were both refused';
  }],
  ['A draft does not change the page', async () => {
    const before = (await page()).version;
    await newDraft();
    expect((await page()).version === before, 'Saving a draft changed the page.');
    await expectNotice('PENDING_REVIEW');
    return 'The draft waits for review and the banner says so';
  }],
  ['Warnings must be accepted first', async () => {
    await expectOutcome(publish(await newDraft(), false, false), 'NEEDS_ACK');
    return 'Publishing stopped until the reviewer confirms';
  }],
  ['Publish and verify', async () => {
    const before = (await page()).version;
    await publishOk(await newDraft());
    const after = (await page()).version;
    expect(after === before + 1, `The page went from v${before} to v${after}.`);
    await expectNotice('none');
    return `Page v${before} is now v${after}, and the banner is gone`;
  }],
  ['A second update replaces the same section', async () => {
    const before = await slugCount();
    await publishOk(await newDraft({ newText: 'POST /v1/payments requires an Idempotency-Key header.' }));
    expect((await slugCount()) === before, 'A second section was added.');
    return 'No duplicate section';
  }],
  ['A hand edit is never overwritten', async () => {
    const id = await newDraft();
    await edit();
    const edited = (await page()).body;
    await expectOutcome(publish(id), 'CONFLICT');
    expect((await page()).body === edited, 'The hand edit was changed.');
    return 'Publishing stopped and the hand edit is still there';
  }],
  ['A new Jira comment must be confirmed', async () => {
    const id = await newDraft();
    await comment();
    await expectOutcome(publish(id), 'NEEDS_ACK');
    await publishOk(id, true);
    return 'Publishing waited until the reviewer confirmed';
  }],
  ['Tamil and Japanese headings stay separate', async () => {
    const headings = ['கட்டணம்', '支払い'];
    const before = await slugCount();
    for (const targetSection of headings) await publishOk(await newDraft({ targetSection }));
    const added = (await slugCount()) - before;
    expect(added === headings.length, `Expected 2 new sections, got ${added}.`);
    return 'Two headings, two sections';
  }],
  ['Reject a draft', async () => {
    const id = await newDraft();
    const before = (await page()).version;
    const r = await invoke('rejectProposal', { proposalId: id, reason: 'Local check' });
    expect(r.ok, r.message ?? r.error);
    await expectOutcome(publish(id), 'NOT_PUBLISHABLE');
    expect((await page()).version === before, 'Rejecting changed the page.');
    return 'The page is unchanged and the draft can no longer be published';
  }],
  ['Repair a stuck publish', async () => {
    const id = await newDraft();
    await repo.saveProposal({ ...(await repo.getProposal(id))!, status: 'PUBLISHING' });
    const r = await invoke('repairPublish', { proposalId: id });
    const status = (await repo.getProposal(id))!.status;
    expect(status === 'IN_REVIEW', `The draft is ${status}: ${r.message ?? r.error}`);
    return 'The draft can be approved again';
  }],
  ['History is recorded', async () => {
    const actions = new Set<string>((await repo.listAudit(issueKey)).map((a) => a.action));
    const missing = ['PAGE_LINKED', 'DRAFT_SAVED', 'PUBLISH_VERIFIED', 'PUBLISH_CONFLICT', 'PROPOSAL_REJECTED'].filter((a) => !actions.has(a));
    expect(missing.length === 0, `Missing from the history: ${missing.join(', ')}`);
    return 'Link, draft, publish, conflict and reject are all listed';
  }],
];

export const checkNames = checks.map(([name]) => name);

export async function check(index: number) {
  try {
    if (index === 0) {
      await remember();
      store.data.clear();
    }
    return { ok: true, detail: await checks[index]![1]() };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
}
