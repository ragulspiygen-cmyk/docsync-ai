/** Local stand-in for @forge/bridge. */
export async function api(action, name, payload) {
  const res = await fetch('/api', { method: 'POST', body: JSON.stringify({ action, name, payload }) });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error);
  return body;
}

const READS = new Set(['getPanelState', 'getEvidence', 'getPageNotice']);
export async function invoke(key, payload) {
  const result = await api('invoke', key, payload);
  // The Confluence side of the test page reloads after every change made in the panel.
  if (!READS.has(key)) window.dispatchEvent(new Event('docsync-changed'));
  return result;
}

export const rovo = {
  isEnabled: async () => true,
  open: async () => {
    window.dispatchEvent(new Event('docsync-rovo'));
  },
};
