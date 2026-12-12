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
}

export interface WithheldSource {
  id: string;
  reason: string;
}

export interface EvidenceCatalog {
  issueKey: string;
  sources: EvidenceSource[];
  withheld: WithheldSource[];
  /** Hash over every source (id + text), changes when any Jira evidence changes. */
  sourceFingerprint: string;
}

export const MAX_SOURCE_TEXT = 1500;

export function hashSourceText(source: Pick<EvidenceSource, 'id' | 'text'>): string {
  return sha256(source.id + '\n' + source.text);
}

export function buildCatalog(issueKey: string, sources: EvidenceSource[], withheld: WithheldSource[]): EvidenceCatalog {
  const bounded = sources.map((s) => ({ ...s, text: truncate(s.text, MAX_SOURCE_TEXT) }));
  const fingerprintInput = bounded
    .filter((s) => s.kind !== 'page')
    .map((s) => ({ id: s.id, text: s.text }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    issueKey,
    sources: bounded,
    withheld,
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
  fingerprintChanged: boolean;
}

export function detectDrift(
  current: EvidenceCatalog,
  citedSourceHashes: Record<string, string>,
  fingerprintAtDraft: string,
  sourceIdsAtDraft: string[] = Object.keys(citedSourceHashes),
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
  return {
    missingCited,
    changedCited,
    addedCount,
    fingerprintChanged: current.sourceFingerprint !== fingerprintAtDraft,
  };
}
