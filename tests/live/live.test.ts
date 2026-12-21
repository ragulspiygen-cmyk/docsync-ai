/**
 * LIVE check: runs DocSync AI's real backend code against a REAL Jira and
 * Confluence site (the demo data from scripts/seed-demo.mjs).
 *
 * It WRITES to the demo Confluence page and adds one Jira comment, so only
 * point it at the synthetic demo issue and page. Storage is in memory here;
 * Forge KVS, the panel UI, Rovo and the trigger need the manual checklist
 * in tests/live/README.md.
 *
 * Run in your own terminal (the token stays in environment variables):
 *   $env:ATLASSIAN_SITE="<site>.atlassian.net"; $env:ATLASSIAN_EMAIL="<email>"
 *   $env:ATLASSIAN_API_TOKEN="<token>"; $env:LIVE_ISSUE="SHOP-1"; $env:LIVE_PAGE_ID="12345"
 *   $env:LIVE_ALLOW_WRITE="yes"; npx vitest run tests/live
 * Without these variables every test is skipped, so `npm test` is unaffected.
 */
import { describe, expect, it } from 'vitest';
import { applyManagedPatch } from '../../src/domain/managedSection';
import { getPage, putPage } from '../../src/services/confluence';
import { createDraft } from '../../src/services/drafting';
import type { HttpResponse, ProductHttp, RequestInitLite } from '../../src/services/http';
import { canEditIssue, loadIssueEvidence } from '../../src/services/jira';
import { linkIssuePage } from '../../src/services/linking';
import { readPageNotice, updatePageNotice } from '../../src/services/pageNotice';
import { approveAndPublish } from '../../src/services/publisher';
import { MemoryStore } from '../../src/storage/kv';
import { Repository } from '../../src/storage/repository';

const env = process.env;
const site = (env.ATLASSIAN_SITE ?? '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const issueKey = env.LIVE_ISSUE ?? '';
const pageId = env.LIVE_PAGE_ID ?? '';
const enabled = Boolean(site && env.ATLASSIAN_EMAIL && env.ATLASSIAN_API_TOKEN && issueKey && pageId && env.LIVE_ALLOW_WRITE === 'yes');

const auth = 'Basic ' + Buffer.from(`${env.ATLASSIAN_EMAIL}:${env.ATLASSIAN_API_TOKEN}`).toString('base64');
const send = (path: string, init?: RequestInitLite) =>
  fetch(`https://${site}${path}`, {
    method: init?.method ?? 'GET',
    headers: { Authorization: auth, Accept: 'application/json', ...(init?.body ? { 'Content-Type': 'application/json' } : {}) },
    body: init?.body,
  }) as unknown as Promise<HttpResponse>;
// Same shape as the app's asUser() adapter, but authenticated with your API token.
const http: ProductHttp = { jira: send, confluence: send };

const repo = new Repository(new MemoryStore());
const config = { allowedSpaceIds: null };
const now = () => new Date();
const deps = { http, repo, config, now, newId: () => crypto.randomUUID() };
const approve = (proposalId: string, acknowledgeNewEvidence = false) =>
  approveAndPublish({ http, repo, config, now }, { proposalId, actor: 'live-check', acknowledgeWarnings: true, acknowledgeNewEvidence });

/** The seed script posts persona comments; find the ones the demo draft cites by their text. */
async function claimsFor() {
  const { catalog } = await loadIssueEvidence(http, issueKey);
  const find = (s: string) => catalog.sources.find((x) => x.kind === 'comment' && x.text.includes(s))?.id;
  const impl = find('Implemented:');
  const qa = find('QA verified');
  expect(impl, 'implementation comment from the seed script').toBeTruthy();
  expect(qa, 'QA comment from the seed script').toBeTruthy();
  return [
    { text: 'POST /v1/payments requires an Idempotency-Key header', sourceIds: [impl!] },
    { text: 'Keys are stored for 24 hours and repeats do not create a second charge', sourceIds: [impl!, qa!] },
  ];
}
const draft = async (newText: string) =>
  createDraft(deps, { issueKey, pageId, decision: 'PROPOSE_UPDATE', reason: 'Live check', targetSection: 'Duplicate request handling', newText, claims: await claimsFor() }, 'manual', 'live-check');

describe.skipIf(!enabled)('DocSync AI on the real site', () => {
  it('1. reads the Jira issue as evidence, hides restricted comments, flags the injection comment', async () => {
    const { issue, catalog } = await loadIssueEvidence(http, issueKey);
    expect(issue.key).toBe(issueKey);
    expect(catalog.sources.length).toBeGreaterThan(3);
    expect(catalog.sources.some((s) => s.flags?.includes('instruction-like-text'))).toBe(true);
    // The seed skips the restricted comment when the role is missing, so only check what exists.
    for (const w of catalog.withheld) expect(catalog.sources.some((s) => s.id === w.id)).toBe(false);
  });

  it('2. reads the Confluence page with its storage body and version', async () => {
    const page = await getPage(http, pageId);
    expect(page.version).toBeGreaterThan(0);
    expect(page.body).toContain('<table>');
  });

  it('3. checks Jira edit permission (mypermissions)', async () => {
    expect(await canEditIssue(http, issueKey)).toBe(true);
  });

  it('4. links the page to the issue', async () => {
    const r = await linkIssuePage({ http, repo, config, now }, issueKey, 'live-check', pageId);
    expect(r.ok, JSON.stringify(r)).toBe(true);
  });

  it('5. saves a validated draft without touching Confluence', async () => {
    const before = (await getPage(http, pageId)).version;
    const d = await draft(`POST /v1/payments requires an Idempotency-Key header.\n\nLive check ${now().toISOString()}.`);
    expect(d.ok, JSON.stringify(d)).toBe(true);
    expect((await getPage(http, pageId)).version).toBe(before);
  });

  it('6. publishes and VERIFIES by read-back (real Confluence keeps the anchor macros)', async () => {
    const id = (await repo.getActiveId(issueKey, pageId))!;
    const r = await approve(id);
    expect(r.outcome, r.message).toBe('VERIFIED');
    const page = await getPage(http, pageId);
    expect(page.body).toContain('<table>'); // content outside the section survived
    expect(page.body.match(/docsync-start-duplicate-request-handling/g)).toHaveLength(1);
  });

  it('7. a second update replaces the same section in place', async () => {
    const d = await draft(`The server stores each key for 24 hours.\n\nLive check ${now().toISOString()}.`);
    if (!d.ok) throw new Error(d.errors.join('; '));
    expect(d.proposal.patchMode).toBe('replace');
    expect((await approve(d.proposal.proposalId)).outcome).toBe('VERIFIED');
    expect((await getPage(http, pageId)).body.match(/docsync-start-duplicate-request-handling/g)).toHaveLength(1);
  });

  it('8. a hand edit after drafting gives CONFLICT and nothing is overwritten', async () => {
    const d = await draft(`Conflict check ${now().toISOString()}.`);
    if (!d.ok) throw new Error(d.errors.join('; '));
    const page = await getPage(http, pageId);
    const marker = `Hand edit ${Date.now()}`;
    await putPage(http, { page, newBody: page.body + `<p>${marker}</p>`, versionMessage: 'DocSync live check: simulated human edit' });
    expect((await approve(d.proposal.proposalId)).outcome).toBe('CONFLICT');
    expect((await getPage(http, pageId)).body).toContain(marker);
  });

  it('9. a new Jira comment after drafting needs acknowledgement before publishing', async () => {
    const d = await draft(`New evidence check ${now().toISOString()}.`);
    if (!d.ok) throw new Error(d.errors.join('; '));
    const body = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'DocSync live check: late comment.' }] }] };
    const res = await send(`/rest/api/3/issue/${issueKey}/comment`, { method: 'POST', body: JSON.stringify({ body }) });
    expect(res.ok).toBe(true);
    const r = await approve(d.proposal.proposalId);
    expect(r.outcome).toBe('NEEDS_ACK');
    expect((await approve(d.proposal.proposalId, true)).outcome).toBe('VERIFIED');
  });

  it('10. sets and clears the Confluence banner notice (page content property)', async () => {
    expect(await updatePageNotice(http, pageId, issueKey, 'ISSUE_RESOLVED')).not.toBe('failed');
    expect((await readPageNotice(http, pageId)).map((n) => n.issueKey)).toContain(issueKey);
    expect(await updatePageNotice(http, pageId, issueKey, null)).not.toBe('failed');
    expect((await readPageNotice(http, pageId)).map((n) => n.issueKey)).not.toContain(issueKey);
  });

  it('11. AI-style text cannot inject markup into the real page', async () => {
    const evil = '<ac:structured-macro ac:name="html"><ac:plain-text-body>x</ac:plain-text-body></ac:structured-macro>';
    expect(applyManagedPatch('', { targetSection: 'S', newText: evil, issueKey, approvedAtIso: now().toISOString() }).ok).toBe(true);
    const d = await draft(evil);
    if (!d.ok) throw new Error(d.errors.join('; '));
    expect((await approve(d.proposal.proposalId)).outcome).toBe('VERIFIED');
    expect((await getPage(http, pageId)).body).not.toContain('ac:name="html"');
  });
}, 60_000);
