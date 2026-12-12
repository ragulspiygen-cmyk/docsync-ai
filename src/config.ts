/**
 * Installation configuration. The Confluence space allowlist is a Forge
 * environment variable, set by the app owner with:
 *   forge variables set -e development DOCSYNC_ALLOWED_SPACE_IDS 98306,131074
 * Space IDs, not keys, because Confluence REST v2 page responses expose spaceId.
 * When unset, every space the user can edit is allowed and the panel shows a warning.
 */
export interface AppConfig {
  allowedSpaceIds: string[] | null;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const raw = env.DOCSYNC_ALLOWED_SPACE_IDS?.trim();
  if (!raw) return { allowedSpaceIds: null };
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));
  return { allowedSpaceIds: ids.length > 0 ? ids : null };
}

export function isSpaceAllowed(config: AppConfig, spaceId: string): boolean {
  return config.allowedSpaceIds === null || config.allowedSpaceIds.includes(spaceId);
}

export const AGENT_KEY = 'docsync-analyst';
export const AGENT_NAME = 'DocSync Analyst';
