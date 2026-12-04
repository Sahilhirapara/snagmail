#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { buildMcp } from './mcp.js';
import { startHttp } from './http.js';
import { startSmtp } from './smtp.js';
import { Store } from './store.js';

// stdout belongs to JSON-RPC in --mcp-stdio mode, so every log goes to stderr.
const log = (...a: unknown[]) => console.error('[otpcatch]', ...a);

const HELP = `Usage: otpcatch [options]
  --smtp-port <port>  SMTP port (default 1025)
  --http-port <port>  Web UI, REST API, /mcp port (default 8025)
  --mcp-stdio         Serve MCP over stdio (for IDE configs)
  --no-ui             Skip the HTTP server (only with --mcp-stdio)
  --max-emails <n>    Emails kept in memory (default 200)`;

const { values: v } = parseArgs({
  options: {
    'smtp-port': { type: 'string', default: '1025' },
    'http-port': { type: 'string', default: '8025' },
    'mcp-stdio': { type: 'boolean', default: false },
    'no-ui': { type: 'boolean', default: false },
    'max-emails': { type: 'string', default: '200' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
if (v.help) { console.log(HELP); process.exit(0); }

const num = (s: string, name: string) => {
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0) { log(`invalid --${name}: ${s}`); process.exit(2); }
  return n;
};
const smtpPort = num(v['smtp-port']!, 'smtp-port');
const httpPort = num(v['http-port']!, 'http-port');
const stdio = v['mcp-stdio']!;
if (v['no-ui'] && !stdio) { log('--no-ui requires --mcp-stdio'); process.exit(2); }

const store = new Store(num(v['max-emails']!, 'max-emails'));
const inUse = (e: unknown) => (e as NodeJS.ErrnoException).code === 'EADDRINUSE';

try {
  await startSmtp(store, smtpPort);
  log(`SMTP catching on 127.0.0.1:${smtpPort}`);
} catch (e) {
  if (inUse(e)) {
    log(`SMTP port ${smtpPort} is in use. Another otpcatch may already be running:`);
    log(`  point your MCP client at its URL (default http://127.0.0.1:8025/mcp), or pick another port with --smtp-port.`);
  } else log('SMTP failed:', (e as Error).message);
  process.exit(1);
}

if (!v['no-ui']) {
  try {
    await startHttp(store, httpPort);
    log(`UI + REST + MCP on http://127.0.0.1:${httpPort}  (MCP: /mcp)`);
  } catch (e) {
    const msg = inUse(e) ? `HTTP port ${httpPort} is in use` : `HTTP failed: ${(e as Error).message}`;
    if (!stdio) { log(msg); process.exit(1); }
    log(`warning: ${msg}; continuing without UI (use --http-port or --no-ui)`);
  }
}

if (stdio) {
  await buildMcp(store).connect(new StdioServerTransport());
  log('MCP stdio ready');
}
