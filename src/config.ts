/**
 * Installation configuration. The Confluence space allowlist is a Forge
 * environment variable, set by the app owner with:
 *   forge variables set -e development DOCSYNC_ALLOWED_SPACE_IDS 98306,131074
 * Space IDs, not keys, because Confluence REST v2 page responses expose spaceId.
 * When unset, every space the user can edit is allowed and the panel shows a warning.
 * When set, it fails closed: an entry that is not a numeric ID (for example the
 * space key ENG) is ignored and reported, and if no valid ID remains, no space
 * is allowed. A typo must never widen access to every space.
 *
 * Separation of duties is optional and also an environment variable:
 *   forge variables set -e development DOCSYNC_REQUIRE_SEPARATE_APPROVER true
 * When on, the person who created a draft (by asking Rovo or writing it manually)
 * cannot be the one who approves and publishes it.
 */
export interface AppConfig {
  /** null = no allowlist configured (every space allowed). An empty array allows no space. */
  allowedSpaceIds: string[] | null;
  /** When true, the drafter and the approver must be different people. */
  requireSeparateApprover?: boolean;
  /** Set when DOCSYNC_ALLOWED_SPACE_IDS contains entries that are not space IDs. */
  allowlistError?: string;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const requireSeparateApprover = /^(?:true|1|yes)$/i.test(env.DOCSYNC_REQUIRE_SEPARATE_APPROVER?.trim() ?? '');
  const raw = env.DOCSYNC_ALLOWED_SPACE_IDS?.trim();
  if (!raw) return { allowedSpaceIds: null, requireSeparateApprover };
  const entries = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const ids = entries.filter((s) => /^\d+$/.test(s));
  const invalid = entries.filter((s) => !/^\d+$/.test(s));
  const config: AppConfig = { allowedSpaceIds: ids, requireSeparateApprover };
  if (invalid.length > 0 || ids.length === 0) {
    config.allowlistError =
      (invalid.length > 0
        ? `DOCSYNC_ALLOWED_SPACE_IDS contains values that are not numeric space IDs (${invalid.slice(0, 5).join(', ')}). Use space IDs, not space keys.`
        : 'DOCSYNC_ALLOWED_SPACE_IDS is set but lists no space IDs.') +
      (ids.length === 0 ? ' Until it is fixed, no Confluence space is allowed.' : ' Those values are ignored.');
  }
  return config;
}

export function isSpaceAllowed(config: AppConfig, spaceId: string): boolean {
  return config.allowedSpaceIds === null || config.allowedSpaceIds.includes(spaceId);
}

export const AGENT_KEY = 'docsync-analyst';
export const AGENT_NAME = 'DocSync Analyst';
