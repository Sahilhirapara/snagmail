#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { buildMcp } from './mcp.js';
import { startHttp, type HttpHandle } from './http.js';
import { fmtHosts, isLoopback, resolveBinds, type Bound } from './net.js';
import { startSmtp } from './smtp.js';
import { Store } from './store.js';
import { selfSignedLocalhost } from './tls.js';

// stdout belongs to JSON-RPC in --mcp-stdio mode, so every log goes to stderr.
const log = (...a: unknown[]) => console.error('[snagmail]', ...a);

const HELP = `Usage: snagmail [options]
  --host <addr>       Address to listen on (default: localhost, i.e. 127.0.0.1 and ::1).
                      e.g. 0.0.0.0 for Docker/WSL. Non-loopback exposes an unauthenticated inbox.
  --smtp-port <port>  SMTP port, 0-65535 (default 1025; 0 = any free port)
  --http-port <port>  Web UI, REST API, /mcp port, 0-65535 (default 8025; 0 = any free port)
  --mcp-stdio         Serve MCP over stdio (for IDE configs)
  --no-ui             Skip the HTTP server (only with --mcp-stdio)
  --max-emails <n>    Emails kept in memory, >= 1 (default 200); oldest are evicted first
  --json-startup      Print one JSON line {smtpPort,httpPort,host} on stdout once listening (not with --mcp-stdio)
  --starttls          Offer STARTTLS on SMTP (self-signed localhost certificate unless --tls-cert/--tls-key)
  --tls-cert <path>   PEM certificate for --starttls (use with --tls-key)
  --tls-key <path>    PEM private key for --starttls (use with --tls-cert)`;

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
      'json-startup': { type: 'boolean', default: false },
      starttls: { type: 'boolean', default: false },
      'tls-cert': { type: 'string' },
      'tls-key': { type: 'string' },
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
const smtpPort = num(v!['smtp-port']!, 'smtp-port', 0, 65535);
const httpPort = num(v!['http-port']!, 'http-port', 0, 65535);
const maxEmails = num(v!['max-emails']!, 'max-emails', 1, 1_000_000);
const stdio = v!['mcp-stdio']!;
if (v!['no-ui'] && !stdio) usage('--no-ui requires --mcp-stdio');
if (v!.host !== undefined && !v!.host.trim()) usage('--host needs an address, e.g. --host 0.0.0.0');
if (v!['json-startup'] && stdio) usage('--json-startup cannot be combined with --mcp-stdio (stdout carries the MCP protocol)');
const tlsCert = v!['tls-cert'], tlsKey = v!['tls-key'];
if ((tlsCert === undefined) !== (tlsKey === undefined)) usage('--tls-cert and --tls-key must be given together');
if (tlsCert !== undefined && !v!.starttls) usage('--tls-cert/--tls-key need --starttls');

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

let tls: { key: string; cert: string } | undefined;
if (v!.starttls) {
  try {
    tls = tlsCert !== undefined
      ? { cert: readFileSync(tlsCert, 'utf8'), key: readFileSync(tlsKey!, 'utf8') }
      : selfSignedLocalhost();
  } catch (e) { usage(`cannot set up STARTTLS: ${(e as Error).message}`); }
}

let smtp;
try {
  smtp = await startSmtp(store, smtpPort, binds, { tls });
  log(`SMTP catching on ${fmtHosts(smtp.hosts, smtp.port)}${tls ? (tlsCert !== undefined ? ' (STARTTLS)' : ' (STARTTLS, self-signed certificate)') : ''}`);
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
    http = await startHttp(store, httpPort, { smtpPort: smtp.port, binds });
    log(`UI + REST + MCP on ${http.hosts.map((h) => `http://${fmtHosts([h], http!.port)}`).join(' and ')}  (MCP: /mcp)`);
    noteSkipped('HTTP', http);
  } catch (e) {
    const msg = inUse(e) ? `HTTP port ${httpPort} is in use` : `HTTP failed: ${(e as Error).message}`;
    if (!stdio) { log(msg); process.exit(1); }
    log(`warning: ${msg}; continuing without UI (use --http-port or --no-ui)`);
  }
}

if (v!['json-startup']) {
  // one machine-readable line, the only thing this mode writes to stdout (logs stay on stderr)
  console.log(JSON.stringify({ smtpPort: smtp.port, httpPort: http?.port ?? null, host: binds.length > 1 ? 'localhost' : binds[0].host }));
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
