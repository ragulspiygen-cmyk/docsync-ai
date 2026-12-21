import '../src/frontend/index.tsx';
import '../src/frontend/banner.tsx';
import { api } from './forge-bridge.js';
import { remount } from './forge-react.jsx';

const $ = (id) => document.getElementById(id);
const el = (tag, text = '', className = '') => Object.assign(document.createElement(tag), { textContent: text, className });
const info = await api('info');

function say(text, failed = false) {
  $('status').textContent = text;
  $('status').className = failed ? 'failed' : '';
}
function busy(on) {
  for (const b of document.querySelectorAll('[data-tool], #run')) b.disabled = on;
}

async function showPage() {
  remount('banner');
  try {
    const p = await api('page');
    $('page-title').textContent = p.title;
    $('page-version').textContent = `v${p.version}`;
    if (info.real && p.url) {
      $('page-link').href = p.url;
      $('page-link').hidden = false;
    }
    const sections = p.sections.flatMap((s) => [el('h4', s.slug), el('p', s.text, 'section-text')]);
    $('sections').replaceChildren(...(sections.length ? sections : [el('p', 'DocSync has not added anything to this page yet.', 'quiet')]));
  } catch (err) {
    $('sections').replaceChildren(el('p', `Could not read the page: ${err.message}`, 'failed'));
  }
}

async function runTool(name) {
  busy(true);
  say('Working…');
  try {
    say((await api('tool', name)).message);
  } catch (err) {
    say(err.message, true);
  }
  busy(false);
  // After the Rovo stand-in, the panel must find the new draft by itself, as in Jira.
  if (name !== 'rovo') remount('panel');
  await showPage();
}

async function runChecks() {
  const what = info.real ? `your real page ${info.pageId} on ${info.site} and adds one comment to ${info.issueKey}` : 'the sample data';
  if (!window.confirm(`This changes ${what}. The page text is put back at the end. Links and drafts in this test page are cleared.\n\nRun all checks?`)) return;
  busy(true);
  const rows = [...$('checks').children];
  for (const row of rows) {
    row.className = '';
    row.lastChild.textContent = '';
  }
  let passed = 0;
  for (const [i, row] of rows.entries()) {
    say(`Running check ${i + 1} of ${rows.length}…`);
    row.className = 'running';
    const r = await api('check', i).catch((err) => ({ ok: false, detail: err.message }));
    row.className = r.ok ? 'pass' : 'fail';
    row.lastChild.textContent = `${r.ok ? 'Passed' : 'Failed'}: ${r.detail}`;
    if (r.ok) passed += 1;
  }
  const problem = await api('tool', 'restore').then(() => '', (err) => err.message);
  say(`${passed} of ${rows.length} checks passed. ${problem || 'The page text was put back.'}`, passed < rows.length || Boolean(problem));
  busy(false);
  remount('panel');
  await showPage();
}

window.addEventListener('docsync-changed', showPage);
window.addEventListener('docsync-rovo', () => runTool('rovo'));
for (const b of document.querySelectorAll('[data-tool]')) b.addEventListener('click', () => runTool(b.dataset.tool));
$('run').addEventListener('click', runChecks);

$('mode').textContent = info.real ? `Real site: ${info.site}` : 'Sample data';
$('mode').classList.toggle('real', info.real);
$('ids').textContent = `Issue ${info.issueKey}, page ${info.pageId}`;
$('checks').replaceChildren(...info.checks.map((name) => {
  const li = el('li');
  li.append(el('span', name), el('small'));
  return li;
}));
await showPage();
