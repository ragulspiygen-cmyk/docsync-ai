/**
 * DocSync AI: Jira issue panel (UI Kit).
 *
 * Flow: link page → analyze (Rovo agent, or the manual fallback) → review the
 * diff and evidence → approve & publish → verified result plus audit trail.
 * When a linked issue is resolved, the panel leads with a one-click Rovo draft,
 * and refreshes itself while the agent works so the draft appears on its own.
 * Only UI Kit components from @forge/react are used, as Forge requires.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Checkbox,
  DynamicTable,
  Heading,
  Inline,
  Link,
  LoadingButton,
  Lozenge,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Tag,
  TagGroup,
  Text,
  TextArea,
  Textfield,
  Em,
} from '@forge/react';
import { invoke, rovo } from '@forge/bridge';

// ── Types mirrored from the backend (kept minimal on purpose) ───────────────
type Status = 'IN_REVIEW' | 'INFO' | 'REJECTED' | 'SUPERSEDED' | 'CONFLICT' | 'STALE' | 'PUBLISHING' | 'VERIFIED' | 'PUBLISHED_UNVERIFIED';
interface Claim { text: string; sourceIds: string[] }
interface Proposal {
  proposalId: string; issueKey: string; pageId: string; pageTitle: string; origin: 'rovo' | 'manual';
  decision: 'PROPOSE_UPDATE' | 'NEEDS_CONTEXT' | 'NO_CHANGE'; reason: string; targetSection: string;
  patchMode: 'replace' | 'append' | 'none'; oldText: string; newText: string; claims: Claim[];
  warnings: string[]; systemWarnings: string[]; pageVersionAtDraft: number; status: Status;
  createdAt: string; updatedAt?: string; approvedBy: string | null; publishedPageVersion: number | null; lastError: string | null; rejectReason: string | null;
}
interface AuditEntry { at: string; action: string; outcome: string; fromVersion?: number; toVersion?: number; errorClass?: string }
interface PanelState {
  ok: true;
  issue: { key: string; summary: string; status: string; statusCategory: string };
  mapping: { pageId: string; pageTitle: string } | null;
  page: { id: string; title: string; version: number; spaceId: string; webUrl: string | null; allowed: boolean } | null;
  pageError: string | null;
  proposals: Proposal[];
  candidate: { pendingChanges: number; lastEventAt: string; resolvedAt?: string } | null;
  pageNotice: NoticeState | 'NONE' | 'UNKNOWN';
  audit: AuditEntry[];
  agent: { key: string; name: string };
  allowlistConfigured: boolean;
  allowlistError?: string | null;
}
type NoticeState = 'ISSUE_RESOLVED' | 'PENDING_REVIEW' | 'NEEDS_CONTEXT' | 'NEEDS_RERUN';
interface Failure { ok: false; error?: string; errors?: string[]; code?: string }
interface EvidenceSource { id: string; kind: string; label: string; createdAt?: string; flags: string[]; text: string }
interface PublishResult { outcome: string; message: string; newVersion?: number; pageUrl?: string | null; needs?: string[] }

const STATUS_APPEARANCE: Record<Status, 'default' | 'success' | 'removed' | 'inprogress' | 'new' | 'moved'> = {
  IN_REVIEW: 'inprogress', INFO: 'default', REJECTED: 'removed', SUPERSEDED: 'default', CONFLICT: 'moved',
  STALE: 'moved', PUBLISHING: 'inprogress', VERIFIED: 'success', PUBLISHED_UNVERIFIED: 'moved',
};
const DECISION_LABEL = { PROPOSE_UPDATE: 'Update proposed', NEEDS_CONTEXT: 'Needs context', NO_CHANGE: 'No change needed' } as const;
const NOTICE_LABEL: Record<NoticeState, string> = {
  ISSUE_RESOLVED: 'issue resolved, docs being checked',
  PENDING_REVIEW: 'update pending review',
  NEEDS_CONTEXT: 'needs more context',
  NEEDS_RERUN: 'update being re-checked',
};
/** While the Rovo chat is open, poll for the saved draft: every 5 s for up to 3 minutes. */
const POLL_MS = 5000;
const POLL_LIMIT = 36;

/**
 * invoke() returns the body directly unless metadata was requested; unwrap both shapes.
 * A failed call (network, timeout) becomes a Failure, so no button is left spinning.
 */
async function call<T>(key: string, payload?: Record<string, unknown>): Promise<T | Failure> {
  let r: unknown;
  try {
    r = await invoke<T>(key, payload ?? {});
  } catch {
    return { ok: false, error: 'DocSync AI did not respond, so the result is unknown. Click Refresh to see the current state before you try again.' };
  }
  if (r && typeof r === 'object' && 'body' in r && 'metadata' in r) return (r as { body: T }).body;
  return r as T;
}

const fmt = (iso?: string) => (iso ? new Date(iso).toLocaleString() : '');
const errorText = (r: Failure) => r.error ?? ((r.errors ?? []).join(' ') || 'Something went wrong.');

// ── Reusable bits ───────────────────────────────────────────────────────────
const TextBlock = ({ label, text, tone }: { label: string; text: string; tone: 'old' | 'new' }) => (
  <Stack space="space.050">
    <Text><Strong>{label}</Strong></Text>
    <Box
      padding="space.150"
      xcss={{
        backgroundColor: tone === 'old' ? 'color.background.neutral' : 'color.background.success',
        borderRadius: 'border.radius',
      }}
    >
      <Stack space="space.075">
        {(text || '(empty: a new section will be created)').split('\n').map((line, i) => (
          <Text key={i}>{line || ' '}</Text>
        ))}
      </Stack>
    </Box>
  </Stack>
);

// ── Page linking ────────────────────────────────────────────────────────────
const PageLink = ({ state, onChanged }: { state: PanelState; onChanged: () => void }) => {
  const [pageRef, setPageRef] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);

  const link = async () => {
    setBusy(true);
    setError(null);
    const r = await call<{ ok: true }>('linkPage', { pageRef });
    setBusy(false);
    if (r.ok) { setPageRef(''); setEditing(false); onChanged(); } else setError(errorText(r));
  };

  if (state.mapping && !editing) {
    return (
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text>Linked page:</Text>
          {state.page?.webUrl ? <Link href={state.page.webUrl} openNewTab>{state.page.title}</Link> : <Strong>{state.mapping.pageTitle}</Strong>}
          {state.page && <Lozenge>{`v${state.page.version}`}</Lozenge>}
          {state.page && !state.page.allowed && <Lozenge appearance="removed">space not allowed</Lozenge>}
          <Button appearance="subtle" onClick={() => setEditing(true)}>Change</Button>
        </Inline>
        {state.pageError && <SectionMessage appearance="error" title="Cannot read the linked page"><Text>{state.pageError}</Text></SectionMessage>}
      </Stack>
    );
  }

  return (
    <Stack space="space.100">
      <Text>Link the Confluence page this issue may affect. Paste its URL or numeric page ID.</Text>
      <Inline space="space.100" alignBlock="center">
        <Box xcss={{ width: '100%' }}>
          <Textfield name="pageRef" placeholder="https://…/wiki/spaces/ENG/pages/12345/…  or  12345" value={pageRef} onChange={(e) => setPageRef(e.target.value)} />
        </Box>
        <LoadingButton appearance="primary" isLoading={busy} isDisabled={!pageRef.trim()} onClick={link}>Link page</LoadingButton>
        {editing && <Button appearance="subtle" onClick={() => setEditing(false)}>Cancel</Button>}
      </Inline>
      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
    </Stack>
  );
};

// ── Evidence drawer ─────────────────────────────────────────────────────────
const EvidenceList = ({ sources, highlight }: { sources: EvidenceSource[]; highlight?: Set<string> }) => (
  <Stack space="space.100">
    {sources
      .filter((s) => !highlight || highlight.has(s.id))
      .map((s) => (
        <Box key={s.id} padding="space.100" xcss={{ borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'border.radius' }}>
          <Stack space="space.050">
            <Inline space="space.100" shouldWrap>
              <Tag text={s.id} />
              <Text><Em>{s.label}{s.createdAt ? ` · ${fmt(s.createdAt)}` : ''}</Em></Text>
              {s.flags.includes('instruction-like-text') && <Lozenge appearance="moved">instruction-like text (ignored)</Lozenge>}
            </Inline>
            <Text>{s.text.length > 600 ? s.text.slice(0, 600) + ' …' : s.text}</Text>
          </Stack>
        </Box>
      ))}
  </Stack>
);

// ── Proposal review ─────────────────────────────────────────────────────────
const ProposalReview = ({ proposal, onChanged }: { proposal: Proposal; onChanged: () => void }) => {
  const [ackWarnings, setAckWarnings] = useState(false);
  const [ackNewEvidence, setAckNewEvidence] = useState(false);
  const [needsNewEvidenceAck, setNeedsNewEvidenceAck] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [result, setResult] = useState<PublishResult | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [evidence, setEvidence] = useState<EvidenceSource[] | null>(null);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);

  const allWarnings = [...proposal.warnings.map((w) => `AI: ${w}`), ...proposal.systemWarnings.map((w) => `Check: ${w}`)];
  const cited = new Set(proposal.claims.flatMap((c) => c.sourceIds));
  const publishable = proposal.status === 'IN_REVIEW' && proposal.decision === 'PROPOSE_UPDATE';

  const loadEvidence = async () => {
    setEvidenceError(null);
    const r = await call<{ ok: true; sources: EvidenceSource[] }>('getEvidence');
    if (r.ok) setEvidence(r.sources); else setEvidenceError(errorText(r));
  };

  const publish = async () => {
    setPublishing(true);
    setResult(null);
    const r = await call<PublishResult>('approveAndPublish', { proposalId: proposal.proposalId, acknowledgeWarnings: ackWarnings, acknowledgeNewEvidence: ackNewEvidence });
    setPublishing(false);
    if ('outcome' in r) {
      setResult(r);
      if (r.outcome === 'NEEDS_ACK' && r.needs?.includes('newEvidence')) setNeedsNewEvidenceAck(true);
      if (r.outcome !== 'NEEDS_ACK') onChanged();
    } else {
      setResult({ outcome: 'FAILED', message: errorText(r) });
    }
  };

  // A publish left in PUBLISHING (e.g. the function was killed mid-write) blocks the
  // issue and the page banner until someone checks the page and settles the status.
  const repair = async () => {
    setRepairing(true);
    setResult(null);
    const r = await call<PublishResult>('repairPublish', { proposalId: proposal.proposalId });
    setRepairing(false);
    if ('outcome' in r) {
      setResult(r);
      if (r.outcome !== 'IN_PROGRESS') onChanged();
    } else {
      setResult({ outcome: 'FAILED', message: errorText(r) });
    }
  };

  const reject = async () => {
    const r = await call<{ ok: true; message: string } | { ok: false; message: string }>('rejectProposal', { proposalId: proposal.proposalId, reason: rejectReason });
    setRejecting(false);
    setResult({ outcome: r.ok ? 'REJECTED' : 'FAILED', message: 'message' in r ? r.message : errorText(r) });
    onChanged();
  };

  const resultAppearance = (o: string) =>
    o === 'VERIFIED' ? 'success' : o === 'REJECTED' || o === 'NEEDS_ACK' ? 'information' : o === 'CONFLICT' || o === 'STALE_EVIDENCE' || o === 'PUBLISHED_UNVERIFIED' ? 'warning' : 'error';

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Lozenge appearance={STATUS_APPEARANCE[proposal.status]} isBold>{proposal.status.replace('_', ' ')}</Lozenge>
        <Strong>{DECISION_LABEL[proposal.decision]}</Strong>
        <Text><Em>{`${proposal.origin === 'rovo' ? 'Rovo agent' : 'Manual'} draft · ${fmt(proposal.createdAt)} · based on page v${proposal.pageVersionAtDraft}`}</Em></Text>
      </Inline>
      <Text>{proposal.reason}</Text>

      {proposal.decision === 'PROPOSE_UPDATE' && (
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Text>Section:</Text>
            <Strong>{proposal.targetSection}</Strong>
            <Lozenge appearance={proposal.patchMode === 'append' ? 'new' : 'default'}>{proposal.patchMode === 'append' ? 'appends new section' : 'replaces managed section'}</Lozenge>
          </Inline>
          <TextBlock label="Current" text={proposal.oldText} tone="old" />
          <TextBlock label="Proposed" text={proposal.newText} tone="new" />

          <Stack space="space.075">
            <Text><Strong>Evidence-backed claims</Strong></Text>
            {proposal.claims.map((c, i) => (
              <Inline key={i} space="space.100" shouldWrap alignBlock="center">
                <Text>{`• ${c.text}`}</Text>
                <TagGroup>{c.sourceIds.map((id) => <Tag key={id} text={id} />)}</TagGroup>
              </Inline>
            ))}
            {evidence === null ? (
              <Button appearance="subtle" onClick={loadEvidence}>Show cited evidence</Button>
            ) : (
              <EvidenceList sources={evidence} highlight={cited} />
            )}
            {evidenceError && <SectionMessage appearance="error"><Text>{evidenceError}</Text></SectionMessage>}
          </Stack>

          {allWarnings.length > 0 && (
            <SectionMessage appearance="warning" title="Review before publishing">
              <Stack space="space.050">{allWarnings.map((w, i) => <Text key={i}>{`• ${w}`}</Text>)}</Stack>
            </SectionMessage>
          )}
        </Stack>
      )}

      {proposal.lastError && proposal.status !== 'VERIFIED' && (
        <SectionMessage appearance="warning"><Text>{proposal.lastError}</Text></SectionMessage>
      )}

      {proposal.status === 'PUBLISHING' && (
        <SectionMessage appearance="warning" title="Publish not finished">
          <Stack space="space.100">
            <Text>
              {`A publish started ${fmt(proposal.updatedAt ?? proposal.createdAt)} has not finished. If it is still running, wait a moment and click Refresh. ` +
                'If it was interrupted, Check and repair reads the Confluence page and sets the right status. It never writes to the page.'}
            </Text>
            <Inline space="space.100">
              <LoadingButton appearance="primary" isLoading={repairing} onClick={repair}>Check and repair</LoadingButton>
            </Inline>
          </Stack>
        </SectionMessage>
      )}

      {publishable && (
        <Stack space="space.100">
          {allWarnings.length > 0 && (
            <Checkbox label="I reviewed the warnings and the cited evidence" isChecked={ackWarnings} onChange={(e) => setAckWarnings(Boolean(e.target.checked))} />
          )}
          {needsNewEvidenceAck && (
            <Checkbox label="New or edited Jira activity since this draft does not change the proposal" isChecked={ackNewEvidence} onChange={(e) => setAckNewEvidence(Boolean(e.target.checked))} />
          )}
          <Inline space="space.100">
            <LoadingButton appearance="primary" isLoading={publishing} isDisabled={allWarnings.length > 0 && !ackWarnings} onClick={publish}>
              Approve & publish
            </LoadingButton>
            <Button appearance="subtle" onClick={() => setRejecting(!rejecting)}>Reject</Button>
          </Inline>
          {rejecting && (
            <Inline space="space.100" alignBlock="center">
              <Box xcss={{ width: '100%' }}>
                <Textfield name="rejectReason" placeholder="Why is this proposal wrong?" value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} />
              </Box>
              <Button appearance="danger" onClick={reject}>Confirm reject</Button>
            </Inline>
          )}
        </Stack>
      )}

      {result && (
        <SectionMessage appearance={resultAppearance(result.outcome)} title={result.outcome.replace(/_/g, ' ')}>
          <Stack space="space.050">
            <Text>{result.message}</Text>
            {result.pageUrl && <Link href={result.pageUrl} openNewTab>Open the updated page</Link>}
          </Stack>
        </SectionMessage>
      )}
    </Stack>
  );
};

// ── Manual draft (fallback when Rovo is unavailable) ────────────────────────
const ManualDraft = ({ issueKey, onDone }: { issueKey: string; onDone: () => void }) => {
  const [sources, setSources] = useState<EvidenceSource[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [decision, setDecision] = useState<{ label: string; value: string }>({ label: 'Propose update', value: 'PROPOSE_UPDATE' });
  const [targetSection, setTargetSection] = useState('');
  const [newText, setNewText] = useState('');
  const [reason, setReason] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    call<{ ok: true; sources: EvidenceSource[] }>('getEvidence').then((r) => (r.ok ? setSources(r.sources) : setError(errorText(r))));
  }, []);

  const toggle = (id: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(id); else next.delete(id);
    setSelected(next);
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    const isUpdate = decision.value === 'PROPOSE_UPDATE';
    const r = await call<{ ok: true }>('createManualDraft', {
      decision: decision.value,
      reason: reason || (isUpdate ? `Manual documentation update for ${issueKey}` : decision.label),
      targetSection: isUpdate ? targetSection : '',
      newText: isUpdate ? newText : '',
      claims: isUpdate ? [{ text: newText.slice(0, 500), sourceIds: [...selected] }] : [],
      warnings: [],
    });
    setBusy(false);
    if (r.ok) onDone(); else setError(errorText(r));
  };

  if (!sources && !error) return <Spinner label="Loading evidence" />;
  return (
    <Stack space="space.150">
      <SectionMessage appearance="information">
        <Text>Manual drafts pass the same checks as Rovo drafts: every cited source must exist, and secrets and unsupported details are flagged.</Text>
      </SectionMessage>
      <Select
        inputId="decision"
        options={[
          { label: 'Propose update', value: 'PROPOSE_UPDATE' },
          { label: 'No change needed', value: 'NO_CHANGE' },
          { label: 'Needs more context', value: 'NEEDS_CONTEXT' },
        ]}
        value={decision}
        onChange={(opt: { label: string; value: string }) => setDecision(opt)}
      />
      {decision.value === 'PROPOSE_UPDATE' && (
        <Stack space="space.100">
          <Textfield name="targetSection" placeholder="Section heading, e.g. Duplicate request handling" value={targetSection} onChange={(e) => setTargetSection(e.target.value)} />
          <TextArea name="newText" placeholder="Plain text. Blank line = new paragraph, '- ' = bullet." value={newText} onChange={(e) => setNewText(e.target.value)} />
          <Text><Strong>Cite evidence</Strong></Text>
          {(sources ?? []).map((s) => (
            <Checkbox key={s.id} label={`${s.id}: ${s.text.slice(0, 90)}${s.text.length > 90 ? '…' : ''}`} isChecked={selected.has(s.id)} onChange={(e) => toggle(s.id, Boolean(e.target.checked))} />
          ))}
        </Stack>
      )}
      <Textfield name="reason" placeholder="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
      <Inline space="space.100">
        <LoadingButton appearance="primary" isLoading={busy} onClick={submit}>Save draft</LoadingButton>
        <Button appearance="subtle" onClick={onDone}>Cancel</Button>
      </Inline>
    </Stack>
  );
};

// ── History + audit ─────────────────────────────────────────────────────────
const History = ({ proposals, audit }: { proposals: Proposal[]; audit: AuditEntry[] }) => (
  <Tabs id="history">
    <TabList>
      <Tab>Proposals</Tab>
      <Tab>Audit trail</Tab>
    </TabList>
    <TabPanel>
      <DynamicTable
        head={{ cells: [{ key: 'when', content: 'Created' }, { key: 'origin', content: 'Origin' }, { key: 'decision', content: 'Decision' }, { key: 'status', content: 'Status' }, { key: 'ver', content: 'Page version' }] }}
        rows={proposals.map((p) => ({
          key: p.proposalId,
          cells: [
            { key: 'when', content: fmt(p.createdAt) },
            { key: 'origin', content: p.origin },
            { key: 'decision', content: DECISION_LABEL[p.decision] },
            { key: 'status', content: <Lozenge appearance={STATUS_APPEARANCE[p.status]}>{p.status}</Lozenge> },
            { key: 'ver', content: p.publishedPageVersion ? `v${p.pageVersionAtDraft} → v${p.publishedPageVersion}` : `v${p.pageVersionAtDraft}` },
          ],
        }))}
        emptyView={<Text>No proposals yet</Text>}
      />
    </TabPanel>
    <TabPanel>
      <DynamicTable
        head={{ cells: [{ key: 'at', content: 'Time' }, { key: 'action', content: 'Event' }, { key: 'outcome', content: 'Outcome' }, { key: 'ver', content: 'Version' }] }}
        rows={audit.map((a, i) => ({
          key: `${a.at}-${i}`,
          cells: [
            { key: 'at', content: fmt(a.at) },
            { key: 'action', content: a.action.replace(/_/g, ' ').toLowerCase() },
            { key: 'outcome', content: a.errorClass ? `${a.outcome} (${a.errorClass})` : a.outcome },
            { key: 'ver', content: a.fromVersion !== undefined ? `v${a.fromVersion}${a.toVersion !== undefined ? ` → v${a.toVersion}` : ''}` : '' },
          ],
        }))}
        emptyView={<Text>No activity yet</Text>}
      />
    </TabPanel>
  </Tabs>
);

// ── App shell ───────────────────────────────────────────────────────────────
const App = () => {
  const [state, setState] = useState<PanelState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rovoEnabled, setRovoEnabled] = useState<boolean | null>(null);
  const [rovoOpened, setRovoOpened] = useState(false);
  const [manual, setManual] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [waitingForRovo, setWaitingForRovo] = useState(false);
  /** Newest proposal ID when Rovo was opened; a different one means the agent saved a draft. */
  const proposalAtOpen = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    const r = await call<PanelState>('getPanelState');
    setRefreshing(false);
    if (r.ok) { setState(r); setLoadError(null); } else setLoadError(errorText(r));
  }, []);

  useEffect(() => {
    refresh();
    rovo.isEnabled().then(setRovoEnabled).catch(() => setRovoEnabled(false));
  }, [refresh]);

  // Stop waiting as soon as the agent's draft shows up.
  const newestId = state?.proposals[0]?.proposalId ?? null;
  useEffect(() => {
    if (waitingForRovo && newestId !== proposalAtOpen.current) setWaitingForRovo(false);
  }, [waitingForRovo, newestId]);

  // While waiting, refresh quietly so the reviewer never has to click Refresh.
  useEffect(() => {
    if (!waitingForRovo) return undefined;
    let polls = 0;
    const timer = setInterval(() => {
      polls += 1;
      if (polls > POLL_LIMIT) {
        clearInterval(timer);
        setWaitingForRovo(false);
        return;
      }
      call<PanelState>('getPanelState').then((r) => { if (r.ok) setState(r); });
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [waitingForRovo]);

  const openRovo = async () => {
    if (!state?.mapping) return;
    const resolved = Boolean(state.candidate?.resolvedAt) || state.issue.statusCategory === 'done';
    // Only identifiers go into the prompt; the agent fetches content through its read-only tool.
    await rovo.open({
      type: 'forge',
      agentKey: state.agent.key,
      agentName: state.agent.name,
      prompt:
        `${resolved ? `Jira issue ${state.issue.key} is resolved. ` : ''}` +
        `Analyze Jira issue ${state.issue.key} against its linked Confluence page ${state.mapping.pageId}. ` +
        'Call read-docsync-context, decide PROPOSE_UPDATE, NO_CHANGE or NEEDS_CONTEXT, and save the result with save-docsync-draft.',
    });
    proposalAtOpen.current = state.proposals[0]?.proposalId ?? null;
    setRovoOpened(true);
    setWaitingForRovo(true);
  };

  if (loadError) {
    return (
      <SectionMessage appearance="error" title="DocSync AI could not load">
        <Stack space="space.100">
          <Text>{loadError}</Text>
          <Button onClick={refresh}>Retry</Button>
        </Stack>
      </SectionMessage>
    );
  }
  if (!state) return <Spinner label="Loading DocSync AI" />;

  const active = state.proposals.find((p) => p.status === 'IN_REVIEW' || p.status === 'INFO' || p.status === 'PUBLISHING');
  const latest = active ?? state.proposals[0];
  const canAnalyze = Boolean(state.mapping && state.page && state.page.allowed);
  const inReview = active?.status === 'IN_REVIEW' || active?.status === 'PUBLISHING';
  // Resolved, linked, and nothing waiting for review yet: lead with the one-click draft.
  const resolvedNeedsDraft = Boolean(state.candidate?.resolvedAt) && canAnalyze && !inReview && !manual;

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Heading size="small">{`Docs impact for ${state.issue.key}`}</Heading>
        <Lozenge appearance={state.issue.statusCategory === 'done' ? 'success' : 'inprogress'}>{state.issue.status}</Lozenge>
        <LoadingButton appearance="subtle" isLoading={refreshing} onClick={refresh}>Refresh</LoadingButton>
      </Inline>

      {resolvedNeedsDraft && (
        <SectionMessage appearance="discovery" title={`${state.issue.key} is resolved: check the documentation now`}>
          <Stack space="space.100">
            <Text>
              {`This issue was resolved ${fmt(state.candidate?.resolvedAt)}.` +
                (state.pageNotice === 'ISSUE_RESOLVED' ? ` Readers of "${state.page?.title ?? 'the linked page'}" are told an update is being checked.` : '') +
                ' Draft the update now, so it only needs your approval.'}
            </Text>
            <Inline space="space.100">
              {rovoEnabled && <Button appearance="primary" onClick={openRovo}>Draft with Rovo</Button>}
              <Button appearance={rovoEnabled ? 'default' : 'primary'} onClick={() => setManual(true)}>Write draft manually</Button>
            </Inline>
          </Stack>
        </SectionMessage>
      )}

      {!resolvedNeedsDraft && state.candidate && state.candidate.pendingChanges > 0 && (
        <SectionMessage appearance="discovery" title="Documentation may be out of date">
          <Text>{`${state.candidate.pendingChanges} relevant Jira change(s) since the last review (latest ${fmt(state.candidate.lastEventAt)}). Run an analysis to check the linked page.`}</Text>
        </SectionMessage>
      )}

      <PageLink state={state} onChanged={refresh} />

      {state.mapping && state.pageNotice !== 'UNKNOWN' && (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text>Confluence readers see:</Text>
          {state.pageNotice === 'NONE'
            ? <Lozenge>no pending notice</Lozenge>
            : <Lozenge appearance={state.pageNotice === 'PENDING_REVIEW' ? 'inprogress' : 'new'}>{NOTICE_LABEL[state.pageNotice]}</Lozenge>}
        </Inline>
      )}

      {state.allowlistError && (
        <SectionMessage appearance="error" title="Space allowlist misconfigured">
          <Text>{state.allowlistError}</Text>
        </SectionMessage>
      )}

      {!state.allowlistConfigured && (
        <Text><Em>No Confluence space allowlist is configured, so any page you can edit may be linked. Admins can restrict this with the DOCSYNC_ALLOWED_SPACE_IDS variable.</Em></Text>
      )}

      {canAnalyze && !manual && !resolvedNeedsDraft && (
        <Stack space="space.100">
          <Inline space="space.100" shouldWrap>
            {rovoEnabled && <Button appearance="primary" onClick={openRovo}>Analyze with Rovo</Button>}
            <Button appearance={rovoEnabled ? 'default' : 'primary'} onClick={() => setManual(true)}>Write draft manually</Button>
          </Inline>
          {rovoEnabled === false && <Text><Em>Rovo is not enabled on this site, so use the manual draft. It goes through the same checks.</Em></Text>}
        </Stack>
      )}

      {rovoOpened && (
        <SectionMessage appearance="information">
          <Inline space="space.100" alignBlock="center">
            {waitingForRovo && <Spinner size="small" label="Waiting for the Rovo draft" />}
            <Text>
              {waitingForRovo
                ? 'The DocSync Analyst agent is working in the Rovo chat. Its draft will appear here automatically. The agent cannot publish anything.'
                : 'Rovo finished, or stopped responding. If no new draft appears below, click Refresh.'}
            </Text>
          </Inline>
        </SectionMessage>
      )}

      {manual && <ManualDraft issueKey={state.issue.key} onDone={() => { setManual(false); refresh(); }} />}

      {latest && <ProposalReview key={latest.proposalId} proposal={latest} onChanged={refresh} />}

      {(state.proposals.length > 0 || state.audit.length > 0) && <History proposals={state.proposals} audit={state.audit} />}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
