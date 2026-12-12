#!/usr/bin/env node
/**
 * Seeds the synthetic SHOP-105 demo on an Atlassian site:
 *   - a Jira issue with the full comment history (incl. a restricted comment,
 *     an unrelated comment and a prompt-injection attempt), transitioned to Done
 *   - a Confluence "Payment Processing Guide" page with a macro and a table
 *
 * Credentials come ONLY from environment variables, so they never enter source
 * control or chat logs. Run it in your own terminal:
 *
 *   $env:ATLASSIAN_SITE      = "one-atlas-gvrc.atlassian.net"
 *   $env:ATLASSIAN_EMAIL     = "you@example.com"
 *   $env:ATLASSIAN_API_TOKEN = "<token from id.atlassian.com/manage/api-tokens>"
 *   $env:JIRA_PROJECT        = "SHOP"     # optional, default SHOP (created if missing)
 *   $env:CONFLUENCE_SPACE    = "PAY"      # optional space KEY; default: first global space
 *   node scripts/seed-demo.mjs
 *
 * All data is synthetic. Safe to re-run: each run creates a fresh issue and page.
 */
import { readFileSync } from 'node:fs';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/SHOP-105.json', import.meta.url), 'utf8'));

const site = (process.env.ATLASSIAN_SITE ?? '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const email = process.env.ATLASSIAN_EMAIL ?? '';
const token = process.env.ATLASSIAN_API_TOKEN ?? '';
const projectKey = (process.env.JIRA_PROJECT ?? 'SHOP').toUpperCase();
const spaceKey = process.env.CONFLUENCE_SPACE ?? '';

if (!site || !email || !token) {
  console.error('Set ATLASSIAN_SITE, ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN first (see the header of this file).');
  process.exit(1);
}

const base = `https://${site}`;
const auth = 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64');

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: auth, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  return { ok: res.ok, status: res.status, json, text };
}

function must(r, what) {
  if (!r.ok) {
    console.error(`✖ ${what} failed: HTTP ${r.status} ${r.text.slice(0, 400)}`);
    process.exit(1);
  }
  return r.json;
}

const step = (msg) => console.log(`• ${msg}`);

// ── Jira ─────────────────────────────────────────────────────────────────────
const me = must(await api('GET', '/rest/api/3/myself'), 'Read current user');
step(`Authenticated as ${me.displayName}`);

let project = await api('GET', `/rest/api/3/project/${projectKey}`);
if (project.status === 404) {
  step(`Creating Jira project ${projectKey}…`);
  const created = await api('POST', '/rest/api/3/project', {
    key: projectKey,
    name: 'Shop (DocSync demo)',
    projectTypeKey: 'software',
    projectTemplateKey: 'com.pyxis.greenhopper.jira:gh-simplified-kanban-classic',
    leadAccountId: me.accountId,
    assigneeType: 'UNASSIGNED',
  });
  if (!created.ok) {
    console.error(`✖ Could not create project ${projectKey} (HTTP ${created.status}). Create a Jira software project with key ${projectKey} in the UI, then re-run.`);
    console.error(created.text.slice(0, 400));
    process.exit(1);
  }
  project = await api('GET', `/rest/api/3/project/${projectKey}`);
}
const projectJson = must(project, 'Read project');
const issueTypes = (projectJson.issueTypes ?? []).filter((t) => !t.subtask);
const issueType = issueTypes.find((t) => t.name === 'Bug') ?? issueTypes.find((t) => t.name === 'Task') ?? issueTypes[0];
if (!issueType) {
  console.error('✖ Project has no usable issue types.');
  process.exit(1);
}

const issue = must(
  await api('POST', '/rest/api/3/issue', {
    fields: {
      project: { key: projectKey },
      issuetype: { id: issueType.id },
      summary: fixture.issue.fields.summary,
      description: fixture.issue.fields.description,
      labels: ['docsync-demo'],
    },
  }),
  'Create issue',
);
step(`Created ${issue.key} (${issueType.name})`);

for (const c of fixture.comments) {
  const author = c.author.displayName;
  const body = structuredClone(c.body);
  // Jira records the API caller as the author, so the persona goes in the text.
  body.content[0].content.unshift({ type: 'text', text: `[${author}] `, marks: [{ type: 'strong' }] });
  const payload = { body, ...(c.visibility ? { visibility: c.visibility } : {}) };
  let r = await api('POST', `/rest/api/3/issue/${issue.key}/comment`, payload);
  if (!r.ok && c.visibility) {
    step(`Restricted comment not allowed for role "${c.visibility.value}" (HTTP ${r.status}); skipping it.`);
    continue;
  }
  must(r, `Add comment from ${author}`);
}
step(`Added ${fixture.comments.length} comments (synthetic personas)`);

const transitions = must(await api('GET', `/rest/api/3/issue/${issue.key}/transitions`), 'Read transitions').transitions ?? [];
const done = transitions.find((t) => t.to?.statusCategory?.key === 'done');
if (done) {
  must(await api('POST', `/rest/api/3/issue/${issue.key}/transitions`, { transition: { id: done.id } }), 'Transition to Done');
  step(`Transitioned ${issue.key} to "${done.to.name}"`);
} else {
  step('No direct transition to a Done status found; move the issue to Done manually.');
}

// ── Confluence ───────────────────────────────────────────────────────────────
let space;
if (spaceKey) {
  const r = must(await api('GET', `/wiki/api/v2/spaces?keys=${encodeURIComponent(spaceKey)}`), 'Find space');
  space = r.results?.[0];
} else {
  const r = must(await api('GET', '/wiki/api/v2/spaces?type=global&limit=25'), 'List spaces');
  space = r.results?.[0];
}
if (!space) {
  console.error('✖ No Confluence space found. Create one (or set CONFLUENCE_SPACE) and re-run.');
  process.exit(1);
}

const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
const page = must(
  await api('POST', '/wiki/api/v2/pages', {
    spaceId: space.id,
    status: 'current',
    title: `Payment Processing Guide (DocSync demo ${stamp})`,
    body: { representation: 'storage', value: fixture.page.body },
  }),
  'Create Confluence page',
);
const pageUrl = page._links?.base && page._links?.webui ? page._links.base + page._links.webui : `${base}/wiki/pages/viewpage.action?pageId=${page.id}`;
step(`Created Confluence page ${page.id} in space ${space.key} (spaceId ${space.id})`);

console.log(`
✔ Demo data ready
  Jira issue:       ${base}/browse/${issue.key}
  Confluence page:  ${pageUrl}
  Page ID:          ${page.id}
  Space ID:         ${space.id}   (for the optional allowlist:
                    forge variables set -e development DOCSYNC_ALLOWED_SPACE_IDS ${space.id})

Next: open the Jira issue, find the "DocSync AI" panel, paste the page URL and click "Link page".`);
