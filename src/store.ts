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
  /** Set by wait_for_email with consume=true; waits skip consumed mail unless include_consumed is passed. */
  consumed: boolean;
  html: string;
  raw: string;
  attachments: { filename: string; content_type: string; size: number }[];
}
/** Everything except the heavy bodies. */
export type EmailSummary = Omit<Email, 'html' | 'raw'>;

export interface Filter {
  to?: string;
  subject_contains?: string;
  search?: string;
  since?: string;
  /** Only mail received strictly after the email with this id. Unknown/evicted id -> FilterError. */
  after_id?: string;
  unconsumed_only?: boolean;
}

export interface WaitOptions {
  /** Mark the returned email consumed (atomically, before the promise resolves). */
  consume?: boolean;
  /** Also match emails that were already consumed. */
  include_consumed?: boolean;
}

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
  if (f.unconsumed_only && e.consumed) return false;
  if (since !== undefined && Date.parse(e.received_at) <= since) return false; // epoch compare: "…:32Z" vs "…:32.784Z"
  return true;
}

/** Total memory budget for stored mail. Bounds the worst case that --max-emails alone can't (200 big messages). */
export const MAX_STORE_BYTES = 128 * 1024 * 1024;
// ponytail: string lengths (UTF-16 units), not exact bytes; close enough for a safety budget.
const sizeOf = (e: Email) => e.raw.length + e.html.length + e.clean_text.length;

export class Store extends EventEmitter {
  private emails: Email[] = []; // newest last
  private bytes = 0;
  /** Emails dropped to stay within max / the byte budget (not counting clear()). */
  evictedCount = 0;
  constructor(private max = 200, private maxBytes = MAX_STORE_BYTES) { super(); this.setMaxListeners(0); } // one listener per concurrent waiter

  get maxEmails() { return this.max; }

  add(e: Omit<Email, 'id' | 'received_at' | 'consumed'>): Email {
    const email: Email = { ...e, consumed: false, id: 'msg_' + randomUUID().replace(/-/g, '').slice(0, 16), received_at: new Date().toISOString() };
    this.emails.push(email);
    this.bytes += sizeOf(email);
    // FIFO ring buffer; the newest email is always kept, even if it alone exceeds the byte budget
    while (this.emails.length > 1 && (this.emails.length > this.max || this.bytes > this.maxBytes)) {
      const old = this.emails.shift()!;
      this.bytes -= sizeOf(old);
      this.evictedCount++;
      this.emit('evict', old.id);
    }
    this.emit('email', email);
    return email;
  }

  /** Emails to consider for a filter: everything, or only those after `after_id` (FilterError if it is not in the buffer). */
  private pool(f: Filter): Email[] {
    if (f.after_id === undefined || f.after_id === '') return this.emails;
    const i = this.emails.findIndex((e) => e.id === f.after_id);
    if (i < 0) throw new FilterError(`unknown after_id: "${f.after_id}" (never seen, or already evicted from the buffer). Call list_emails for a current id, or omit after_id.`);
    return this.emails.slice(i + 1);
  }

  list(f: Filter = {}, limit = 50): Email[] {
    const since = sinceMs(f);
    return this.pool(f).filter((e) => matches(e, f, since)).slice(-limit).reverse(); // newest first
  }

  get(id: string) { return this.emails.find((e) => e.id === id); }

  clear(f: Filter = {}): number {
    const since = sinceMs(f);
    const before = this.emails.length;
    this.emails = this.emails.filter((e) => !matches(e, f, since));
    this.bytes = this.emails.reduce((n, e) => n + sizeOf(e), 0);
    const n = before - this.emails.length;
    if (n > 0) this.emit('clear', n);
    return n;
  }

  /**
   * Resolves with the newest matching email (already stored OR arriving within timeout), else null.
   * Consumed mail is skipped unless include_consumed; with consume the winner is marked consumed in the same
   * tick it is chosen, so two concurrent consuming waiters can never both get the same email.
   * ponytail: existing mail counts, so a signup fired just before the call is not missed;
   * pass `since` / `after_id`, consume, or clear() first to ignore stale mail.
   */
  wait(f: Filter, timeoutMs: number, signal?: AbortSignal, o: WaitOptions = {}): Promise<Email | null> {
    const since = sinceMs(f); // throws FilterError up front
    const ok = (e: Email) => matches(e, f, since) && (!!o.include_consumed || !e.consumed);
    const take = (e: Email) => { if (o.consume) e.consumed = true; return e; };
    const hit = this.pool(f).filter(ok).at(-1);
    if (hit) return Promise.resolve(take(hit));
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = (v: Email | null) => { clearTimeout(t); this.off('email', on); signal?.removeEventListener('abort', onAbort); resolve(v); };
      const on = (e: Email) => ok(e) && done(take(e)); // new mail is always after after_id
      const onAbort = () => done(null); // client disconnected / request cancelled: free the listener now
      const t = setTimeout(() => done(null), timeoutMs);
      this.on('email', on);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
