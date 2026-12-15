import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { type Store, summarize } from './store.js';
import { VERSION } from './version.js';

const json = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v, null, 2) }] });

const TO = 'Recipient address to match against the SMTP envelope (BCC included), case-insensitive; * is a wildcard, e.g. *@test.local. Omit to match any recipient.';
const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

export function buildMcp(store: Store): McpServer {
  const s = new McpServer({ name: 'snagmail', version: VERSION });

  s.registerTool('wait_for_email', {
    description:
      'Wait for a test email. Returns the NEWEST matching email already in the inbox, or blocks until a new one arrives (up to timeout_ms), with extracted_otp and action_links. Returns {timed_out:true} if nothing matches in time. Use it right after triggering a signup or password reset; use list_emails to browse and get_email to read a full body. To avoid stale mail on repeat tests: pass after_id (the id of the last email you handled) or since_timestamp, set consume=true so the email is marked used and later waits skip it, call clear_inbox first, or use a unique recipient.',
    inputSchema: z.object({
      to: z.string().optional().describe(TO),
      subject_contains: z.string().optional().describe('Case-insensitive substring the subject must contain.'),
      timeout_ms: z.number().int().min(0).max(300_000).default(30_000).describe('Max milliseconds to wait (0 = only check the inbox, max 300000, default 30000).'),
      since_timestamp: z.string().optional().describe('ISO 8601 time, e.g. 2026-12-04T07:15:00Z; only mail received after it counts. Invalid values are rejected.'),
      after_id: z.string().optional().describe('Only match emails received strictly after the email with this id (from a previous result). An unknown or evicted id is an error; call list_emails for a current id or omit after_id.'),
      consume: z.boolean().default(false).describe('If true, mark the returned email as consumed before returning, so later waits skip it. Default false.'),
      include_consumed: z.boolean().default(false).describe('If true, also match emails already consumed by an earlier consume=true wait. Default false: consumed mail is skipped.'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, // consume=true changes state
  }, async ({ to, subject_contains, timeout_ms, since_timestamp, after_id, consume, include_consumed }, ctx) => {
    const e = await store.wait({ to, subject_contains, since: since_timestamp, after_id }, timeout_ms, ctx.mcpReq.signal, { consume, include_consumed });
    return json(e ? summarize(e) : { timed_out: true, timeout_ms });
  });

  s.registerTool('list_emails', {
    description: 'List recent emails, newest first, without bodies: id, from, to, subject, extracted_otp, action_links, received_at, consumed. Read-only and returns immediately; use wait_for_email to wait for new mail and get_email for the full text of one message.',
    inputSchema: z.object({
      to: z.string().optional().describe(TO),
      limit: z.number().int().min(1).max(200).default(10).describe('Max emails to return (1-200, default 10).'),
      unconsumed_only: z.boolean().default(false).describe('If true, omit emails already consumed by a consume=true wait. Every item has a consumed flag either way.'),
    }),
    annotations: READ_ONLY,
  }, async ({ to, limit, unconsumed_only }) =>
    json(store.list({ to, unconsumed_only }, limit).map(({ id, from, to, subject, extracted_otp, action_links, received_at, consumed }) =>
      ({ id, from, to, subject, extracted_otp, action_links, received_at, consumed }))));

  s.registerTool('get_email', {
    description: 'Fetch one email by id (from list_emails or wait_for_email). Read-only. Returns an error with not_found if the id does not exist, for example after clear_inbox.',
    inputSchema: z.object({
      id: z.string().describe('Email id as returned by list_emails or wait_for_email.'),
      format: z.enum(['clean_text', 'html', 'raw']).default('clean_text').describe('clean_text (default): readable body; html: HTML body; raw: full MIME source.'),
    }),
    annotations: READ_ONLY,
  }, async ({ id, format }) => {
    const e = store.get(id);
    if (!e) return { ...json({ error: 'not_found', id }), isError: true };
    return json({ ...summarize(e), clean_text: format === 'clean_text' ? e.clean_text : undefined, body: format === 'clean_text' ? undefined : e[format] });
  });

  s.registerTool('clear_inbox', {
    description: 'Permanently delete captured emails from memory: all of them, or only those whose envelope recipient matches `to`. Cannot be undone. Returns cleared_count. Call it before a test to avoid matching stale mail.',
    inputSchema: z.object({ to: z.string().optional().describe(TO.replace('Omit to match any recipient.', 'Omit to delete everything.')) }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ to }) => json({ cleared_count: store.clear({ to }) }));

  return s;
}
