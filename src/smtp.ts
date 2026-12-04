import { SMTPServer } from 'smtp-server';
import { simpleParser, type AddressObject } from 'mailparser';
import { cleanText, extractLinks, extractOtp } from './extract.js';
import { type Store } from './store.js';

const addr = (a?: AddressObject | AddressObject[]) => (a ? [a].flat().map((x) => x.text).join(', ') : '');

export function startSmtp(store: Store, port: number): Promise<SMTPServer> {
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    size: 25 * 1024 * 1024,
    logger: false,
    onAuth: (auth, _s, cb) => cb(null, { user: auth.username }), // catch-all: any creds accepted
    onData(stream, session, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', async () => {
        try {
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
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); server.on('error', (e) => console.error('smtp:', e.message)); resolve(server); });
  });
}
