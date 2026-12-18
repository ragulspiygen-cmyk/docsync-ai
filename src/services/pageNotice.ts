/**
 * The Confluence-side notice: "a documentation update from SHOP-105 is pending".
 *
 * Why a content property and not Forge storage: Forge documents that KVS data
 * stored for one Atlassian app is not readable from another. The notice is
 * written from Jira (trigger, panel, Rovo actions) and read from Confluence
 * (the page banner), so it lives on the page itself as a content property.
 * Writing a content property does not create a page version, so it never
 * interferes with the version-pinned publish in publisher.ts.
 *
 * Anyone who can edit the page can also edit its properties, so everything
 * read back from the property is treated as untrusted and re-validated:
 * only well-formed issue keys and known states are ever shown.
 *
 * Every update is best-effort. A failed notice update is logged and reported,
 * but never blocks drafting, publishing or the trigger.
 */
import { z } from 'zod';
import type { Proposal } from '../domain/schemas';
import { ISSUE_KEY_RE, isIssueKey, isPageId } from '../lib/ids';
import { getPage } from './confluence';
import { ApiError, ensureOk, guardNetwork, type ProductHttp } from './http';

export const NOTICE_PROPERTY_KEY = 'docsync-ai-notice';
export const MAX_NOTICE_ENTRIES = 10;

export const NoticeStateSchema = z.enum([
  'ISSUE_RESOLVED', // the issue moved to Done; nobody has drafted yet
  'PENDING_REVIEW', // a draft is waiting for approval in Jira
  'NEEDS_CONTEXT', // the analysis needs more information in Jira
  'NEEDS_RERUN', // the draft went stale or conflicted; it must be redone
]);
export type NoticeState = z.infer<typeof NoticeStateSchema>;

const NoticeEntrySchema = z.object({
  issueKey: z.string().regex(ISSUE_KEY_RE),
  state: NoticeStateSchema,
  updatedAt: z.string().max(40),
});
export type NoticeEntry = z.infer<typeof NoticeEntrySchema>;

export type NoticeUpdate = 'updated' | 'unchanged' | 'failed';

/** Which notice a proposal implies. null means nothing is pending for this issue. */
export function noticeStateFor(proposal: Pick<Proposal, 'status' | 'decision'>): NoticeState | null {
  switch (proposal.status) {
    case 'IN_REVIEW':
    case 'PUBLISHING':
      return 'PENDING_REVIEW';
    case 'INFO':
      return proposal.decision === 'NEEDS_CONTEXT' ? 'NEEDS_CONTEXT' : null;
    case 'CONFLICT':
    case 'STALE':
      return 'NEEDS_RERUN';
    default:
      // VERIFIED, PUBLISHED_UNVERIFIED, REJECTED, SUPERSEDED: nothing pending.
      return null;
  }
}

/** Parses a stored property value, keeping only valid entries (newest first, de-duplicated). */
export function parseNotice(value: unknown): NoticeEntry[] {
  const raw = (value as { entries?: unknown } | null | undefined)?.entries;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const entries: NoticeEntry[] = [];
  for (const item of raw) {
    const parsed = NoticeEntrySchema.safeParse(item);
    if (!parsed.success || seen.has(parsed.data.issueKey)) continue;
    seen.add(parsed.data.issueKey);
    entries.push(parsed.data);
    if (entries.length === MAX_NOTICE_ENTRIES) break;
  }
  return entries;
}

/**
 * Pure: the entry list after setting (or clearing, with null) one issue's state.
 * An issue already in that state keeps its place, so repeating a change is a no-op.
 */
export function applyNoticeChange(entries: NoticeEntry[], issueKey: string, state: NoticeState | null, nowIso: string): NoticeEntry[] {
  if (state !== null && entries.some((e) => e.issueKey === issueKey && e.state === state)) return entries;
  const others = entries.filter((e) => e.issueKey !== issueKey);
  if (state === null) return others;
  return [{ issueKey, state, updatedAt: nowIso }, ...others].slice(0, MAX_NOTICE_ENTRIES);
}

function sameEntries(a: NoticeEntry[], b: NoticeEntry[]): boolean {
  return a.length === b.length && a.every((e, i) => e.issueKey === b[i]?.issueKey && e.state === b[i]?.state);
}

interface RawProperty {
  id: string;
  key: string;
  value: unknown;
  version?: { number?: number };
}

const propertiesPath = (pageId: string) => `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/properties`;

async function readProperty(http: ProductHttp, pageId: string): Promise<RawProperty | null> {
  const res = await guardNetwork('confluence', () => http.confluence(`${propertiesPath(pageId)}?key=${encodeURIComponent(NOTICE_PROPERTY_KEY)}`));
  await ensureOk(res, 'confluence', 'Read DocSync page notice');
  const json = (await res.json()) as { results?: RawProperty[] };
  return json.results?.find((p) => p.key === NOTICE_PROPERTY_KEY) ?? null;
}

/** Reads the pending notices on a page, as the calling user. Throws ApiError on failure. */
export async function readPageNotice(http: ProductHttp, pageId: string): Promise<NoticeEntry[]> {
  if (!isPageId(pageId)) throw new Error('Invalid Confluence page ID');
  const property = await readProperty(http, pageId);
  return property ? parseNotice(property.value) : [];
}

async function writeOnce(http: ProductHttp, pageId: string, issueKey: string, state: NoticeState | null, nowIso: string): Promise<'updated' | 'unchanged'> {
  const property = await readProperty(http, pageId);
  const current = property ? parseNotice(property.value) : [];
  const next = applyNoticeChange(current, issueKey, state, nowIso);
  // Same issues in the same states: skip the write (timestamps alone do not matter).
  if (property && sameEntries(current, next)) return 'unchanged';
  if (!property && next.length === 0) return 'unchanged';

  const value = { entries: next };
  let res;
  if (!property) {
    res = await guardNetwork('confluence', () =>
      http.confluence(propertiesPath(pageId), { method: 'POST', body: JSON.stringify({ key: NOTICE_PROPERTY_KEY, value }) }),
    );
  } else if (next.length === 0) {
    res = await guardNetwork('confluence', () =>
      http.confluence(`${propertiesPath(pageId)}/${encodeURIComponent(property.id)}`, { method: 'DELETE' }),
    );
  } else {
    const body = { key: NOTICE_PROPERTY_KEY, value, version: { number: (property.version?.number ?? 1) + 1, message: `DocSync AI: ${issueKey}` } };
    res = await guardNetwork('confluence', () =>
      http.confluence(`${propertiesPath(pageId)}/${encodeURIComponent(property.id)}`, { method: 'PUT', body: JSON.stringify(body) }),
    );
  }
  await ensureOk(res, 'confluence', 'Update DocSync page notice');
  return 'updated';
}

/**
 * Sets (or clears, with null) one issue's notice on a page. Read-modify-write
 * with the property version; a concurrent writer causes one fresh retry.
 * Never throws: returns 'failed' and logs the error class instead.
 */
export async function updatePageNotice(
  http: ProductHttp,
  pageId: string,
  issueKey: string,
  state: NoticeState | null,
  now: () => Date = () => new Date(),
): Promise<NoticeUpdate> {
  if (!isPageId(pageId) || !isIssueKey(issueKey)) return 'failed';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await writeOnce(http, pageId, issueKey, state, now().toISOString());
    } catch (err) {
      // 409: someone else changed the property first (or created it); re-read and retry once.
      if (err instanceof ApiError && err.code === 'CONFLICT' && attempt === 1) continue;
      const code = err instanceof ApiError ? err.code : 'UNEXPECTED';
      console.warn(`[docsync] page notice for ${issueKey} on page ${pageId} not updated (${code})`);
      return 'failed';
    }
  }
  return 'failed';
}

/** Brings the page notice in line with a proposal's current status. */
export function syncNoticeForProposal(http: ProductHttp, proposal: Pick<Proposal, 'pageId' | 'issueKey' | 'status' | 'decision'>, now?: () => Date): Promise<NoticeUpdate> {
  return updatePageNotice(http, proposal.pageId, proposal.issueKey, noticeStateFor(proposal), now);
}

/** What the Confluence banner shows. Built only from validated values. */
export interface NoticeView {
  issueKey: string;
  state: NoticeState;
  updatedAt: string;
  issueUrl: string | null;
}

/** "https://site.atlassian.net/wiki" → "https://site.atlassian.net/browse/SHOP-105". */
export function jiraIssueUrl(confluenceBase: string | undefined, issueKey: string): string | null {
  if (!confluenceBase || !isIssueKey(issueKey)) return null;
  try {
    const url = new URL(confluenceBase);
    if (url.protocol !== 'https:') return null;
    return `${url.origin}/browse/${issueKey}`;
  } catch {
    return null;
  }
}

/**
 * Banner data for one page, read as the viewing user. Reading the page first
 * proves the viewer can see it (Confluence enforces that), and gives the site
 * URL for the Jira links.
 */
export async function loadNoticeView(http: ProductHttp, pageId: string): Promise<NoticeView[]> {
  const [page, entries] = await Promise.all([getPage(http, pageId), readPageNotice(http, pageId)]);
  return entries.map((e) => ({ ...e, issueUrl: jiraIssueUrl(page.siteBase ?? undefined, e.issueKey) }));
}
