/**
 * Typed repository over the key-value store.
 *
 * Key layout (all scoped to this app installation by Forge):
 *   mapping:<issueKey>               linked Confluence page for an issue
 *   proposal:<uuid>                  full proposal record
 *   proposals:<issueKey>             newest-first list of proposal IDs (max 25)
 *   active:<issueKey>:<pageId>       ID of the single active proposal (FR-10)
 *   lock:publish:<uuid>              short-lived publish lock (one write per proposal)
 *   event:<hash>                     Jira event dedupe marker (7-day TTL)
 *   candidate:<issueKey>             changes detected by the trigger since the last review
 *   audit:<issueKey>                 newest-first audit entries (max 50)
 */
import type { Proposal } from '../domain/schemas';
import type { KeyValueStore } from './kv';

export interface PageMapping {
  issueKey: string;
  pageId: string;
  pageTitle: string;
  spaceId: string;
  linkedBy: string;
  linkedAt: string;
}

export interface Candidate {
  issueKey: string;
  pendingChanges: number;
  lastEventType: string;
  lastEventAt: string;
  /** Set when the issue moved to Done; cleared when it is reopened or a draft is saved. */
  resolvedAt?: string;
}

export type AuditAction =
  | 'PAGE_LINKED'
  | 'PAGE_UNLINKED'
  | 'DRAFT_SAVED'
  | 'DRAFT_REJECTED_BY_VALIDATION'
  | 'PROPOSAL_REJECTED'
  | 'PUBLISH_ATTEMPT'
  | 'PUBLISH_VERIFIED'
  | 'PUBLISH_UNVERIFIED'
  | 'PUBLISH_CONFLICT'
  | 'PUBLISH_STALE_EVIDENCE'
  | 'PUBLISH_FAILED';

/** Minimal audit record: identifiers, versions and outcome; no page or comment content. */
export interface AuditEntry {
  at: string;
  action: AuditAction;
  actor: string;
  issueKey: string;
  pageId?: string;
  proposalId?: string;
  fromVersion?: number;
  toVersion?: number;
  outcome: string;
  errorClass?: string;
}

const MAX_PROPOSALS_PER_ISSUE = 25;
const MAX_AUDIT = 50;

export class Repository {
  constructor(private readonly kv: KeyValueStore) {}

  getMapping(issueKey: string) {
    return this.kv.get<PageMapping>(`mapping:${issueKey}`);
  }
  saveMapping(mapping: PageMapping) {
    return this.kv.set(`mapping:${mapping.issueKey}`, mapping);
  }
  deleteMapping(issueKey: string) {
    return this.kv.delete(`mapping:${issueKey}`);
  }

  getProposal(id: string) {
    return this.kv.get<Proposal>(`proposal:${id}`);
  }
  saveProposal(p: Proposal) {
    return this.kv.set(`proposal:${p.proposalId}`, p);
  }

  async addProposalToIssue(issueKey: string, proposalId: string): Promise<void> {
    const ids = (await this.kv.get<string[]>(`proposals:${issueKey}`)) ?? [];
    await this.kv.set(`proposals:${issueKey}`, [proposalId, ...ids.filter((x) => x !== proposalId)].slice(0, MAX_PROPOSALS_PER_ISSUE));
  }

  async listProposals(issueKey: string): Promise<Proposal[]> {
    const ids = (await this.kv.get<string[]>(`proposals:${issueKey}`)) ?? [];
    const all = await Promise.all(ids.map((id) => this.getProposal(id)));
    return all.filter((p): p is Proposal => Boolean(p));
  }

  getActiveId(issueKey: string, pageId: string) {
    return this.kv.get<string>(`active:${issueKey}:${pageId}`);
  }
  setActiveId(issueKey: string, pageId: string, proposalId: string) {
    return this.kv.set(`active:${issueKey}:${pageId}`, proposalId);
  }
  clearActiveId(issueKey: string, pageId: string) {
    return this.kv.delete(`active:${issueKey}:${pageId}`);
  }

  /** Returns true when this caller obtained the lock. */
  acquirePublishLock(proposalId: string, actor: string) {
    return this.kv.setIfAbsent(`lock:publish:${proposalId}`, { actor, at: new Date().toISOString() }, 300);
  }
  releasePublishLock(proposalId: string) {
    return this.kv.delete(`lock:publish:${proposalId}`);
  }

  /** Returns true for the first delivery of an event, false for duplicates. */
  markEventSeen(hash: string) {
    return this.kv.setIfAbsent(`event:${hash.replace(/^sha256:/, '')}`, { at: new Date().toISOString() }, 7 * 24 * 3600);
  }

  getCandidate(issueKey: string) {
    return this.kv.get<Candidate>(`candidate:${issueKey}`);
  }
  saveCandidate(c: Candidate) {
    return this.kv.set(`candidate:${c.issueKey}`, c, 30);
  }
  clearCandidate(issueKey: string) {
    return this.kv.delete(`candidate:${issueKey}`);
  }

  async appendAudit(entry: AuditEntry): Promise<void> {
    const key = `audit:${entry.issueKey}`;
    const entries = (await this.kv.get<AuditEntry[]>(key)) ?? [];
    await this.kv.set(key, [entry, ...entries].slice(0, MAX_AUDIT), 365);
  }
  async listAudit(issueKey: string): Promise<AuditEntry[]> {
    return (await this.kv.get<AuditEntry[]>(`audit:${issueKey}`)) ?? [];
  }
}
