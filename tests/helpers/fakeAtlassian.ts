/**
 * In-memory fake of the Jira + Confluence REST endpoints DocSync AI uses.
 * It implements ProductHttp, so tests exercise the real services end to end.
 *
 * Failure injection: queue a fault for the next matching request, optionally
 * marking it "applied", i.e. the server performed the write but the client saw
 * an error (models a timeout after a successful PUT).
 */
import fixture from '../../fixtures/SHOP-105.json';
import type { HttpResponse, ProductHttp, RequestInitLite } from '../../src/services/http';

type Json = Record<string, any>;

interface Fault {
  product: 'jira' | 'confluence';
  method: 'GET' | 'PUT' | 'POST' | 'DELETE';
  match?: RegExp;
  status: number; // 0 = network error (throws)
  applied?: boolean;
}

function response(status: number, body: unknown): HttpResponse {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => JSON.parse(text),
    text: async () => text,
    headers: { get: () => null },
  };
}

export class FakeAtlassian implements ProductHttp {
  issue: Json = structuredClone(fixture.issue);
  comments: Json[] = structuredClone(fixture.comments);
  changelog: Json[] = structuredClone(fixture.changelog);
  page: { id: string; title: string; spaceId: string; status: string; version: number; body: string } = structuredClone(fixture.page);
  forbiddenPage = false;
  /** Page content properties (the DocSync notice lives here). Writing them never bumps the page version. */
  properties = new Map<string, { id: string; key: string; value: unknown; version: number }>();
  /** The caller may read the page but not change its properties (no edit permission). */
  forbiddenPropertyWrites = false;
  private nextPropertyId = 900;
  /** Whether the calling user holds EDIT_ISSUES on the issue. */
  canEditIssue = true;
  faults: Fault[] = [];
  calls: Array<{ product: string; method: string; path: string; body?: string }> = [];

  /** Writes to page content only; notice-property writes are counted separately. */
  get puts() {
    return this.calls.filter((c) => c.method === 'PUT' && !c.path.includes('/properties'));
  }

  get propertyWrites() {
    return this.calls.filter((c) => c.method !== 'GET' && c.path.includes('/properties'));
  }

  /** The DocSync notice value currently stored on the page, if any. */
  notice(): { entries: Array<{ issueKey: string; state: string }> } | undefined {
    return this.properties.get('docsync-ai-notice')?.value as { entries: Array<{ issueKey: string; state: string }> } | undefined;
  }

  fail(f: Fault) {
    this.faults.push(f);
  }

  /** Simulates a human editing the page in Confluence. */
  editPageExternally(newBody: string) {
    this.page = { ...this.page, body: newBody, version: this.page.version + 1 };
  }

  private takeFault(product: 'jira' | 'confluence', method: string, path: string): Fault | undefined {
    const i = this.faults.findIndex((f) => f.product === product && f.method === method && (!f.match || f.match.test(path)));
    return i >= 0 ? this.faults.splice(i, 1)[0] : undefined;
  }

  async jira(path: string, init?: RequestInitLite): Promise<HttpResponse> {
    const method = init?.method ?? 'GET';
    this.calls.push({ product: 'jira', method, path });
    const fault = this.takeFault('jira', method, path);
    if (fault) {
      if (fault.status === 0) throw new Error('socket hang up');
      return response(fault.status, { errorMessages: ['injected'] });
    }
    const key = this.issue.key;
    if (path.startsWith('/rest/api/3/mypermissions?')) {
      if (!path.includes(`issueKey=${key}`)) return response(404, { errorMessages: ['Issue does not exist'] });
      return response(200, { permissions: { EDIT_ISSUES: { key: 'EDIT_ISSUES', havePermission: this.canEditIssue } } });
    }
    if (path.startsWith(`/rest/api/3/issue/${key}?`)) return response(200, this.issue);
    if (path.startsWith(`/rest/api/3/issue/${key}/comment`)) {
      const startAt = Number(/startAt=(\d+)/.exec(path)?.[1] ?? 0);
      return response(200, { comments: this.comments.slice(startAt, startAt + 50), total: this.comments.length });
    }
    if (path.startsWith(`/rest/api/3/issue/${key}/changelog`)) {
      const startAt = Number(/startAt=(\d+)/.exec(path)?.[1] ?? 0);
      const values = this.changelog.slice(startAt, startAt + 50);
      return response(200, { values, total: this.changelog.length, isLast: startAt + values.length >= this.changelog.length });
    }
    return response(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
  }

  async confluence(path: string, init?: RequestInitLite): Promise<HttpResponse> {
    const method = init?.method ?? 'GET';
    this.calls.push({ product: 'confluence', method, path, body: init?.body });
    const fault = this.takeFault('confluence', method, path);
    if (fault?.applied && method === 'PUT') this.applyPut(init!.body!);
    if (fault) {
      if (fault.status === 0) throw new Error('timeout');
      return response(fault.status, { message: 'injected' });
    }
    const m = /^\/wiki\/api\/v2\/pages\/(\d+)/.exec(path);
    if (!m || m[1] !== this.page.id) return response(404, { message: 'Page not found' });
    if (this.forbiddenPage) return response(403, { message: 'Forbidden' });
    if (path.includes('/properties')) return this.handleProperty(method, path, init?.body);
    if (method === 'GET') return response(200, this.pageJson());
    if (method === 'PUT') {
      const payload = JSON.parse(init!.body!);
      if (payload.version.number !== this.page.version + 1) return response(409, { message: 'Version conflict' });
      this.applyPut(init!.body!);
      return response(200, this.pageJson());
    }
    return response(405, {});
  }

  private handleProperty(method: string, path: string, body?: string): HttpResponse {
    const json = (p: { id: string; key: string; value: unknown; version: number }) => ({ id: p.id, key: p.key, value: p.value, version: { number: p.version } });
    if (method === 'GET') {
      const key = decodeURIComponent(/[?&]key=([^&]+)/.exec(path)?.[1] ?? '');
      const found = this.properties.get(key);
      return response(200, { results: found ? [json(found)] : [] });
    }
    if (this.forbiddenPropertyWrites) return response(403, { message: 'Forbidden' });
    const byId = /\/properties\/(\d+)$/.exec(path)?.[1];
    const existing = [...this.properties.values()].find((p) => p.id === byId);
    if (method === 'POST') {
      const payload = JSON.parse(body!);
      if (this.properties.has(payload.key)) return response(409, { message: 'Property already exists' });
      const created = { id: String(++this.nextPropertyId), key: payload.key, value: payload.value, version: 1 };
      this.properties.set(payload.key, created);
      return response(200, json(created));
    }
    if (!existing) return response(404, { message: 'Property not found' });
    if (method === 'PUT') {
      const payload = JSON.parse(body!);
      if (payload.version?.number !== existing.version + 1) return response(409, { message: 'Version conflict' });
      const updated = { ...existing, value: payload.value, version: existing.version + 1 };
      this.properties.set(existing.key, updated);
      return response(200, json(updated));
    }
    if (method === 'DELETE') {
      this.properties.delete(existing.key);
      return response(204, '');
    }
    return response(405, {});
  }

  private applyPut(body: string) {
    const payload = JSON.parse(body);
    this.page = { ...this.page, title: payload.title, body: payload.body.value, version: payload.version.number };
  }

  private pageJson() {
    return {
      id: this.page.id,
      title: this.page.title,
      spaceId: this.page.spaceId,
      status: this.page.status,
      version: { number: this.page.version },
      body: { storage: { representation: 'storage', value: this.page.body } },
      _links: { base: 'https://example.atlassian.net/wiki', webui: `/spaces/PAY/pages/${this.page.id}` },
    };
  }
}

export { fixture };
