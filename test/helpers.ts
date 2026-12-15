import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';

/** A port nothing is listening on right now (bind to 0, read it back, release it). */
export const freePort = () => new Promise<number>((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const p = (s.address() as net.AddressInfo).port;
    s.close(() => resolve(p));
  });
});

/**
 * Minimal SMTP dialogue: sends each line, waits for its (possibly multi-line) reply and returns every reply,
 * the 220 greeting first. For poking at EHLO / AUTH / oversize DATA without a mail library.
 */
export function smtpTalk(port: number, lines: string[], host = '127.0.0.1'): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const replies: string[] = [];
    let buf = '';
    let i = -1;
    const s = net.connect(port, host);
    const timer = setTimeout(() => { s.destroy(); reject(new Error('smtpTalk timed out; replies so far: ' + JSON.stringify(replies))); }, 8000);
    const next = () => {
      i++;
      if (i >= lines.length) { clearTimeout(timer); s.end(); resolve(replies); } else s.write(lines[i] + '\r\n');
    };
    s.on('data', (d) => {
      buf += d;
      for (;;) {
        const m = buf.match(/^(?:\d{3}-.*\r\n)*\d{3} .*\r\n/); // one complete reply
        if (!m) break;
        replies.push(m[0].trimEnd());
        buf = buf.slice(m[0].length);
        next();
      }
    });
    s.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

/** Run the real CLI with ephemeral ports; resolves with the --json-startup line once it is listening. */
export async function startCli(args: string[], kids: ChildProcess[]) {
  const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--smtp-port', '0', '--http-port', '0', '--json-startup', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  kids.push(p);
  const o = { out: '', err: '' };
  p.stdout!.on('data', (d) => (o.out += d));
  p.stderr!.on('data', (d) => (o.err += d));
  for (let i = 0; i < 200 && !o.out.includes('\n'); i++) await new Promise((r) => setTimeout(r, 100));
  if (!o.out.includes('\n')) throw new Error('CLI did not print its startup line:\n' + o.err);
  const info = JSON.parse(o.out.split('\n')[0]) as { smtpPort: number; httpPort: number | null; host: string };
  return { p, o, info };
}
