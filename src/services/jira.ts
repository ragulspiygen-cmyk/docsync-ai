/**
 * Jira reads (REST v3). Everything here runs with the caller's ProductHttp,
 * which in production is asUser(), so Jira enforces issue and comment security.
 */
import { adfToText } from '../lib/adf';
import { isIssueKey } from '../lib/ids';
import { buildCatalog, type EvidenceCatalog, type EvidenceSource, type WithheldSource } from '../domain/evidence';
import { looksLikeInjection } from '../domain/guards';
import { ensureOk, guardNetwork, withReadRetry, type ProductHttp } from './http';

export interface JiraIssueSummary {
  key: string;
  id: string;
  summary: string;
  status: string;
  statusCategory: string;
  issueType: string;
  resolution: string | null;
  updated: string;
}

interface RawIssue {
  id: string;
  key: string;
  fields: {
    summary?: string;
    status?: { name?: string; statusCategory?: { name?: string; key?: string } };
    issuetype?: { name?: string };
    resolution?: { name?: string } | null;
    description?: unknown;
    updated?: string;
  };
}

interface RawComment {
  id: string;
  author?: { displayName?: string; accountId?: string };
  body?: unknown;
  created?: string;
  updated?: string;
  visibility?: { type?: string; value?: string };
  jsdPublic?: boolean;
}

interface RawChangelog {
  id: string;
  author?: { displayName?: string };
  created?: string;
  items?: Array<{ field?: string; fromString?: string | null; toString?: string | null }>;
}

const MAX_COMMENTS = 100;
const MAX_CHANGELOG = 100;
const PAGE_SIZE = 50;
const RELEVANT_CHANGELOG_FIELDS = new Set(['status', 'resolution', 'summary', 'description', 'fix version', 'fixversions', 'labels', 'priority']);

function requireIssueKey(issueKey: string): void {
  if (!isIssueKey(issueKey)) throw new Error('Invalid Jira issue key');
}

async function getJson<T>(http: ProductHttp, path: string, what: string): Promise<T> {
  return withReadRetry(async () => {
    const res = await guardNetwork('jira', () => http.jira(path));
    await ensureOk(res, 'jira', what);
    return (await res.json()) as T;
  });
}

async function fetchRawIssue(http: ProductHttp, issueKey: string): Promise<RawIssue> {
  requireIssueKey(issueKey);
  return getJson<RawIssue>(
    http,
    `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=summary,status,issuetype,resolution,description,updated`,
    'Read Jira issue',
  );
}

function toSummary(raw: RawIssue): JiraIssueSummary {
  return {
    key: raw.key,
    id: raw.id,
    summary: raw.fields.summary ?? '',
    status: raw.fields.status?.name ?? 'Unknown',
    statusCategory: raw.fields.status?.statusCategory?.key ?? 'unknown',
    issueType: raw.fields.issuetype?.name ?? '',
    resolution: raw.fields.resolution?.name ?? null,
    updated: raw.fields.updated ?? '',
  };
}

export async function getIssueSummary(http: ProductHttp, issueKey: string): Promise<JiraIssueSummary> {
  return toSummary(await fetchRawIssue(http, issueKey));
}

/**
 * True when the calling user holds Jira's EDIT_ISSUES permission on this issue.
 * Linking or unlinking a page changes what DocSync AI drafts and publishes for
 * the issue, so viewers who cannot edit the issue must not be able to do it.
 * GET /rest/api/3/mypermissions needs read:jira-work, which the app already has.
 */
export async function canEditIssue(http: ProductHttp, issueKey: string): Promise<boolean> {
  requireIssueKey(issueKey);
  const res = await getJson<{ permissions?: Record<string, { havePermission?: boolean }> }>(
    http,
    `/rest/api/3/mypermissions?issueKey=${encodeURIComponent(issueKey)}&permissions=EDIT_ISSUES`,
    'Check Jira permissions',
  );
  return res.permissions?.EDIT_ISSUES?.havePermission === true;
}

async function fetchComments(http: ProductHttp, issueKey: string): Promise<RawComment[]> {
  const all: RawComment[] = [];
  for (let startAt = 0; startAt < MAX_COMMENTS; startAt += PAGE_SIZE) {
    const page = await getJson<{ comments?: RawComment[]; total?: number }>(
      http,
      `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment?orderBy=created&startAt=${startAt}&maxResults=${PAGE_SIZE}`,
      'Read Jira comments',
    );
    const comments = page.comments ?? [];
    all.push(...comments);
    if (comments.length < PAGE_SIZE || all.length >= (page.total ?? 0)) break;
  }
  return all.slice(0, MAX_COMMENTS);
}

async function fetchChangelog(http: ProductHttp, issueKey: string): Promise<RawChangelog[]> {
  const all: RawChangelog[] = [];
  for (let startAt = 0; startAt < MAX_CHANGELOG; startAt += PAGE_SIZE) {
    const page = await getJson<{ values?: RawChangelog[]; isLast?: boolean }>(
      http,
      `/rest/api/3/issue/${encodeURIComponent(issueKey)}/changelog?startAt=${startAt}&maxResults=${PAGE_SIZE}`,
      'Read Jira changelog',
    );
    const values = page.values ?? [];
    all.push(...values);
    if (page.isLast !== false || values.length < PAGE_SIZE) break;
  }
  return all.slice(0, MAX_CHANGELOG);
}

function flagsFor(text: string): string[] | undefined {
  return looksLikeInjection(text) ? ['instruction-like-text'] : undefined;
}

/**
 * Builds the evidence catalog for an issue: summary, status, description,
 * readable comments and relevant changelog entries. Comments with restricted
 * visibility are withheld, because they could leak into a page whose readers
 * are not allowed to see them.
 */
export async function loadIssueEvidence(
  http: ProductHttp,
  issueKey: string,
): Promise<{ issue: JiraIssueSummary; catalog: EvidenceCatalog }> {
  const raw = await fetchRawIssue(http, issueKey);
  const issue = toSummary(raw);
  const [comments, changelog] = await Promise.all([fetchComments(http, issueKey), fetchChangelog(http, issueKey)]);

  const sources: EvidenceSource[] = [];
  const withheld: WithheldSource[] = [];

  sources.push({ id: `jira-issue:${issue.key}:summary`, kind: 'issue-field', label: 'Issue summary', text: issue.summary, updatedAt: issue.updated });
  sources.push({
    id: `jira-issue:${issue.key}:status`,
    kind: 'issue-field',
    label: 'Issue status',
    text: `Status: ${issue.status} (category: ${issue.statusCategory}); Resolution: ${issue.resolution ?? 'Unresolved'}; Type: ${issue.issueType}`,
    updatedAt: issue.updated,
  });
  const description = adfToText(raw.fields.description);
  if (description) {
    sources.push({ id: `jira-issue:${issue.key}:description`, kind: 'issue-field', label: 'Issue description', text: description, updatedAt: issue.updated, flags: flagsFor(description) });
  }

  for (const c of comments) {
    const id = `jira-comment:${c.id}`;
    if (c.visibility?.type) {
      withheld.push({ id, reason: `Restricted to ${c.visibility.type} "${c.visibility.value ?? ''}"` });
      continue;
    }
    if (c.jsdPublic === false) {
      withheld.push({ id, reason: 'Internal service-desk comment' });
      continue;
    }
    const text = adfToText(c.body);
    if (!text) continue;
    sources.push({
      id,
      kind: 'comment',
      label: `Comment by ${c.author?.displayName ?? 'unknown'}`,
      author: c.author?.displayName,
      createdAt: c.created,
      updatedAt: c.updated,
      text,
      flags: flagsFor(text),
    });
  }

  for (const h of changelog) {
    const items = (h.items ?? []).filter((i) => RELEVANT_CHANGELOG_FIELDS.has((i.field ?? '').toLowerCase()));
    if (items.length === 0) continue;
    const text = items
      .map((i) => {
        const field = i.field ?? 'field';
        if (field.toLowerCase() === 'description') return 'Description edited';
        return `${field}: ${i.fromString ?? '∅'} → ${i.toString ?? '∅'}`;
      })
      .join('; ');
    sources.push({ id: `jira-changelog:${h.id}`, kind: 'changelog', label: `Change by ${h.author?.displayName ?? 'unknown'}`, author: h.author?.displayName, createdAt: h.created, text });
  }

  return { issue, catalog: buildCatalog(issue.key, sources, withheld) };
}
