/**
 * Identifier validation. Every ID that reaches a REST path or a storage key
 * passes through here first, so nothing from a user, a Jira comment or the
 * AI agent can smuggle path segments or query strings into an API call.
 */

import { sha256 } from './hash';
import { normalizeWhitespace } from './text';

/** Jira issue key, e.g. SHOP-105. Project keys start with a letter. */
export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,49}-[1-9]\d{0,9}$/;

/** Confluence page IDs are numeric strings. */
export const PAGE_ID_RE = /^\d{1,20}$/;

/** Section slugs used inside managed-section anchor names. */
export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isIssueKey(value: unknown): value is string {
  return typeof value === 'string' && ISSUE_KEY_RE.test(value);
}

export function isPageId(value: unknown): value is string {
  return typeof value === 'string' && PAGE_ID_RE.test(value);
}

/**
 * Accepts a bare page ID or a Confluence page URL and returns the numeric ID.
 * Supported URL shapes:
 *   https://site.atlassian.net/wiki/spaces/ENG/pages/12345/Title
 *   https://site.atlassian.net/wiki/pages/viewpage.action?pageId=12345
 * Returns null when no valid ID can be found.
 */
export function parsePageRef(input: string): string | null {
  const trimmed = input.trim();
  if (PAGE_ID_RE.test(trimmed)) return trimmed;
  const pathMatch = /\/pages\/(\d{1,20})(?:[/?#]|$)/.exec(trimmed);
  if (pathMatch?.[1]) return pathMatch[1];
  const queryMatch = /[?&]pageId=(\d{1,20})(?:&|#|$)/.exec(trimmed);
  if (queryMatch?.[1]) return queryMatch[1];
  return null;
}

/**
 * Turns a human section title into a stable anchor slug. Slugs are ASCII, so when
 * letters are lost (Tamil, Japanese…) a hash of the title keeps headings distinct.
 */
export function slugify(title: string): string {
  const plain = title.normalize('NFKD').toLowerCase();
  const slug = plain
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  if (/(?![a-z0-9])[\p{L}\p{N}]/u.test(plain)) {
    const hash = sha256(normalizeWhitespace(plain)).slice(-8);
    return [slug.slice(0, 51).replace(/-+$/g, '') || 'section', hash].join('-');
  }
  return slug || 'docsync-update';
}
