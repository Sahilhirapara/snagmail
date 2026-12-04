import { readFileSync } from 'node:fs';
import { type Server } from 'node:http';
import { serve } from '@hono/node-server';
import { createMcpHonoApp } from '@modelcontextprotocol/hono';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { WebSocketServer } from 'ws';
import { buildMcp } from './mcp.js';
import { type Store, summarize } from './store.js';

const ui = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

export function startHttp(store: Store, port: number): Promise<Server> {
  // createMcpHonoApp: Host/Origin checks (DNS-rebinding guard) + parsedBody
  const app = createMcpHonoApp({ host: '127.0.0.1' });

  app.get('/', (c) => c.html(ui));

  app.get('/api/v1/emails', (c) => {
    const { to, search, limit } = c.req.query();
    return c.json(store.list({ to, search }, Math.min(Number(limit) || 50, 200)).map(summarize));
  });
  app.get('/api/v1/emails/wait', async (c) => {
    const { to, subject_contains, since_timestamp, timeout_ms } = c.req.query();
    const e = await store.wait({ to, subject_contains, since: since_timestamp }, Math.min(Number(timeout_ms) || 30_000, 300_000));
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

  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }) as Server;
    server.once('error', reject);
    server.once('listening', () => { server.off('error', reject); resolve(server); });

    const wss = new WebSocketServer({ noServer: true });
    const push = (m: unknown) => wss.clients.forEach((ws) => ws.send(JSON.stringify(m)));
    store.on('email', (e) => push({ type: 'email', email: summarize(e) }));
    store.on('clear', () => push({ type: 'clear' }));
    server.on('upgrade', (req, socket, head) => {
      const origin = req.headers.origin; // browsers always send it; block cross-site WebSocket hijack
      if (req.url !== '/ws' || (origin && !LOCAL.has(new URL(origin).hostname))) return socket.destroy();
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
  });
}
