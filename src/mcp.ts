import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { type Store, summarize } from './store.js';
import { VERSION } from './version.js';

const json = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v, null, 2) }] });

export function buildMcp(store: Store): McpServer {
  const s = new McpServer({ name: 'snagmail', version: VERSION });

  s.registerTool('wait_for_email', {
    description:
      'Returns the newest matching email already in the inbox or waits for a new one. For repeat tests on the same address, call clear_inbox first, pass since_timestamp, or use a unique recipient. Result includes extracted_otp and action_links.',
    inputSchema: z.object({
      to: z.string().optional().describe('Envelope recipient; * wildcard allowed'),
      subject_contains: z.string().optional(),
      timeout_ms: z.number().int().min(0).max(300_000).default(30_000),
      since_timestamp: z.string().optional().describe('ISO time; only mail received after it'),
    }),
  }, async ({ to, subject_contains, timeout_ms, since_timestamp }, ctx) => {
    const e = await store.wait({ to, subject_contains, since: since_timestamp }, timeout_ms, ctx.mcpReq.signal);
    return json(e ? summarize(e) : { timed_out: true, timeout_ms });
  });

  s.registerTool('list_emails', {
    description: 'List recent emails (newest first) with extracted OTPs.',
    inputSchema: z.object({ to: z.string().optional(), limit: z.number().int().min(1).max(200).default(10) }),
  }, async ({ to, limit }) =>
    json(store.list({ to }, limit).map(({ id, from, to, subject, extracted_otp, action_links, received_at }) =>
      ({ id, from, to, subject, extracted_otp, action_links, received_at }))));

  s.registerTool('get_email', {
    description: 'Get one email by id. format: clean_text (default), html, or raw.',
    inputSchema: z.object({ id: z.string(), format: z.enum(['clean_text', 'html', 'raw']).default('clean_text') }),
  }, async ({ id, format }) => {
    const e = store.get(id);
    if (!e) return { ...json({ error: 'not_found', id }), isError: true };
    return json({ ...summarize(e), clean_text: format === 'clean_text' ? e.clean_text : undefined, body: format === 'clean_text' ? undefined : e[format] });
  });

  s.registerTool('clear_inbox', {
    description: 'Delete emails (all, or only those sent to `to`).',
    inputSchema: z.object({ to: z.string().optional() }),
  }, async ({ to }) => json({ cleared_count: store.clear({ to }) }));

  return s;
}
