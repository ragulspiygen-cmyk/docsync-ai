/**
 * Minimal Atlassian Document Format (ADF) to plain-text converter.
 * Jira REST v3 returns comment and description bodies as ADF JSON, never as a
 * plain string, so evidence extraction must flatten it. Unknown node types are
 * walked for their children, so new ADF nodes degrade to their text content.
 */

interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
}

const BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'codeBlock',
  'listItem',
  'panel',
  'rule',
  'tableRow',
  'mediaSingle',
  'expand',
  'decisionItem',
  'taskItem',
]);

export function adfToText(doc: unknown): string {
  if (doc == null) return '';
  if (typeof doc === 'string') return doc;
  const parts: string[] = [];
  walk(doc as AdfNode, parts);
  return parts
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function walk(node: AdfNode, out: string[]): void {
  if (!node || typeof node !== 'object') return;
  switch (node.type) {
    case 'text':
      out.push(node.text ?? '');
      return;
    case 'hardBreak':
      out.push('\n');
      return;
    case 'mention':
      out.push(String(node.attrs?.text ?? '@user'));
      return;
    case 'emoji':
      out.push(String(node.attrs?.text ?? node.attrs?.shortName ?? ''));
      return;
    case 'inlineCard':
    case 'blockCard':
      out.push(String(node.attrs?.url ?? ''));
      break;
    case 'status':
      out.push(`[${String(node.attrs?.text ?? '')}]`);
      return;
    case 'date':
      out.push(String(node.attrs?.timestamp ?? ''));
      return;
    case 'tableCell':
    case 'tableHeader':
      for (const child of node.content ?? []) walk(child, out);
      out.push(' | ');
      return;
    default:
      break;
  }
  if (node.type === 'listItem') out.push('- ');
  for (const child of node.content ?? []) walk(child, out);
  if (node.type && BLOCK_TYPES.has(node.type)) out.push('\n');
}
