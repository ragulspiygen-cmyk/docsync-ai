/**
 * Managed sections: the only part of a Confluence page DocSync AI ever edits.
 *
 * A managed section is bounded by two invisible Confluence anchor macros:
 *   docsync-start-<slug>  ...content...  docsync-end-<slug>
 * Everything outside those markers (other text, tables, macros, layouts) is
 * copied through byte-for-byte. When the section does not exist yet, a new one
 * is appended at the end of the page, so existing content is never rewritten.
 *
 * Content inside the section is always generated from plain text and
 * XML-escaped. AI output can therefore never inject macros, scripts or markup.
 */
import { escapeXml, storageToText } from '../lib/text';
import { slugify } from '../lib/ids';

export const START_PREFIX = 'docsync-start-';
export const END_PREFIX = 'docsync-end-';

export function anchorMacro(name: string): string {
  return (
    '<ac:structured-macro ac:name="anchor" ac:schema-version="1">' +
    `<ac:parameter ac:name="">${escapeXml(name)}</ac:parameter>` +
    '</ac:structured-macro>'
  );
}

/** Matches an anchor macro with the given name, tolerating extra attributes Confluence adds (e.g. ac:macro-id). */
function anchorRegex(name: string, flags = 'g'): RegExp {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    '<ac:structured-macro\\b[^>]*\\bac:name="anchor"[^>]*>\\s*' +
      '<ac:parameter\\b[^>]*\\bac:name=""[^>]*>\\s*' +
      escapedName +
      '\\s*</ac:parameter>\\s*</ac:structured-macro>',
    flags,
  );
}

export interface SectionLocation {
  /** Index just after the start anchor. */
  innerStart: number;
  /** Index of the end anchor. */
  innerEnd: number;
  innerXhtml: string;
}

export type LocateResult =
  | { kind: 'found'; location: SectionLocation }
  | { kind: 'absent' }
  | { kind: 'unsafe'; reason: string };

export function locateSection(body: string, slug: string): LocateResult {
  const starts = [...body.matchAll(anchorRegex(START_PREFIX + slug))];
  const ends = [...body.matchAll(anchorRegex(END_PREFIX + slug))];
  if (starts.length === 0 && ends.length === 0) return { kind: 'absent' };
  if (starts.length !== 1 || ends.length !== 1) {
    return { kind: 'unsafe', reason: `Expected exactly one start and end marker for "${slug}", found ${starts.length}/${ends.length}` };
  }
  const start = starts[0]!;
  const end = ends[0]!;
  const innerStart = start.index! + start[0].length;
  const innerEnd = end.index!;
  if (innerEnd < innerStart) {
    return { kind: 'unsafe', reason: `End marker precedes start marker for "${slug}"` };
  }
  return { kind: 'found', location: { innerStart, innerEnd, innerXhtml: body.slice(innerStart, innerEnd) } };
}

/** Lists every managed section slug present on a page. */
export function listManagedSlugs(body: string): string[] {
  const re = /<ac:parameter\b[^>]*\bac:name=""[^>]*>\s*docsync-start-([a-z0-9-]+)\s*<\/ac:parameter>/g;
  return [...new Set([...body.matchAll(re)].map((m) => m[1]!))];
}

export interface RenderMeta {
  issueKey: string;
  approvedAtIso: string;
}

/**
 * Renders plain text to storage XHTML. Blank lines separate paragraphs;
 * consecutive lines starting with "- " become a bullet list.
 */
export function renderManagedContent(newText: string, meta: RenderMeta): string {
  const blocks = newText.replace(/\r\n/g, '\n').split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const html: string[] = [];
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim());
    if (lines.every((l) => l.startsWith('- '))) {
      html.push('<ul>' + lines.map((l) => `<li>${escapeXml(l.slice(2).trim())}</li>`).join('') + '</ul>');
    } else {
      html.push('<p>' + lines.map(escapeXml).join('<br />') + '</p>');
    }
  }
  const date = meta.approvedAtIso.slice(0, 10);
  html.push(`<p><em>Synced by DocSync AI from ${escapeXml(meta.issueKey)} · reviewed and approved ${escapeXml(date)}</em></p>`);
  return html.join('');
}

export type PatchResult =
  | { ok: true; mode: 'replace' | 'append'; body: string; expectedSectionText: string }
  | { ok: false; reason: string };

/**
 * Produces the new page body. Guarantees that the bytes before and after the
 * managed region are identical to the original body.
 */
export function applyManagedPatch(
  body: string,
  input: { targetSection: string; newText: string } & RenderMeta,
): PatchResult {
  const slug = slugify(input.targetSection);
  const inner = renderManagedContent(input.newText, input);
  const located = locateSection(body, slug);
  if (located.kind === 'unsafe') return { ok: false, reason: located.reason };

  let next: string;
  let mode: 'replace' | 'append';
  if (located.kind === 'found') {
    const { innerStart, innerEnd } = located.location;
    next = body.slice(0, innerStart) + inner + body.slice(innerEnd);
    mode = 'replace';
    // Invariant check: untouched regions really are untouched.
    if (next.slice(0, innerStart) !== body.slice(0, innerStart) || !next.endsWith(body.slice(innerEnd))) {
      return { ok: false, reason: 'Patch would modify content outside the managed section' };
    }
  } else {
    next =
      body +
      `<h2>${escapeXml(input.targetSection)}</h2>` +
      anchorMacro(START_PREFIX + slug) +
      inner +
      anchorMacro(END_PREFIX + slug);
    mode = 'append';
    if (!next.startsWith(body)) return { ok: false, reason: 'Append would modify existing content' };
  }
  return { ok: true, mode, body: next, expectedSectionText: storageToText(inner) };
}

/** Plain text currently inside a managed section, or '' if it does not exist. */
export function currentSectionText(body: string, targetSection: string): { text: string; mode: 'replace' | 'append' } | { error: string } {
  const located = locateSection(body, slugify(targetSection));
  if (located.kind === 'unsafe') return { error: located.reason };
  if (located.kind === 'absent') return { text: '', mode: 'append' };
  return { text: storageToText(located.location.innerXhtml), mode: 'replace' };
}

/** Read-back check: does the published page contain exactly the expected section text? */
export function verifySection(body: string, targetSection: string, expectedSectionText: string): boolean {
  const located = locateSection(body, slugify(targetSection));
  if (located.kind !== 'found') return false;
  return storageToText(located.location.innerXhtml) === expectedSectionText;
}
