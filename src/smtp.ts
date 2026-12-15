import { SMTPServer } from 'smtp-server';
import { simpleParser, type AddressObject } from 'mailparser';
import { cleanText, extractLinks, extractOtp } from './extract.js';
import { type Bind, type Bound, bindAll, resolveBinds } from './net.js';
import { type Store } from './store.js';

const addr = (a?: AddressObject | AddressObject[]) => (a ? [a].flat().map((x) => x.text).join(', ') : '');

/** Per-message limit. Together with the Store's byte budget this keeps memory bounded. */
export const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;

export interface SmtpOptions {
  /** Override the per-message size limit (tests use a tiny one). */
  maxSize?: number;
  /** Offer STARTTLS with this key/cert (PEM). Omitted: STARTTLS stays disabled. */
  tls?: { key: string; cert: string };
}

function makeServer(store: Store, opts: SmtpOptions): SMTPServer {
  return new SMTPServer({
    authOptional: true,
    authMethods: ['PLAIN', 'LOGIN'],
    allowInsecureAuth: true, // without this smtp-server hides AUTH on plain connections, and clients that send credentials fail
    disabledCommands: opts.tls ? [] : ['STARTTLS'],
    ...(opts.tls ? { key: opts.tls.key, cert: opts.tls.cert } : {}),
    size: opts.maxSize ?? MAX_MESSAGE_BYTES,
    logger: false,
    // catch-all: any non-empty credentials are accepted. They are never stored: the session user is a constant.
    onAuth: (auth, _s, cb) =>
      auth.username && auth.password ? cb(null, { user: 'anonymous' }) : cb(new Error('Invalid username or password')),
    onData(stream, session, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', async () => {
        try {
          // smtp-server truncates an oversize body and flags it; storing the truncated mail would be silently wrong
          if ((stream as unknown as { sizeExceeded?: boolean }).sizeExceeded) {
            return cb(Object.assign(new Error('Message exceeds fixed maximum message size'), { responseCode: 552 }));
          }
          const raw = Buffer.concat(chunks);
          // html-only mail: skip mailparser's html->text so our td-aware stripper in extract.ts runs
          const m = await simpleParser(raw, { skipHtmlToText: true });
          const html = typeof m.html === 'string' ? m.html : '';
          const text = cleanText(m.text ?? '', html);
          const envelope_to = session.envelope.rcptTo.map((r) => r.address);
          store.add({
            from: session.envelope.mailFrom ? session.envelope.mailFrom.address : addr(m.from),
            to: envelope_to[0] ?? '',
            envelope_to,
            header_to: addr(m.to),
            cc: addr(m.cc),
            subject: m.subject ?? '',
            extracted_otp: extractOtp(text),
            action_links: extractLinks(m.text ?? '', html),
            clean_text: text,
            html,
            raw: raw.toString('utf8'),
            attachments: m.attachments.map((a) => ({ filename: a.filename ?? '', content_type: a.contentType, size: a.size })),
          });
          cb();
        } catch (e) { cb(e as Error); }
      });
    },
  });
}

export function startSmtp(store: Store, port: number, binds: Bind[] = resolveBinds(), opts: SmtpOptions = {}): Promise<Bound<SMTPServer>> {
  return bindAll(
    binds,
    port,
    (host, p) => new Promise<SMTPServer>((resolve, reject) => {
      const server = makeServer(store, opts);
      server.once('error', reject);
      server.listen(p, host, () => {
        server.off('error', reject);
        server.on('error', (e) => console.error('smtp:', e.message));
        resolve(server);
      });
    }),
    (server) => (server.server.address() as { port: number }).port,
    (server, done) => server.close(done),
  );
}
