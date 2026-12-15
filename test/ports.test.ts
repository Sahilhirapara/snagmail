import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import nodemailer from 'nodemailer';
import { WebSocket } from 'ws';
import { Store } from '../src/store.ts';
import { startSmtp } from '../src/smtp.ts';
import { startHttp } from '../src/http.ts';
import { selfSignedLocalhost } from '../src/tls.ts';
import { smtpTalk, startCli } from './helpers.ts';

const kids: ChildProcess[] = [];
const tmp = mkdtempSync(join(tmpdir(), 'snagmail-test-'));
after(() => { kids.forEach((k) => k.kill()); rmSync(tmp, { recursive: true, force: true }); });

const hasV6 = await new Promise<boolean>((res) => {
  const s = net.createServer().once('error', () => res(false));
  s.listen(0, '::1', () => s.close(() => res(true)));
});
const exited = (p: ChildProcess) => new Promise<number | null>((res, rej) => {
  const t = setTimeout(() => rej(new Error('did not exit')), 15_000);
  p.once('exit', (c) => { clearTimeout(t); res(c); });
});
const run = (args: string[]) => {
  const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  kids.push(p);
  const o = { out: '', err: '' };
  p.stdout!.on('data', (d) => (o.out += d));
  p.stderr!.on('data', (d) => (o.err += d));
  return { p, o };
};

// ---- ephemeral ports
test('port 0: SMTP and HTTP get real, different ports; the IPv4 and IPv6 listeners share one', async () => {
  const store = new Store();
  const smtp = await startSmtp(store, 0);
  const http = await startHttp(store, 0, { smtpPort: smtp.port });
  try {
    assert.ok(smtp.port > 0 && http.port > 0);
    assert.notEqual(smtp.port, http.port);
    for (const s of smtp.servers) assert.equal((s.server.address() as net.AddressInfo).port, smtp.port);
    for (const s of http.servers) assert.equal((s.address() as net.AddressInfo).port, http.port);
    if (hasV6) {
      await smtpTalk(smtp.port, ['EHLO a'], '::1'); // same number answers on ::1
      assert.equal((await fetch(`http://[::1]:${http.port}/api/v1/info`)).status, 200);
    }
    const info = await (await fetch(`http://127.0.0.1:${http.port}/api/v1/info`)).json() as { smtp_port: number; http_port: number };
    assert.equal(info.smtp_port, smtp.port, 'info reports the resolved SMTP port, not 0');
    assert.equal(info.http_port, http.port, 'info reports the resolved HTTP port, not 0');
  } finally {
    http.closeAllConnections(); http.close(); smtp.close();
  }
});

test('--smtp-port 0 --http-port 0 --json-startup prints exactly one parseable line on stdout', async () => {
  const { o, info } = await startCli([], kids);
  assert.ok(info.smtpPort > 0 && info.httpPort! > 0 && info.smtpPort !== info.httpPort);
  assert.equal(info.host, 'localhost');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(o.out.trim().split('\n').length, 1, 'nothing else on stdout: ' + JSON.stringify(o.out));
  assert.deepEqual(Object.keys(info), ['smtpPort', 'httpPort', 'host']);
  const live = await (await fetch(`http://127.0.0.1:${info.httpPort}/api/v1/info`)).json() as { smtp_port: number; http_port: number };
  assert.equal(live.smtp_port, info.smtpPort);
  assert.equal(live.http_port, info.httpPort);
  assert.match(o.err, new RegExp(`SMTP catching on 127\\.0\\.0\\.1:${info.smtpPort}`)); // logs stay on stderr
});

test('--json-startup reports the --host address as the host', async () => {
  const a = await startCli(['--host', '127.0.0.1'], kids);
  assert.equal(a.info.host, '127.0.0.1');
});

test('--json-startup together with --mcp-stdio is a usage error (stdout is the protocol)', async () => {
  const { p, o } = run(['--mcp-stdio', '--json-startup', '--smtp-port', '0', '--http-port', '0']);
  assert.equal(await exited(p), 1);
  assert.match(o.err, /--json-startup cannot be combined with --mcp-stdio/);
  assert.equal(o.out, '');
});

// ---- bounded memory visible in /api/v1/info
test('/api/v1/info exposes max_emails and a rising evicted_count', async () => {
  const store = new Store(2);
  const http = await startHttp(store, 0);
  try {
    const get = async () => (await (await fetch(`http://127.0.0.1:${http.port}/api/v1/info`)).json()) as { max_emails: number; evicted_count: number };
    assert.deepEqual(await get(), { ...(await get()), max_emails: 2, evicted_count: 0 });
    const mail = { from: 'a@b.c', to: 'x@y.z', envelope_to: ['x@y.z'], header_to: '', cc: '', subject: 's', extracted_otp: null, action_links: [], clean_text: '', html: '', raw: '', attachments: [] };
    for (let i = 0; i < 5; i++) store.add(mail);
    const after = await get();
    assert.equal(after.evicted_count, 3);
    assert.equal(store.list({}, 10).length, 2, 'FIFO: only the newest 2 remain');
  } finally { http.closeAllConnections(); http.close(); }
});

test('--max-emails caps the buffer in the real CLI and /info reports it', async () => {
  const { info } = await startCli(['--max-emails', '3'], kids);
  const t = nodemailer.createTransport({ host: '127.0.0.1', port: info.smtpPort, secure: false, ignoreTLS: true });
  for (let i = 0; i < 5; i++) await t.sendMail({ from: 'a@b.c', to: 'cap@t.l', subject: 'n' + i, text: 'x' });
  const live = await (await fetch(`http://127.0.0.1:${info.httpPort}/api/v1/info`)).json() as { max_emails: number; evicted_count: number };
  assert.equal(live.max_emails, 3);
  assert.equal(live.evicted_count, 2);
  const list = await (await fetch(`http://127.0.0.1:${info.httpPort}/api/v1/emails`)).json() as { subject: string }[];
  assert.deepEqual(list.map((e) => e.subject), ['n4', 'n3', 'n2']);
});

// ---- #13: the UI is told about evictions
test('#13 a WebSocket client receives {type:"evict", id} when the buffer drops an email', async () => {
  const store = new Store(2);
  const http = await startHttp(store, 0);
  const ws = new WebSocket(`ws://127.0.0.1:${http.port}/ws`);
  try {
    await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
    const msgs: { type: string; id?: string }[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
    const mail = { from: 'a@b.c', to: 'x@y.z', envelope_to: ['x@y.z'], header_to: '', cc: '', subject: 's', extracted_otp: null, action_links: [], clean_text: '', html: '', raw: '', attachments: [] };
    const first = store.add(mail);
    store.add(mail);
    store.add(mail); // evicts `first`
    for (let i = 0; i < 50 && !msgs.some((m) => m.type === 'evict'); i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(msgs.filter((m) => m.type === 'evict'), [{ type: 'evict', id: first.id }]);
  } finally { ws.close(); http.closeAllConnections(); http.close(); }
});
test('#13 the UI handles evict messages and caps its list at the server buffer size', async () => {
  const html = await (await import('node:fs/promises')).readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.match(html, /d\.type==='evict'/);
  assert.match(html, /info\.max_emails/);
});

// ---- STARTTLS flags through the real CLI
test('--tls-cert without --tls-key (and vice versa) is a usage error', async () => {
  for (const args of [['--starttls', '--tls-cert', 'a.pem'], ['--starttls', '--tls-key', 'a.pem']]) {
    const { p, o } = run(['--smtp-port', '0', '--http-port', '0', ...args]);
    assert.equal(await exited(p), 1);
    assert.match(o.err, /--tls-cert and --tls-key must be given together/);
  }
});
test('--tls-cert/--tls-key without --starttls is a usage error', async () => {
  const { p, o } = run(['--smtp-port', '0', '--http-port', '0', '--tls-cert', 'a.pem', '--tls-key', 'b.pem']);
  assert.equal(await exited(p), 1);
  assert.match(o.err, /need --starttls/);
});
test('--starttls with an unreadable cert file fails clearly', async () => {
  const { p, o } = run(['--smtp-port', '0', '--http-port', '0', '--starttls', '--tls-cert', join(tmp, 'nope.pem'), '--tls-key', join(tmp, 'nope.key')]);
  assert.equal(await exited(p), 1);
  assert.match(o.err, /cannot set up STARTTLS/);
});
test('without --starttls the CLI does not offer STARTTLS', async () => {
  const { info } = await startCli([], kids);
  assert.doesNotMatch((await smtpTalk(info.smtpPort, ['EHLO t']))[1], /STARTTLS/);
});
test('--starttls alone: self-signed certificate, STARTTLS offered, mail delivered over TLS', async () => {
  const { o, info } = await startCli(['--starttls'], kids);
  assert.match(o.err, /STARTTLS, self-signed certificate/);
  assert.match((await smtpTalk(info.smtpPort, ['EHLO t']))[1], /STARTTLS/);
  const t = nodemailer.createTransport({ host: '127.0.0.1', port: info.smtpPort, secure: false, requireTLS: true, tls: { rejectUnauthorized: false } });
  await t.sendMail({ from: 'a@b.c', to: 'st@t.l', subject: 'tls', text: 'code is 246810' });
  const list = await (await fetch(`http://127.0.0.1:${info.httpPort}/api/v1/emails?to=st@t.l`)).json() as { extracted_otp: string }[];
  assert.equal(list[0].extracted_otp, '246810');
});
test('--starttls --tls-cert/--tls-key serves exactly the supplied certificate', async () => {
  const c = selfSignedLocalhost();
  const certPath = join(tmp, 'c.pem'), keyPath = join(tmp, 'k.pem');
  writeFileSync(certPath, c.cert);
  writeFileSync(keyPath, c.key);
  const { o, info } = await startCli(['--starttls', '--tls-cert', certPath, '--tls-key', keyPath], kids);
  assert.match(o.err, /\(STARTTLS\)/);
  const t = nodemailer.createTransport({ host: '127.0.0.1', port: info.smtpPort, secure: false, requireTLS: true, tls: { ca: c.cert, servername: 'localhost' } });
  await t.sendMail({ from: 'a@b.c', to: 'mine@t.l', subject: 'own cert', text: 'code is 192837' }); // fails unless OUR cert is served
  const list = await (await fetch(`http://127.0.0.1:${info.httpPort}/api/v1/emails?to=mine@t.l`)).json() as unknown[];
  assert.equal(list.length, 1);
});
