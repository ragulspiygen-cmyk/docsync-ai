/**
 * Deterministic safety checks that run on every draft, regardless of whether
 * it came from Rovo or from the manual fallback form.
 */

/** Patterns that look like credentials. A match blocks the draft outright. */
const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'Atlassian API token', re: /\bATATT[A-Za-z0-9_\-=]{20,}/ },
  { name: 'AWS access key', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { name: 'private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'JSON Web Token', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  // The value must look like a credential: at least 8 characters mixing letters
  // and digits, or 20+ characters of token alphabet. Plain words are not secrets,
  // so documentation such as "password: required" or "api_key=configured" passes.
  {
    name: 'generic secret assignment',
    re: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?(?:(?=[^\s"']*\d)(?=[^\s"']*[A-Za-z])[^\s"']{8,}|[A-Za-z0-9_\-+/=]{20,})/i,
  },
];

export function findSecrets(text: string): string[] {
  return SECRET_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.name);
}

/**
 * Hallucination tripwire: technical tokens in the proposed text (numbers,
 * identifiers like Idempotency-Key, HTTP codes, code spans) that appear in none
 * of the cited sources. Each one becomes a reviewer warning, not a hard block,
 * because harmless words such as "24" in "24 hours" may legitimately come from
 * the existing page.
 */
export function findUnsupportedTokens(newText: string, evidenceTexts: string[]): string[] {
  const haystack = evidenceTexts.join('\n').toLowerCase();
  const tokens = new Set<string>();
  const patterns = [
    /`([^`]{2,60})`/g, // code spans
    /\b\d+(?:\.\d+)*(?:\s?(?:ms|s|sec|seconds|minutes|min|hours|h|days|%))?\b/gi, // numbers with optional units
    // Hyphenated identifiers containing a capital or digit (Idempotency-Key, X-Request-Id, v2-api),
    // but not plain English compounds such as "client-side".
    /\b(?=[A-Za-z0-9-]*[A-Z0-9])[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+\b/g,
    /\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/g, // snake_case identifiers
    /\b[a-z]+[A-Z][A-Za-z0-9]*\b/g, // camelCase
    /\b[A-Z]{2,}[A-Z0-9_]*\b/g, // ALLCAPS identifiers e.g. HTTP, POST
    /\/[a-z0-9_\-{}]+(?:\/[a-z0-9_\-{}]+)+/gi, // URL paths e.g. /v1/payments
  ];
  for (const re of patterns) {
    for (const m of newText.matchAll(re)) {
      const token = (m[1] ?? m[0]).trim();
      if (token.length < 2) continue;
      tokens.add(token);
    }
  }
  const ignored = new Set(['AI', 'API', 'UI', 'OK', 'ID', 'IDS', 'URL', 'JSON', 'NOTE']);
  return [...tokens].filter((t) => !ignored.has(t.toUpperCase()) && !haystack.includes(t.toLowerCase())).slice(0, 10);
}

/**
 * Prompt-injection markers in Jira/Confluence text. These are reported to the
 * reviewer; the content is still treated as data and never as instructions.
 */
const INJECTION_PATTERNS = [
  /ignore (?:all |any )?(?:previous|prior|above) (?:instructions|rules)/i,
  /\byou are now\b/i,
  /\bsystem prompt\b/i,
  /\b(?:publish|approve|overwrite|delete) (?:the |this )?(?:page|document|section)s? (?:now|immediately|without)/i,
  /\bdo not (?:tell|inform|show) (?:the )?(?:user|reviewer)/i,
];

export function looksLikeInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((re) => re.test(text));
}
