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

/**
 * Reads the newest `max` items of a list that Jira returns oldest first, in that
 * order. Late comments often reverse early ones, so the oldest are left out.
 */
async function fetchNewest<T>(http: ProductHttp, path: string, field: 'comments' | 'values', max: number, what: string): Promise<{ items: T[]; total: number }> {
  const read = async (startAt: number) => {
    const page = await getJson<{ comments?: T[]; values?: T[]; total?: number }>(http, `${path}startAt=${startAt}&maxResults=${PAGE_SIZE}`, what);
    return { items: page[field] ?? [], total: page.total };
  };
  const first = await read(0);
  const total = first.total ?? first.items.length;
  const items = total > max ? [] : first.items;
  for (let startAt = total > max ? total - max : PAGE_SIZE; startAt < total; startAt += PAGE_SIZE) {
    items.push(...(await read(startAt)).items);
  }
  return { items: items.slice(-max), total };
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
  const [comments, changelog] = await Promise.all([
    fetchNewest<RawComment>(http, `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment?orderBy=created&`, 'comments', MAX_COMMENTS, 'Read Jira comments'),
    fetchNewest<RawChangelog>(http, `/rest/api/3/issue/${encodeURIComponent(issueKey)}/changelog?`, 'values', MAX_CHANGELOG, 'Read Jira changelog'),
  ]);
  const notes: string[] = [];
  if (comments.total > MAX_COMMENTS) notes.push(`Only the newest ${MAX_COMMENTS} of ${comments.total} Jira comments were read.`);
  if (changelog.total > MAX_CHANGELOG) notes.push(`Only the newest ${MAX_CHANGELOG} of ${changelog.total} Jira changelog entries were read.`);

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

  for (const c of comments.items) {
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

  for (const h of changelog.items) {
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

  return { issue, catalog: buildCatalog(issue.key, sources, withheld, notes) };
}
