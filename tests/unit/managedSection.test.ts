import { describe, expect, it } from 'vitest';
import {
  anchorMacro,
  applyManagedPatch,
  currentSectionText,
  listManagedSlugs,
  locateSection,
  verifySection,
} from '../../src/domain/managedSection';
import { fixture } from '../helpers/fakeAtlassian';

const meta = { issueKey: 'SHOP-105', approvedAtIso: '2026-12-12T10:00:00.000Z' };
const body = fixture.page.body;

describe('managed section patching', () => {
  it('appends a new section without touching existing content, macros or tables', () => {
    const r = applyManagedPatch(body, { targetSection: 'Duplicate request handling', newText: 'Line one.', ...meta });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.mode).toBe('append');
    expect(r.body.startsWith(body)).toBe(true); // byte-identical prefix
    expect(r.body).toContain('ac:macro-id="a1b2"'); // existing macro untouched
    expect(r.body).toContain('<td>/v1/payments</td>'); // table untouched
    expect(listManagedSlugs(r.body)).toEqual(['duplicate-request-handling']);
  });

  it('replaces only the managed region on a second update', () => {
    const first = applyManagedPatch(body, { targetSection: 'Duplicate request handling', newText: 'Old text.', ...meta });
    if (!first.ok) throw new Error(first.reason);
    const withTail = first.body + '<p>Footer written by a human later.</p>';
    const second = applyManagedPatch(withTail, { targetSection: 'Duplicate request handling', newText: 'New text.', ...meta });
    if (!second.ok) throw new Error(second.reason);
    expect(second.mode).toBe('replace');
    expect(second.body).toContain('New text.');
    expect(second.body).not.toContain('Old text.');
    expect(second.body.endsWith('<p>Footer written by a human later.</p>')).toBe(true);
    expect(second.body.startsWith(body)).toBe(true);
  });

  it('escapes AI text, so it cannot inject macros or markup', () => {
    const evil = '<ac:structured-macro ac:name="html"><ac:plain-text-body><![CDATA[<script>x()</script>]]></ac:plain-text-body></ac:structured-macro>';
    const r = applyManagedPatch(body, { targetSection: 'Sec', newText: evil, ...meta });
    if (!r.ok) throw new Error(r.reason);
    const added = r.body.slice(body.length);
    expect(added).not.toContain('<ac:structured-macro ac:name="html"');
    expect(added).not.toContain('<script>');
    expect(added).toContain('&lt;script&gt;');
  });

  it('renders paragraphs and bullet lists', () => {
    const r = applyManagedPatch('', { targetSection: 'S', newText: 'Para one\nsame para\n\n- a\n- b', ...meta });
    if (!r.ok) throw new Error(r.reason);
    expect(r.body).toContain('<p>Para one<br />same para</p>');
    expect(r.body).toContain('<ul><li>a</li><li>b</li></ul>');
    expect(r.expectedSectionText).toContain('- a');
  });

  it('finds markers even when Confluence adds attributes and whitespace', () => {
    const reserialized =
      '<p>x</p><ac:structured-macro ac:macro-id="zz-1" ac:name="anchor" ac:schema-version="1">\n  <ac:parameter ac:name="">docsync-start-sec</ac:parameter>\n</ac:structured-macro>' +
      '<p>inside</p>' +
      '<ac:structured-macro ac:name="anchor" ac:schema-version="1" ac:macro-id="zz-2"><ac:parameter ac:name="">docsync-end-sec</ac:parameter></ac:structured-macro><p>after</p>';
    const loc = locateSection(reserialized, 'sec');
    expect(loc.kind).toBe('found');
    expect(currentSectionText(reserialized, 'Sec')).toEqual({ text: 'inside', mode: 'replace' });
  });

  it('refuses to patch when markers are duplicated or out of order', () => {
    const dup = anchorMacro('docsync-start-sec') + anchorMacro('docsync-start-sec') + anchorMacro('docsync-end-sec');
    expect(applyManagedPatch(dup, { targetSection: 'sec', newText: 'x', ...meta }).ok).toBe(false);
    const reversed = anchorMacro('docsync-end-sec') + '<p>x</p>' + anchorMacro('docsync-start-sec');
    expect(applyManagedPatch(reversed, { targetSection: 'sec', newText: 'x', ...meta }).ok).toBe(false);
    const orphan = anchorMacro('docsync-start-sec') + '<p>x</p>';
    expect(locateSection(orphan, 'sec').kind).toBe('unsafe');
  });

  it('verifySection detects missing or different content', () => {
    const r = applyManagedPatch(body, { targetSection: 'S', newText: 'Expected.', ...meta });
    if (!r.ok) throw new Error(r.reason);
    expect(verifySection(r.body, 'S', r.expectedSectionText)).toBe(true);
    expect(verifySection(r.body.replace('Expected.', 'Tampered.'), 'S', r.expectedSectionText)).toBe(false);
    expect(verifySection(body, 'S', r.expectedSectionText)).toBe(false);
  });
});
