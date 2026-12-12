import { describe, expect, it } from 'vitest';
import { adfToText } from '../../src/lib/adf';
import { isIssueKey, parsePageRef, slugify } from '../../src/lib/ids';
import { canonicalJson } from '../../src/lib/hash';
import { decodeEntities, escapeXml, storageToText } from '../../src/lib/text';

describe('ids', () => {
  it('accepts real issue keys and rejects path tricks', () => {
    expect(isIssueKey('SHOP-105')).toBe(true);
    expect(isIssueKey('AB_2-1')).toBe(true);
    for (const bad of ['shop-105', 'SHOP-0', 'SHOP-105/../x', 'SHOP-105?expand=1', '', 'SHOP']) {
      expect(isIssueKey(bad)).toBe(false);
    }
  });

  it('parses page IDs from IDs and URLs', () => {
    expect(parsePageRef('65601')).toBe('65601');
    expect(parsePageRef(' https://x.atlassian.net/wiki/spaces/PAY/pages/65601/Payment+Guide ')).toBe('65601');
    expect(parsePageRef('https://x.atlassian.net/wiki/pages/viewpage.action?pageId=65601')).toBe('65601');
    expect(parsePageRef('https://x.atlassian.net/wiki/spaces/PAY/overview')).toBeNull();
    expect(parsePageRef('65601; DROP')).toBeNull();
  });

  it('slugifies section titles deterministically', () => {
    expect(slugify('Duplicate request handling')).toBe('duplicate-request-handling');
    expect(slugify('  Retries & Idempotency!! ')).toBe('retries-idempotency');
    expect(slugify('***')).toBe('docsync-update');
    expect(slugify('x'.repeat(100)).length).toBeLessThanOrEqual(60);
  });
});

describe('adfToText', () => {
  it('flattens paragraphs, lists, mentions and code', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Hello ' }, { type: 'mention', attrs: { text: '@Lee' } }] },
        { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] }] },
        { type: 'codeBlock', content: [{ type: 'text', text: 'Idempotency-Key: abc' }] },
      ],
    };
    const text = adfToText(doc);
    expect(text).toContain('Hello @Lee');
    expect(text).toContain('- one');
    expect(text).toContain('Idempotency-Key: abc');
  });

  it('tolerates null, strings and unknown nodes', () => {
    expect(adfToText(null)).toBe('');
    expect(adfToText('plain')).toBe('plain');
    expect(adfToText({ type: 'futureNode', content: [{ type: 'text', text: 'kept' }] })).toBe('kept');
  });
});

describe('text helpers', () => {
  it('escapes and decodes XML', () => {
    expect(escapeXml(`<ac:macro a="1">&'`)).toBe('&lt;ac:macro a=&quot;1&quot;&gt;&amp;&#39;');
    expect(decodeEntities('a &amp; b &lt; c &#39; &#x41;')).toBe("a & b < c ' A");
  });

  it('converts storage XHTML to comparable text', () => {
    expect(storageToText('<p>One</p><ul><li>A</li><li>B</li></ul><p>x&nbsp;y</p>')).toBe('One\n- A\n- B\nx y');
  });

  it('canonical JSON ignores key order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  });
});
