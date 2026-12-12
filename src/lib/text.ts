/** Escapes text for safe inclusion in Confluence storage-format XHTML. */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  middot: '·',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™',
  laquo: '«',
  raquo: '»',
  rarr: '→',
  larr: '←',
  times: '×',
};

/** Decodes the entities Confluence commonly emits in storage format. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === '#') {
      const code =
        entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/**
 * Converts storage-format XHTML to comparable plain text. Used only for
 * display and verification, never to rebuild a page body.
 */
export function storageToText(xhtml: string): string {
  const withBreaks = xhtml
    .replace(/<ac:parameter\b[^>]*>[\s\S]*?<\/ac:parameter>/gi, ' ')
    .replace(/<(?:br)\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|h[1-6]|li|tr|div|pre|blockquote)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, ' ');
  return normalizeWhitespace(decodeEntities(withBreaks));
}

/** Collapses runs of spaces, keeps single line breaks, trims every line. */
export function normalizeWhitespace(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

/** Truncates to a maximum length and marks the cut so the AI knows it is partial. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 15)) + ' …[truncated]';
}
