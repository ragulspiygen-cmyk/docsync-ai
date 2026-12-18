/**
 * Structural safety checks on manifest.yml: the agent must never be given a
 * tool that can write to Confluence, and scopes must stay minimal.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const manifest = parse(readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8'));

describe('manifest safety', () => {
  it('gives the agent only the read and save-draft actions', () => {
    const agent = manifest.modules['rovo:agent'][0];
    expect(agent.actions).toEqual(['read-docsync-context', 'save-docsync-draft']);
    const actionFunctions = manifest.modules.action.map((a: { function: string }) => a.function);
    expect(actionFunctions).toEqual(['readContextFn', 'saveDraftFn']);
    // The publisher lives only behind the UI resolver.
    const handlers = Object.fromEntries(manifest.modules.function.map((f: { key: string; handler: string }) => [f.key, f.handler]));
    expect(handlers.readContextFn).toBe('index.readContext');
    expect(handlers.saveDraftFn).toBe('index.saveDraft');
  });

  it('keeps action inputs within the 10-input limit', () => {
    for (const action of manifest.modules.action) {
      expect(Object.keys(action.inputs).length).toBeLessThanOrEqual(10);
    }
  });

  it('requests only the minimal scopes', () => {
    expect([...manifest.permissions.scopes].sort()).toEqual(['read:jira-work', 'read:page:confluence', 'storage:app', 'write:page:confluence']);
  });

  it('is a Jira-required, Confluence-optional multi-app', () => {
    expect(manifest.app.compatibility).toEqual({ jira: { required: true }, confluence: { required: false } });
  });

  it('agent name fits the 30-char limit', () => {
    expect(manifest.modules['rovo:agent'][0].name.length).toBeLessThanOrEqual(30);
  });
});

describe('Confluence page banner', () => {
  it('is a UI Kit page banner backed by the same resolver', () => {
    const [banner] = manifest.modules['confluence:pageBanner'];
    expect(banner).toMatchObject({ key: 'docsync-page-banner', resource: 'banner', render: 'native', resolver: { function: 'resolver' } });
    const resource = manifest.resources.find((r: { key: string }) => r.key === 'banner');
    expect(resource.path).toBe('src/frontend/banner.tsx');
  });

  it('adds no scope and no agent tool', () => {
    expect(manifest.modules['rovo:agent'][0].actions).toHaveLength(2);
    expect(manifest.permissions.scopes).toHaveLength(4);
  });
});

describe('action handlers expose no write path', () => {
  it('rovoTools does not import the publisher or the Confluence writer', () => {
    const src = readFileSync(new URL('../../src/actions/rovoTools.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/publisher/);
    expect(src).not.toMatch(/putPage/);
  });

  it('the page notice module cannot write page content', () => {
    const src = readFileSync(new URL('../../src/services/pageNotice.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/putPage|body-format|representation/);
  });
});
