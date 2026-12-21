/**
 * Evidence catalog: the closed set of sources a proposal may cite.
 * The backend builds this from authorized (asUser) reads. A source ID that the
 * agent cites is valid only if it appears here; the model cannot invent one.
 */
import { canonicalJson, sha256 } from '../lib/hash';
import { truncate } from '../lib/text';

export type SourceKind = 'issue-field' | 'comment' | 'changelog' | 'page';

export interface EvidenceSource {
  id: string;
  kind: SourceKind;
  label: string;
  author?: string;
  createdAt?: string;
  updatedAt?: string;
  text: string;
  /** e.g. 'instruction-like-text' when the text resembles a prompt injection. */
  flags?: string[];
  /**
   * Hash of the FULL text, set by buildCatalog before `text` is shortened to
   * MAX_SOURCE_TEXT, so an edit after the cut-off is still detected.
   */
  contentHash?: string;
}

export interface WithheldSource {
  id: string;
  reason: string;
}

export interface EvidenceCatalog {
  issueKey: string;
  sources: EvidenceSource[];
  withheld: WithheldSource[];
  /** Limits the reviewer and the agent must know about, e.g. older comments that were not read. */
  notes: string[];
  /** Hash over every source (id + text), changes when any Jira evidence changes. */
  sourceFingerprint: string;
}

export const MAX_SOURCE_TEXT = 1500;

/**
 * Hash used to detect edits. It covers the whole source text: for a source from
 * buildCatalog that is `contentHash`, because `text` may have been shortened.
 * For text under the limit both are the same value, so hashes stored by
 * earlier versions stay valid.
 */
export function hashSourceText(source: Pick<EvidenceSource, 'id' | 'text' | 'contentHash'>): string {
  return source.contentHash ?? sha256(source.id + '\n' + source.text);
}

export function buildCatalog(issueKey: string, sources: EvidenceSource[], withheld: WithheldSource[], notes: string[] = []): EvidenceCatalog {
  const bounded = sources.map((s) => {
    // The page has its own, larger limit, already applied by pageSource().
    const text = s.kind === 'page' ? s.text : truncate(s.text, MAX_SOURCE_TEXT);
    return { ...s, text, contentHash: s.contentHash ?? sha256(s.id + '\n' + s.text), truncated: text !== s.text };
  });
  const fingerprintInput = bounded
    .filter((s) => s.kind !== 'page')
    // Shortened sources also contribute their full-text hash, so edits past the cut-off change the fingerprint.
    .map((s) => (s.truncated ? { id: s.id, text: s.text, full: s.contentHash } : { id: s.id, text: s.text }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    issueKey,
    sources: bounded.map(({ truncated: _truncated, ...s }) => s),
    withheld,
    notes,
    sourceFingerprint: sha256(canonicalJson(fingerprintInput)),
  };
}

export interface CitationCheck {
  unknownIds: string[];
  withheldIds: string[];
}

/** Every cited ID must exist in the catalog and must not be a withheld source. */
export function checkCitations(catalog: EvidenceCatalog, citedIds: string[]): CitationCheck {
  const known = new Set(catalog.sources.map((s) => s.id));
  const withheld = new Set(catalog.withheld.map((w) => w.id));
  const unknownIds: string[] = [];
  const withheldIds: string[] = [];
  for (const id of new Set(citedIds)) {
    if (withheld.has(id)) withheldIds.push(id);
    else if (!known.has(id)) unknownIds.push(id);
  }
  return { unknownIds, withheldIds };
}

export interface EvidenceDrift {
  /** Cited sources that no longer exist (e.g. deleted comment). */
  missingCited: string[];
  /** Cited sources whose text changed since drafting (e.g. edited comment). */
  changedCited: string[];
  /** Number of sources that appeared after drafting (new comments etc.). */
  addedCount: number;
  /** Sources the draft does not cite that were edited since drafting. */
  editedUncited: string[];
  /** Sources the draft does not cite that were deleted or hidden since drafting. */
  removedUncited: string[];
  /**
   * True when the evidence changed in a way the per-source hashes cannot name:
   * proposals saved before sourceHashesAtDraft existed only have the fingerprint.
   */
  unexplainedChange: boolean;
  fingerprintChanged: boolean;
}

/** Hash of every Jira (non-page) source, stored with a draft so later edits to uncited sources are detected. */
export function hashAllSources(catalog: EvidenceCatalog): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of catalog.sources) if (s.kind !== 'page') out[s.id] = hashSourceText(s);
  return out;
}

/** True when anything besides the cited sources changed and the reviewer must confirm it. */
export function hasUnreviewedActivity(drift: EvidenceDrift): boolean {
  return drift.addedCount > 0 || drift.editedUncited.length > 0 || drift.removedUncited.length > 0 || drift.unexplainedChange;
}

export function detectDrift(
  current: EvidenceCatalog,
  citedSourceHashes: Record<string, string>,
  fingerprintAtDraft: string,
  sourceIdsAtDraft: string[] = Object.keys(citedSourceHashes),
  sourceHashesAtDraft?: Record<string, string>,
): EvidenceDrift {
  const byId = new Map(current.sources.map((s) => [s.id, s]));
  const missingCited: string[] = [];
  const changedCited: string[] = [];
  for (const [id, hash] of Object.entries(citedSourceHashes)) {
    // Page sources are versioned in their ID; the publisher checks page versions separately.
    if (id.startsWith('confluence-page:')) continue;
    const source = byId.get(id);
    if (!source) missingCited.push(id);
    else if (hashSourceText(source) !== hash) changedCited.push(id);
  }
  const previous = new Set(sourceIdsAtDraft);
  const addedCount = current.sources.filter((s) => s.kind !== 'page' && !previous.has(s.id)).length;
  const fingerprintChanged = current.sourceFingerprint !== fingerprintAtDraft;

  const editedUncited: string[] = [];
  const removedUncited: string[] = [];
  if (sourceHashesAtDraft) {
    for (const [id, hash] of Object.entries(sourceHashesAtDraft)) {
      if (Object.prototype.hasOwnProperty.call(citedSourceHashes, id)) continue; // reported above as missingCited / changedCited
      const source = byId.get(id);
      if (!source) removedUncited.push(id);
      else if (hashSourceText(source) !== hash) editedUncited.push(id);
    }
  }
  // Without per-source hashes, a changed fingerprint that nothing above explains
  // means an uncited source was edited or removed.
  const unexplainedChange =
    !sourceHashesAtDraft && fingerprintChanged && addedCount === 0 && missingCited.length === 0 && changedCited.length === 0;

  return { missingCited, changedCited, addedCount, editedUncited, removedUncited, unexplainedChange, fingerprintChanged };
}
