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
  method: 'GET' | 'PUT';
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
  faults: Fault[] = [];
  calls: Array<{ product: string; method: string; path: string; body?: string }> = [];

  get puts() {
    return this.calls.filter((c) => c.method === 'PUT');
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
    if (path.startsWith(`/rest/api/3/issue/${key}?`)) return response(200, this.issue);
    if (path.startsWith(`/rest/api/3/issue/${key}/comment`)) {
      const startAt = Number(/startAt=(\d+)/.exec(path)?.[1] ?? 0);
      return response(200, { comments: this.comments.slice(startAt, startAt + 50), total: this.comments.length });
    }
    if (path.startsWith(`/rest/api/3/issue/${key}/changelog`)) return response(200, { values: this.changelog, isLast: true });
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
    if (method === 'GET') return response(200, this.pageJson());
    if (method === 'PUT') {
      const payload = JSON.parse(init!.body!);
      if (payload.version.number !== this.page.version + 1) return response(409, { message: 'Version conflict' });
      this.applyPut(init!.body!);
      return response(200, this.pageJson());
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
