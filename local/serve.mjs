#!/usr/bin/env node
/** Starts the local test page: npm run local. See local/README.md. */
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const PORT = 5199;
const origin = `http://127.0.0.1:${PORT}`;
const dir = fileURLToPath(new URL('.', import.meta.url)).replace(/\\/g, '/');

const env = process.env;
const needed = ['ATLASSIAN_SITE', 'ATLASSIAN_EMAIL', 'ATLASSIAN_API_TOKEN', 'LIVE_ISSUE', 'LIVE_PAGE_ID'];
for (const n of needed) if (env[n]) env[n] = env[n].trim();
const missing = needed.filter((n) => !env[n]);
const problems = [];
if (missing.length && missing.length < needed.length) problems.push(`Missing: ${missing.join(', ')}`);
if (!missing.length) {
  // The token is sent to this address, so a typo must not reach another website.
  if (!/^(https:\/\/)?[a-z0-9-]+\.atlassian\.net\/?$/i.test(env.ATLASSIAN_SITE)) problems.push('ATLASSIAN_SITE must look like your-site.atlassian.net');
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(env.LIVE_ISSUE)) problems.push('LIVE_ISSUE must look like SHOP-2');
  if (!/^\d+$/.test(env.LIVE_PAGE_ID)) problems.push('LIVE_PAGE_ID must be only the number, like 123456');
}
if (problems.length) {
  console.error(`✖ ${problems.join('\n✖ ')}\nSet them again in this window (see local/README.md). For sample data, open a new window without them.`);
  process.exit(1);
}

const api = {
  name: 'docsync-local-api',
  configureServer(server) {
    server.middlewares.use('/api', async (req, res) => {
      const reply = (status, body) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body ?? null));
      };
      // Other websites open in the browser must not be able to use this server.
      if (req.method !== 'POST' || req.headers.host !== `127.0.0.1:${PORT}` || req.headers.origin !== origin) return reply(403, { error: 'Refused' });
      try {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const { action, name, payload } = JSON.parse(raw);
        const b = await server.ssrLoadModule(`${dir}backend.ts`);
        if (action === 'info') return reply(200, { ...b.info, checks: b.checkNames });
        if (action === 'page') return reply(200, await b.viewPage());
        if (action === 'invoke') return reply(200, await b.invoke(name, payload));
        if (action === 'check') return reply(200, await b.check(name));
        if (action === 'tool' && Object.hasOwn(b.tools, name)) return reply(200, { message: await b.tools[name]() });
        return reply(404, { error: 'Unknown action' });
      } catch (err) {
        return reply(500, { error: err.message });
      }
    });
  },
};

const server = await createServer({
  root: dir,
  configFile: false,
  cacheDir: `${dir}../node_modules/.vite-local`,
  logLevel: 'warn',
  // watch: null keeps the links and drafts in memory when a source file is saved.
  server: { host: '127.0.0.1', port: PORT, strictPort: true, hmr: false, watch: null, cors: false, fs: { allow: [`${dir}..`] } },
  ssr: { noExternal: [/@forge/] },
  resolve: {
    alias: {
      '@forge/react': `${dir}forge-react.jsx`,
      '@forge/bridge': `${dir}forge-bridge.js`,
      '@forge/resolver': `${dir}forge-resolver.ts`,
      '@forge/api': `${dir}forge-api.ts`,
      '@forge/kvs': `${dir}forge-kvs.ts`,
    },
  },
  plugins: [api],
});
await server.listen();
console.log(`\nDocSync AI test page: ${origin}`);
console.log(missing.length ? 'Using SAMPLE DATA (no site is set).' : `Using the REAL site ${env.ATLASSIAN_SITE}, issue ${env.LIVE_ISSUE}, page ${env.LIVE_PAGE_ID}.`);
console.log('Press Ctrl+C to stop.\n');
