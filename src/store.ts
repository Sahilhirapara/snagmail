import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { type ActionLink } from './extract.js';

export interface Email {
  id: string;
  from: string;
  to: string; // first envelope RCPT TO
  envelope_to: string[];
  header_to: string;
  cc: string;
  subject: string;
  extracted_otp: string | null;
  action_links: ActionLink[];
  clean_text: string;
  received_at: string;
  html: string;
  raw: string;
  attachments: { filename: string; content_type: string; size: number }[];
}
/** Everything except the heavy bodies. */
export type EmailSummary = Omit<Email, 'html' | 'raw'>;

export interface Filter { to?: string; subject_contains?: string; search?: string; since?: string }

/** Bad caller input (e.g. unparseable since_timestamp); the HTTP layer maps it to 400. */
export class FilterError extends Error {}

/** Epoch ms of a `since` value, or undefined when unset. Throws FilterError when unparseable. */
export function sinceMs(f: Filter): number | undefined {
  if (f.since === undefined || f.since === '') return undefined;
  const ms = Date.parse(f.since);
  if (Number.isNaN(ms)) throw new FilterError(`invalid since_timestamp: "${f.since}" (use ISO 8601, e.g. 2026-12-04T07:15:00Z)`);
  return ms;
}

export const summarize = ({ html: _h, raw: _r, ...rest }: Email): EmailSummary => rest;

const globRe = (p: string) =>
  new RegExp('^' + p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');

export function matches(e: Email, f: Filter, since = sinceMs(f)): boolean {
  if (f.to && !e.envelope_to.some((a) => globRe(f.to!).test(a))) return false; // envelope RCPT TO, case-insensitive
  if (f.subject_contains && !e.subject.toLowerCase().includes(f.subject_contains.toLowerCase())) return false;
  if (f.search) {
    const q = f.search.toLowerCase();
    if (![e.subject, e.from, e.envelope_to.join(' ')].some((s) => s.toLowerCase().includes(q))) return false;
  }
  if (since !== undefined && Date.parse(e.received_at) <= since) return false; // epoch compare: "…:32Z" vs "…:32.784Z"
  return true;
}

export class Store extends EventEmitter {
  private emails: Email[] = []; // newest last
  constructor(private max = 200) { super(); this.setMaxListeners(0); } // one listener per concurrent waiter

  add(e: Omit<Email, 'id' | 'received_at'>): Email {
    const email: Email = { ...e, id: 'msg_' + randomUUID().replace(/-/g, '').slice(0, 16), received_at: new Date().toISOString() };
    this.emails.push(email);
    if (this.emails.length > this.max) this.emails.shift();
    this.emit('email', email);
    return email;
  }

  list(f: Filter = {}, limit = 50): Email[] {
    const since = sinceMs(f);
    return this.emails.filter((e) => matches(e, f, since)).slice(-limit).reverse(); // newest first
  }

  get(id: string) { return this.emails.find((e) => e.id === id); }

  clear(f: Filter = {}): number {
    const since = sinceMs(f);
    const before = this.emails.length;
    this.emails = this.emails.filter((e) => !matches(e, f, since));
    const n = before - this.emails.length;
    if (n > 0) this.emit('clear', n);
    return n;
  }

  /**
   * Resolves with the newest matching email (already stored OR arriving within timeout), else null.
   * ponytail: existing mail counts, so a signup fired just before the call is not missed;
   * pass `since` or clear() first to ignore stale mail.
   */
  wait(f: Filter, timeoutMs: number, signal?: AbortSignal): Promise<Email | null> {
    const since = sinceMs(f); // throws FilterError up front
    const hit = this.list(f, 1)[0];
    if (hit) return Promise.resolve(hit);
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = (v: Email | null) => { clearTimeout(t); this.off('email', on); signal?.removeEventListener('abort', onAbort); resolve(v); };
      const on = (e: Email) => matches(e, f, since) && done(e);
      const onAbort = () => done(null); // client disconnected / request cancelled: free the listener now
      const t = setTimeout(() => done(null), timeoutMs);
      this.on('email', on);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
