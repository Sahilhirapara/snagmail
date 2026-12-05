import { readFileSync } from 'node:fs';
import { type Server } from 'node:http';
import { serve } from '@hono/node-server';
import { createMcpHonoApp } from '@modelcontextprotocol/hono';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { WebSocketServer } from 'ws';
import { buildMcp } from './mcp.js';
import { type Bind, type Bound, bindAll, isLoopback, resolveBinds } from './net.js';
import { FilterError, type Store, summarize } from './store.js';
import { VERSION } from './version.js';

const ui = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * No Origin (curl, Node clients) is fine; a malformed one ("null", garbage) is not. Never throws.
 * Loopback mode: only localhost-class origins (a DNS-rebinding page sends Origin == Host == attacker.example,
 * so comparing the two would let it in). Exposed mode (--host non-loopback): same-origin, Origin host == Host header, also passes.
 */
export function originAllowed(origin?: string, o: { exposed?: boolean; host?: string } = {}): boolean {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return LOCAL.has(u.hostname) || (!!o.exposed && !!o.host && u.host === o.host);
  } catch { return false; }
}

/** timeout_ms from a query string: missing/blank/garbage -> 30s default, 0 is honoured, capped at 5 min. */
export function parseTimeout(raw?: string): number {
  const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 300_000) : 30_000;
}

export interface HttpOptions {
  /** Reported by /api/v1/info so the UI can show the real SMTP port. */
  smtpPort?: number;
  binds?: Bind[];
}
export type HttpHandle = Bound<Server> & { closeAllConnections(): void };

export async function startHttp(store: Store, port: number, opts: HttpOptions = {}): Promise<HttpHandle> {
  const binds = opts.binds ?? resolveBinds();
  const exposed = !binds.every((b) => isLoopback(b.host));
  // createMcpHonoApp turns on the Host/Origin (DNS-rebinding) guard only for a loopback `host`, and that guard
  // allows localhost, 127.0.0.1 and [::1]. Deliberately network-exposed (--host 0.0.0.0, LAN IP): no allowlist.
  const app = createMcpHonoApp({ host: exposed ? binds[0].host : '127.0.0.1' });

  app.onError((err, c) => (err instanceof FilterError ? c.json({ error: err.message }, 400) : c.json({ error: 'internal_error' }, 500)));

  app.get('/', (c) => c.html(ui));

  app.get('/api/v1/info', (c) =>
    c.json({ smtp_port: opts.smtpPort ?? null, http_port: port, host: binds.length > 1 ? 'localhost' : binds[0].host, version: VERSION }));

  app.get('/api/v1/emails', (c) => {
    const { to, search, limit } = c.req.query();
    return c.json(store.list({ to, search }, Math.min(Number(limit) || 50, 200)).map(summarize));
  });
  app.get('/api/v1/emails/wait', async (c) => {
    const { to, subject_contains, since_timestamp, timeout_ms } = c.req.query();
    const e = await store.wait({ to, subject_contains, since: since_timestamp }, parseTimeout(timeout_ms), c.req.raw.signal);
    return e ? c.json(summarize(e)) : c.json({ timed_out: true }, 408);
  });
  app.get('/api/v1/emails/:id', (c) => {
    const e = store.get(c.req.param('id'));
    return e ? c.json(e) : c.json({ error: 'not_found' }, 404);
  });
  app.delete('/api/v1/emails', (c) => c.json({ cleared_count: store.clear({ to: c.req.query('to') }) }));

  // Stateless MCP: fresh server+transport per request.
  // ponytail: Hono env type lacks parsedBody; cast until the adapter types it
  app.all('/mcp', async (c) => {
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await buildMcp(store).connect(transport);
    return transport.handleRequest(c.req.raw, { parsedBody: (c as any).get('parsedBody') });
  });

  const wss = new WebSocketServer({ noServer: true });
  const push = (m: unknown) => wss.clients.forEach((ws) => ws.send(JSON.stringify(m)));
  store.on('email', (e) => push({ type: 'email', email: summarize(e) }));
  store.on('clear', () => push({ type: 'clear' }));

  const bound = await bindAll<Server>(
    binds,
    (host) => new Promise<Server>((resolve, reject) => {
      const server = serve({ fetch: app.fetch, port, hostname: host }) as Server;
      server.once('error', reject);
      server.once('listening', () => {
        server.off('error', reject);
        server.on('upgrade', (req, socket, head) => {
          socket.on('error', () => {});
          // browsers always send Origin; block cross-site WebSocket hijack. Must never throw: it would kill the process.
          if (req.url !== '/ws' || !originAllowed(req.headers.origin, { exposed, host: req.headers.host })) {
            socket.end(['HTTP/1.1 403 Forbidden', 'Connection: close', 'Content-Length: 0', '', ''].join('\r\n'));
            return;
          }
          wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
        });
        resolve(server);
      });
    }),
    (server, done) => { server.closeAllConnections(); server.close(() => done()); },
  );
  return { ...bound, closeAllConnections: () => bound.servers.forEach((s) => s.closeAllConnections()) };
}
