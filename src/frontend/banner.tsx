/**
 * DocSync AI: Confluence page banner (UI Kit).
 *
 * Tells page readers that a linked Jira issue changed what this page describes
 * and that a documentation update is on its way. It renders nothing when no
 * update is pending. Only validated issue keys and known states reach this
 * component (see services/pageNotice.ts), so no stored text is displayed as-is.
 */
import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Button, Inline, Link, SectionMessage, Stack, Text } from '@forge/react';
import { invoke } from '@forge/bridge';

type NoticeState = 'ISSUE_RESOLVED' | 'PENDING_REVIEW' | 'NEEDS_CONTEXT' | 'NEEDS_RERUN';
interface NoticeView { issueKey: string; state: NoticeState; updatedAt: string; issueUrl: string | null }
type NoticeResponse = { ok: true; notices: NoticeView[] } | { ok: false; error?: string };

const MESSAGE: Record<NoticeState, (key: string) => string> = {
  ISSUE_RESOLVED: (key) => `${key} was resolved and may change what this page describes. DocSync AI is checking whether it needs an update.`,
  PENDING_REVIEW: (key) => `${key} changed how this works. An evidence-checked update to this page is waiting for review in Jira.`,
  NEEDS_CONTEXT: (key) => `${key} may affect this page, but more details are needed in Jira before it can be updated.`,
  NEEDS_RERUN: (key) => `An update from ${key} is being re-checked because the page or the issue changed after it was drafted.`,
};

/** invoke() returns the body directly unless metadata was requested; unwrap both shapes. */
async function call<T>(key: string): Promise<T> {
  const r = (await invoke<T>(key, {})) as unknown;
  if (r && typeof r === 'object' && 'body' in r && 'metadata' in r) return (r as { body: T }).body;
  return r as T;
}

const Banner = () => {
  const [notices, setNotices] = useState<NoticeView[]>([]);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    // A failed lookup simply shows no banner: the page itself must never be disturbed.
    call<NoticeResponse>('getPageNotice')
      .then((r) => setNotices(r.ok ? r.notices : []))
      .catch(() => setNotices([]));
  }, []);

  if (hidden || notices.length === 0) return null;

  const pendingReview = notices.some((n) => n.state === 'PENDING_REVIEW');
  return (
    <SectionMessage
      appearance={pendingReview ? 'warning' : 'information'}
      title={notices.length === 1 ? 'Documentation update pending' : `${notices.length} documentation updates pending`}
    >
      <Stack space="space.075">
        {notices.map((n) => (
          <Inline key={n.issueKey} space="space.100" alignBlock="center" shouldWrap>
            <Text>{MESSAGE[n.state](n.issueKey)}</Text>
            {n.issueUrl && <Link href={n.issueUrl} openNewTab>{`Open ${n.issueKey}`}</Link>}
          </Inline>
        ))}
        <Inline>
          <Button appearance="subtle" onClick={() => setHidden(true)}>Hide</Button>
        </Inline>
      </Stack>
    </SectionMessage>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <Banner />
  </React.StrictMode>,
);
