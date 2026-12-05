#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { buildMcp } from './mcp.js';
import { startHttp, type HttpHandle } from './http.js';
import { fmtHosts, isLoopback, resolveBinds, type Bound } from './net.js';
import { startSmtp } from './smtp.js';
import { Store } from './store.js';

// stdout belongs to JSON-RPC in --mcp-stdio mode, so every log goes to stderr.
const log = (...a: unknown[]) => console.error('[snagmail]', ...a);

const HELP = `Usage: snagmail [options]
  --host <addr>       Address to listen on (default: localhost, i.e. 127.0.0.1 and ::1).
                      e.g. 0.0.0.0 for Docker/WSL. Non-loopback exposes an unauthenticated inbox.
  --smtp-port <port>  SMTP port, 1-65535 (default 1025)
  --http-port <port>  Web UI, REST API, /mcp port, 1-65535 (default 8025)
  --mcp-stdio         Serve MCP over stdio (for IDE configs)
  --no-ui             Skip the HTTP server (only with --mcp-stdio)
  --max-emails <n>    Emails kept in memory, >= 1 (default 200)`;

const usage = (msg: string): never => {
  log(msg);
  console.error(HELP);
  process.exit(1);
};

let v;
try {
  ({ values: v } = parseArgs({
    options: {
      host: { type: 'string' },
      'smtp-port': { type: 'string', default: '1025' },
      'http-port': { type: 'string', default: '8025' },
      'mcp-stdio': { type: 'boolean', default: false },
      'no-ui': { type: 'boolean', default: false },
      'max-emails': { type: 'string', default: '200' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  }));
} catch (e) {
  usage((e as Error).message); // unknown flag, missing value, stray positional...
}
if (v!.help) { console.log(HELP); process.exit(0); }

const num = (s: string, name: string, min: number, max: number) => {
  const n = Number(s);
  if (!Number.isInteger(n) || n < min || n > max) usage(`invalid --${name}: "${s}" (expected an integer ${min}-${max})`);
  return n;
};
const smtpPort = num(v!['smtp-port']!, 'smtp-port', 1, 65535);
const httpPort = num(v!['http-port']!, 'http-port', 1, 65535);
const maxEmails = num(v!['max-emails']!, 'max-emails', 1, 1_000_000);
const stdio = v!['mcp-stdio']!;
if (v!['no-ui'] && !stdio) usage('--no-ui requires --mcp-stdio');
if (v!.host !== undefined && !v!.host.trim()) usage('--host needs an address, e.g. --host 0.0.0.0');

const binds = resolveBinds(v!.host);
if (!binds.every((b) => isLoopback(b.host))) {
  log(`WARNING: listening on ${binds[0].host}, not just this machine. SMTP, the REST API and /mcp have no authentication:`);
  log('  anyone who can reach this address can read every captured email, clear the inbox, or inject mail. Trusted networks only.');
}

const store = new Store(maxEmails);
const inUse = (e: unknown) => (e as NodeJS.ErrnoException).code === 'EADDRINUSE';
// ::1 is a best-effort extra bind: quiet when IPv6 is simply unavailable, loud for anything else.
const noteSkipped = (what: string, b: Bound<unknown>) => {
  for (const s of b.skipped) {
    if (s.code === 'EAFNOSUPPORT' || s.code === 'EADDRNOTAVAIL') log(`IPv6 loopback unavailable; ${what} is IPv4-only`);
    else log(`warning: ${what} could not listen on [${s.host}]: ${s.message}`);
  }
};

let smtp;
try {
  smtp = await startSmtp(store, smtpPort, binds);
  log(`SMTP catching on ${fmtHosts(smtp.hosts, smtpPort)}`);
  noteSkipped('SMTP', smtp);
} catch (e) {
  if (inUse(e)) {
    log(`SMTP port ${smtpPort} is in use. Another snagmail may already be running:`);
    log(`  point your MCP client at its URL (default http://127.0.0.1:8025/mcp), or pick another port with --smtp-port.`);
  } else log('SMTP failed:', (e as Error).message);
  process.exit(1);
}

let http: HttpHandle | undefined;
if (!v!['no-ui']) {
  try {
    http = await startHttp(store, httpPort, { smtpPort, binds });
    log(`UI + REST + MCP on ${http.hosts.map((h) => `http://${fmtHosts([h], httpPort)}`).join(' and ')}  (MCP: /mcp)`);
    noteSkipped('HTTP', http);
  } catch (e) {
    const msg = inUse(e) ? `HTTP port ${httpPort} is in use` : `HTTP failed: ${(e as Error).message}`;
    if (!stdio) { log(msg); process.exit(1); }
    log(`warning: ${msg}; continuing without UI (use --http-port or --no-ui)`);
  }
}

// Free the ports and exit. Without this, closing the IDE leaves an orphan holding SMTP port 1025.
let closing = false;
const shutdown = (why: string) => {
  if (closing) return;
  closing = true;
  log(`${why}; shutting down`);
  setTimeout(() => process.exit(0), 2000).unref(); // hard stop if a connection lingers
  http?.close();
  smtp.close(() => process.exit(0));
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

if (stdio) {
  const transport = new StdioServerTransport();
  const server = buildMcp(store);
  server.server.onclose = () => shutdown('MCP transport closed');
  process.stdin.once('end', () => shutdown('stdin closed'));
  process.stdin.once('close', () => shutdown('stdin closed'));
  await server.connect(transport);
  log('MCP stdio ready');
}
