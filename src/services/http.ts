/**
 * Thin HTTP abstraction over Forge product fetch. Business logic depends on the
 * ProductHttp interface only, which lets tests substitute scripted responses.
 *
 * Every path handed to this layer is built by our own code from validated IDs
 * (see lib/ids.ts) plus encodeURIComponent, which is why assumeTrustedRoute is
 * acceptable here.
 */

export interface HttpResponse {
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
  text(): Promise<string>;
  headers: { get(name: string): string | null };
}

export interface RequestInitLite {
  method?: 'GET' | 'PUT' | 'POST' | 'DELETE';
  body?: string;
  headers?: Record<string, string>;
}

export interface ProductHttp {
  jira(path: string, init?: RequestInitLite): Promise<HttpResponse>;
  confluence(path: string, init?: RequestInitLite): Promise<HttpResponse>;
}

export type ApiErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'SERVER_ERROR'
  | 'NETWORK';

export class ApiError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    readonly status: number,
    message: string,
    readonly product: 'jira' | 'confluence',
  ) {
    super(message);
    this.name = 'ApiError';
  }

  get retryable(): boolean {
    return this.code === 'RATE_LIMITED' || this.code === 'SERVER_ERROR' || this.code === 'NETWORK';
  }
}

export function codeForStatus(status: number): ApiErrorCode {
  if (status === 400) return 'BAD_REQUEST';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 429) return 'RATE_LIMITED';
  return 'SERVER_ERROR';
}

/** Human-readable, actionable message for each error class (NFR-01). */
export function describeApiError(err: ApiError): string {
  const product = err.product === 'jira' ? 'Jira' : 'Confluence';
  switch (err.code) {
    case 'UNAUTHORIZED':
      return `${product} rejected the request as unauthenticated. If this is Confluence, make sure DocSync AI is installed in Confluence on this site and that you have granted access.`;
    case 'FORBIDDEN':
      return `You do not have permission for this ${product} resource.`;
    case 'NOT_FOUND':
      return `${product} resource not found, or you cannot see it.`;
    case 'CONFLICT':
      return `${product} reported a version conflict: someone else changed it first.`;
    case 'RATE_LIMITED':
      return `${product} is rate-limiting requests. Wait a moment and try again.`;
    case 'BAD_REQUEST':
      return `${product} rejected the request as invalid.`;
    case 'NETWORK':
      return `Could not reach ${product}. Try again.`;
    default:
      return `${product} returned a server error (${err.status}). Try again shortly.`;
  }
}

async function bodySnippet(res: HttpResponse): Promise<string> {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return '';
  }
}

export async function ensureOk(res: HttpResponse, product: 'jira' | 'confluence', what: string): Promise<HttpResponse> {
  if (res.ok) return res;
  const snippet = await bodySnippet(res);
  // Log status and a short body prefix only; never log request bodies or tokens.
  console.warn(`[docsync] ${product} ${what} failed: HTTP ${res.status} ${snippet}`);
  throw new ApiError(codeForStatus(res.status), res.status, `${what} failed with HTTP ${res.status}`, product);
}

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retries an idempotent read on 429/5xx/network errors with bounded backoff.
 * Never use this for writes: a timed-out PUT may have succeeded.
 */
export async function withReadRetry<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; baseDelayMs?: number; sleep?: Sleep } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const base = opts.baseDelayMs ?? 400;
  const sleep = opts.sleep ?? realSleep;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const retryable = err instanceof ApiError ? err.retryable : true;
      if (!retryable || attempt === attempts) break;
      await sleep(Math.min(base * 2 ** (attempt - 1), 3000));
    }
  }
  throw lastError;
}

/** Wraps a fetch so that thrown network errors become ApiError('NETWORK'). */
export async function guardNetwork(product: 'jira' | 'confluence', call: () => Promise<HttpResponse>): Promise<HttpResponse> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.warn(`[docsync] ${product} network error: ${(err as Error)?.message ?? 'unknown'}`);
    throw new ApiError('NETWORK', 0, 'Network error', product);
  }
}
