/**
 * Production ProductHttp backed by @forge/api.
 *
 * asUser(): Jira and Confluence enforce the current user's own permissions, so
 * a user can never read or publish anything through DocSync AI that they could
 * not read or edit directly. This is the default for every user-facing call.
 *
 * asApp(): used only by the event trigger, which has no user. Its single
 * product call writes the DocSync notice property on the linked page when an
 * issue is resolved. It never reads or changes page content.
 */
import api, { assumeTrustedRoute } from '@forge/api';
import type { HttpResponse, ProductHttp, RequestInitLite } from './http';

function toInit(init?: RequestInitLite) {
  return {
    method: init?.method ?? 'GET',
    headers: { Accept: 'application/json', ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers },
    ...(init?.body ? { body: init.body } : {}),
  };
}

export function userHttp(): ProductHttp {
  return {
    jira: (path, init) => api.asUser().requestJira(assumeTrustedRoute(path), toInit(init)) as Promise<HttpResponse>,
    confluence: (path, init) => api.asUser().requestConfluence(assumeTrustedRoute(path), toInit(init)) as Promise<HttpResponse>,
  };
}

export function appHttp(): ProductHttp {
  return {
    jira: (path, init) => api.asApp().requestJira(assumeTrustedRoute(path), toInit(init)) as Promise<HttpResponse>,
    confluence: (path, init) => api.asApp().requestConfluence(assumeTrustedRoute(path), toInit(init)) as Promise<HttpResponse>,
  };
}
