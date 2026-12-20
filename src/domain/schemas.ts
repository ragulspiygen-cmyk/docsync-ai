import { z } from 'zod';
import { ISSUE_KEY_RE, PAGE_ID_RE } from '../lib/ids';

/** Limits keep proposals small, reviewable and well under KVS value limits. */
export const LIMITS = {
  targetSection: 80,
  newText: 4000,
  reason: 1000,
  claimText: 500,
  claims: 20,
  sourceIdsPerClaim: 10,
  warnings: 10,
  warningText: 300,
  rejectReason: 500,
} as const;

export const DecisionSchema = z.enum(['PROPOSE_UPDATE', 'NEEDS_CONTEXT', 'NO_CHANGE']);
export type Decision = z.infer<typeof DecisionSchema>;

export const SOURCE_ID_RE = /^(jira-issue:[A-Z][A-Z0-9_]*-\d+:(summary|status|description|resolution)|jira-comment:\d+|jira-changelog:\d+|confluence-page:\d+:v\d+)$/;

export const ClaimSchema = z.object({
  text: z.string().trim().min(1).max(LIMITS.claimText),
  sourceIds: z.array(z.string().regex(SOURCE_ID_RE, 'Malformed source ID')).min(1).max(LIMITS.sourceIdsPerClaim),
});
export type Claim = z.infer<typeof ClaimSchema>;

/**
 * What the agent (or a human using the manual fallback) submits.
 * Anything not listed here, such as oldText, page version or approval state,
 * is computed by the backend and never accepted from the caller.
 */
export const DraftInputSchema = z
  .object({
    issueKey: z.string().regex(ISSUE_KEY_RE, 'Invalid Jira issue key'),
    pageId: z.string().regex(PAGE_ID_RE, 'Invalid Confluence page ID'),
    decision: DecisionSchema,
    reason: z.string().trim().min(1).max(LIMITS.reason),
    targetSection: z.string().trim().max(LIMITS.targetSection).default(''),
    newText: z.string().trim().max(LIMITS.newText).default(''),
    claims: z.array(ClaimSchema).max(LIMITS.claims).default([]),
    warnings: z.array(z.string().trim().min(1).max(LIMITS.warningText)).max(LIMITS.warnings).default([]),
  })
  .superRefine((value, ctx) => {
    if (value.decision !== 'PROPOSE_UPDATE') return;
    if (value.targetSection.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['targetSection'], message: 'PROPOSE_UPDATE requires targetSection' });
    }
    if (value.newText.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['newText'], message: 'PROPOSE_UPDATE requires newText' });
    }
    if (value.claims.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['claims'], message: 'PROPOSE_UPDATE requires at least one cited claim' });
    }
  });
export type DraftInput = z.infer<typeof DraftInputSchema>;

export const ProposalStatusSchema = z.enum([
  'IN_REVIEW', // publishable, waiting for a human decision
  'INFO', // NO_CHANGE / NEEDS_CONTEXT outcome, never publishable
  'REJECTED',
  'SUPERSEDED', // a newer draft for the same issue+page replaced it
  'CONFLICT', // page changed after drafting; needs a fresh analysis
  'STALE', // cited Jira evidence was edited or deleted after drafting
  'PUBLISHING', // write in flight (lock held)
  'VERIFIED', // written AND confirmed by a fresh read-back
  'PUBLISHED_UNVERIFIED', // write accepted but read-back did not match
]);
export type ProposalStatus = z.infer<typeof ProposalStatusSchema>;

export const ProposalSchema = z.object({
  proposalId: z.string().uuid(),
  issueKey: z.string().regex(ISSUE_KEY_RE),
  pageId: z.string().regex(PAGE_ID_RE),
  pageTitle: z.string(),
  spaceId: z.string(),
  origin: z.enum(['rovo', 'manual']),
  decision: DecisionSchema,
  reason: z.string(),
  targetSection: z.string(),
  sectionSlug: z.string(),
  /** 'replace' when the managed section already exists, 'append' otherwise. */
  patchMode: z.enum(['replace', 'append', 'none']),
  oldText: z.string(),
  newText: z.string(),
  claims: z.array(ClaimSchema),
  warnings: z.array(z.string()),
  /** Warnings produced by deterministic checks, kept apart from AI warnings. */
  systemWarnings: z.array(z.string()),
  pageVersionAtDraft: z.number().int().positive(),
  pageBodyHashAtDraft: z.string(),
  sourceFingerprint: z.string(),
  /** Hash of each cited source's text when drafted, used to detect edits and deletions. */
  citedSourceHashes: z.record(z.string(), z.string()),
  /** Every Jira source ID present at drafting time, used to count new evidence later. */
  sourceIdsAtDraft: z.array(z.string()),
  /**
   * Hash of every Jira source when drafted, cited or not, so an edit to any of
   * them asks the reviewer to confirm. Optional: older proposals lack it.
   */
  sourceHashesAtDraft: z.record(z.string(), z.string()).optional(),
  status: ProposalStatusSchema,
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  approvedBy: z.string().nullable(),
  approvedAt: z.string().nullable(),
  rejectedBy: z.string().nullable(),
  rejectReason: z.string().nullable(),
  publishedPageVersion: z.number().int().nullable(),
  lastError: z.string().nullable(),
});
export type Proposal = z.infer<typeof ProposalSchema>;

/** Allowed lifecycle transitions; anything else is a programming error. */
const TRANSITIONS: Record<ProposalStatus, ProposalStatus[]> = {
  IN_REVIEW: ['REJECTED', 'SUPERSEDED', 'CONFLICT', 'STALE', 'PUBLISHING'],
  INFO: ['SUPERSEDED'],
  PUBLISHING: ['VERIFIED', 'PUBLISHED_UNVERIFIED', 'IN_REVIEW', 'CONFLICT'],
  REJECTED: [],
  SUPERSEDED: [],
  CONFLICT: [],
  STALE: [],
  VERIFIED: [],
  PUBLISHED_UNVERIFIED: [],
};

export function canTransition(from: ProposalStatus, to: ProposalStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: ProposalStatus, to: ProposalStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`Illegal proposal transition ${from} -> ${to}`);
  }
}

/** Statuses that still count as the "active" proposal for an issue+page pair. */
export const ACTIVE_STATUSES: ReadonlySet<ProposalStatus> = new Set(['IN_REVIEW', 'INFO', 'PUBLISHING']);
