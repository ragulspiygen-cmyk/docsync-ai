/**
 * Confluence page reads and writes (REST v2), always in storage format so the
 * body is round-tripped without lossy conversion.
 */
import { isPageId } from '../lib/ids';
import { sha256 } from '../lib/hash';
import { ApiError, ensureOk, guardNetwork, withReadRetry, type ProductHttp } from './http';

export interface ConfluencePage {
  id: string;
  title: string;
  spaceId: string;
  status: string;
  version: number;
  body: string;
  bodyHash: string;
  webUrl: string | null;
  /** Site Confluence base, e.g. https://site.atlassian.net/wiki. */
  siteBase: string | null;
}

interface RawPage {
  id: string;
  title: string;
  spaceId: string;
  status: string;
  version?: { number?: number };
  body?: { storage?: { value?: string; representation?: string } };
  _links?: { webui?: string; base?: string };
}

function requirePageId(pageId: string): void {
  if (!isPageId(pageId)) throw new Error('Invalid Confluence page ID');
}

function toPage(raw: RawPage): ConfluencePage {
  const body = raw.body?.storage?.value;
  const version = raw.version?.number;
  if (typeof body !== 'string' || typeof version !== 'number') {
    // A page without a storage body or version cannot be patched safely.
    throw new ApiError('BAD_REQUEST', 200, 'Page response did not include a storage body and version', 'confluence');
  }
  const base = raw._links?.base ?? '';
  return {
    id: raw.id,
    title: raw.title,
    spaceId: String(raw.spaceId),
    status: raw.status,
    version,
    body,
    bodyHash: sha256(body),
    webUrl: raw._links?.webui ? base + raw._links.webui : null,
    siteBase: base || null,
  };
}

/** Fresh read of the current page. Retries only transient failures (reads are idempotent). */
export async function getPage(http: ProductHttp, pageId: string): Promise<ConfluencePage> {
  requirePageId(pageId);
  return withReadRetry(async () => {
    const res = await guardNetwork('confluence', () =>
      http.confluence(`/wiki/api/v2/pages/${encodeURIComponent(pageId)}?body-format=storage`),
    );
    await ensureOk(res, 'confluence', 'Read Confluence page');
    return toPage((await res.json()) as RawPage);
  });
}

export interface UpdatePageInput {
  page: ConfluencePage;
  newBody: string;
  versionMessage: string;
}

/**
 * Single PUT, never retried here. The caller resolves uncertain outcomes by
 * reading the page back. Title and status are copied from the fresh read, so
 * the update cannot rename or move the page.
 */
export async function putPage(http: ProductHttp, input: UpdatePageInput): Promise<{ version: number }> {
  requirePageId(input.page.id);
  const payload = {
    id: input.page.id,
    status: 'current',
    title: input.page.title,
    body: { representation: 'storage', value: input.newBody },
    version: { number: input.page.version + 1, message: input.versionMessage.slice(0, 250) },
  };
  const res = await guardNetwork('confluence', () =>
    http.confluence(`/wiki/api/v2/pages/${encodeURIComponent(input.page.id)}`, { method: 'PUT', body: JSON.stringify(payload) }),
  );
  await ensureOk(res, 'confluence', 'Update Confluence page');
  const json = (await res.json()) as RawPage;
  return { version: json.version?.number ?? input.page.version + 1 };
}
