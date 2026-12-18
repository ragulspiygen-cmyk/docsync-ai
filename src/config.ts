/**
 * Installation configuration. The Confluence space allowlist is a Forge
 * environment variable, set by the app owner with:
 *   forge variables set -e development DOCSYNC_ALLOWED_SPACE_IDS 98306,131074
 * Space IDs, not keys, because Confluence REST v2 page responses expose spaceId.
 * When unset, every space the user can edit is allowed and the panel shows a warning.
 *
 * Separation of duties is optional and also an environment variable:
 *   forge variables set -e development DOCSYNC_REQUIRE_SEPARATE_APPROVER true
 * When on, the person who created a draft (by asking Rovo or writing it manually)
 * cannot be the one who approves and publishes it.
 */
export interface AppConfig {
  allowedSpaceIds: string[] | null;
  /** When true, the drafter and the approver must be different people. */
  requireSeparateApprover?: boolean;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const requireSeparateApprover = /^(?:true|1|yes)$/i.test(env.DOCSYNC_REQUIRE_SEPARATE_APPROVER?.trim() ?? '');
  const raw = env.DOCSYNC_ALLOWED_SPACE_IDS?.trim();
  if (!raw) return { allowedSpaceIds: null, requireSeparateApprover };
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));
  return { allowedSpaceIds: ids.length > 0 ? ids : null, requireSeparateApprover };
}

export function isSpaceAllowed(config: AppConfig, spaceId: string): boolean {
  return config.allowedSpaceIds === null || config.allowedSpaceIds.includes(spaceId);
}

export const AGENT_KEY = 'docsync-analyst';
export const AGENT_NAME = 'DocSync Analyst';
