/**
 * Local stand-in for @forge/api. With the environment variables from
 * local/README.md it calls the REAL site using your API token; without them it
 * uses the in-memory sample data from the tests.
 */
import type { RequestInitLite } from '../src/services/http';
import { FakeAtlassian } from '../tests/helpers/fakeAtlassian';

const env = process.env;
const host = (env.ATLASSIAN_SITE ?? '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
export const real = Boolean(host);
export const site = real ? host : 'sample data';
const fake = new FakeAtlassian();
export const issueKey: string = real ? env.LIVE_ISSUE! : fake.issue.key;
export const pageId: string = real ? env.LIVE_PAGE_ID! : fake.page.id;

const auth = 'Basic ' + Buffer.from(`${env.ATLASSIAN_EMAIL}:${env.ATLASSIAN_API_TOKEN}`).toString('base64');
// Only the test issue and the test page may be changed, whatever the panel is asked to do.
const writable = [`/wiki/api/v2/pages/${pageId}`, `/rest/api/3/issue/${issueKey}/comment`];

export async function send(product: 'jira' | 'confluence', path: string, init: RequestInitLite = {}) {
  const method = init.method ?? 'GET';
  if (method !== 'GET' && !writable.some((p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}?`))) {
    throw new Error(`Local test page: refused to change ${path}`);
  }
  if (real) {
    return fetch(`https://${host}${path}`, {
      method,
      headers: { Authorization: auth, Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      body: init.body,
      signal: AbortSignal.timeout(20_000),
    });
  }
  if (product === 'jira' && method === 'POST') {
    const at = new Date().toISOString();
    fake.comments.push({ id: String(90000 + fake.comments.length), author: { displayName: 'You' }, created: at, updated: at, body: JSON.parse(init.body!).body });
    return new Response('{}', { status: 201 });
  }
  return product === 'jira' ? fake.jira(path, init) : fake.confluence(path, init);
}

const client = {
  requestJira: (path: string, init?: RequestInitLite) => send('jira', path, init),
  requestConfluence: (path: string, init?: RequestInitLite) => send('confluence', path, init),
};
export const assumeTrustedRoute = (path: string) => path;
export default { asUser: () => client, asApp: () => client };
