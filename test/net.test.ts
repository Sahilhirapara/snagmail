import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import nodemailer from 'nodemailer';
import { Store } from '../src/store.ts';
import { startSmtp } from '../src/smtp.ts';
import { originAllowed, startHttp } from '../src/http.ts';
import { fmtHosts, isLoopback, resolveBinds } from '../src/net.ts';
import { freePort } from './helpers.ts';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const hasV6 = await new Promise<boolean>((res) => {
  const s = net.createServer().once('error', () => res(false));
  s.listen(0, '::1', () => s.close(() => res(true)));
});
const skipV6 = hasV6 ? false : 'IPv6 loopback not available on this machine';

const store = new Store(50);
const smtp = await startSmtp(store, 0);
const SP = smtp.port;
const http = await startHttp(store, 0, { smtpPort: SP });
const HP = http.port;
after(() => { http.close(); smtp.close(); });

const send = (host: string, to: string) =>
  nodemailer.createTransport({ host, port: SP, secure: false, ignoreTLS: true }).sendMail({ from: 'a@b.c', to, subject: 'hi ' + host, text: 'code is 123456' });

const raw = (port: number, host: string, lines: string[]) => new Promise<string>((resolve) => {
  const s = net.connect(port, host, () => s.write([...lines, '', ''].join('\r\n')));
  let d = '';
  s.on('data', (c) => { d += c; if (d.includes('\r\n')) s.destroy(); });
  s.on('error', () => {});
  s.on('close', () => resolve(d.split('\r\n')[0]));
  setTimeout(() => s.destroy(), 2000);
});

// ---- #7 dual-stack localhost
test('#7 default binds 127.0.0.1 and (when available) ::1 for both SMTP and HTTP', () => {
  const want = hasV6 ? ['127.0.0.1', '::1'] : ['127.0.0.1'];
  assert.deepEqual(smtp.hosts, want);
  assert.deepEqual(http.hosts, want);
});
test('#7 SMTP delivers over ::1', { skip: skipV6 }, async () => {
  await send('::1', 'v6@t.l');
  assert.equal(store.list({ to: 'v6@t.l' }).length, 1);
});
test('#7 SMTP delivers over 127.0.0.1 and over the name "localhost"', async () => {
  await send('127.0.0.1', 'v4@t.l');
  await send('localhost', 'name@t.l'); // whichever family the OS resolves first must answer
  assert.equal(store.list({ to: 'v4@t.l' }).length, 1);
  assert.equal(store.list({ to: 'name@t.l' }).length, 1);
});
test('#7 HTTP answers on [::1] with a [::1] Host header (guard allows it)', { skip: skipV6 }, async () => {
  const r = await fetch(`http://[::1]:${HP}/api/v1/info`);
  assert.equal(r.status, 200);
  assert.equal((await fetch(`http://localhost:${HP}/`)).status, 200);
});
test('#7 Host guard: [::1] / localhost / 127.0.0.1 pass, foreign Host is refused', async () => {
  for (const h of [`[::1]:${HP}`, `localhost:${HP}`, `127.0.0.1:${HP}`]) {
    assert.match(await raw(HP, '127.0.0.1', ['GET /api/v1/info HTTP/1.1', `Host: ${h}`, 'Connection: close']), / 200 /, h);
  }
  assert.match(await raw(HP, '127.0.0.1', ['GET /api/v1/info HTTP/1.1', 'Host: evil.example', 'Connection: close']), / 40[03] /);
});
test('#7 WS: [::1] origin ok, DNS-rebinding origin (Origin == Host == attacker) refused in loopback mode', async () => {
  assert.equal(originAllowed(`http://[::1]:${HP}`), true);
  assert.equal(originAllowed('http://evil.example:8025', { exposed: false, host: 'evil.example:8025' }), false);
  const up = (host: string, origin: string) => raw(HP, '127.0.0.1', ['GET /ws HTTP/1.1', `Host: ${host}`, 'Upgrade: websocket', 'Connection: Upgrade',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', `Origin: ${origin}`]);
  assert.match(await up(`[::1]:${HP}`, `http://[::1]:${HP}`), /101/);
  assert.match(await up(`evil.example:${HP}`, `http://evil.example:${HP}`), /403/);
});
test('#7 an optional ::1 bind that fails (port taken) is skipped, startup still succeeds', { skip: skipV6 }, async () => {
  const blocker = net.createServer();
  await new Promise<void>((r) => blocker.listen(0, '::1', r));
  const taken = (blocker.address() as net.AddressInfo).port;
  try {
    const s = await startSmtp(new Store(), taken);
    assert.deepEqual(s.hosts, ['127.0.0.1']);
    assert.equal(s.skipped.length, 1);
    assert.equal(s.skipped[0].code, 'EADDRINUSE');
    await new Promise<void>((r) => s.close(r));
  } finally { await new Promise((r) => blocker.close(r)); }
});

// ---- #18 --host plumbing
test('#18 resolveBinds / isLoopback / fmtHosts', () => {
  assert.deepEqual(resolveBinds(), [{ host: '127.0.0.1', optional: false }, { host: '::1', optional: true }]);
  assert.deepEqual(resolveBinds('localhost'), resolveBinds());
  assert.deepEqual(resolveBinds('0.0.0.0'), [{ host: '0.0.0.0', optional: false }]);
  assert.deepEqual(resolveBinds('[::1]'), [{ host: '::1', optional: false }]);
  for (const h of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) assert.equal(isLoopback(h), true, h);
  for (const h of ['0.0.0.0', '::', '192.168.1.5', 'example.com']) assert.equal(isLoopback(h), false, h);
  assert.equal(fmtHosts(['127.0.0.1', '::1'], 1025), '127.0.0.1:1025 and [::1]:1025');
});
test('#18 exposed mode: same-origin WS allowed, cross-origin and malformed refused', () => {
  const o = { exposed: true, host: '192.168.1.5:8025' };
  assert.equal(originAllowed('http://192.168.1.5:8025', o), true);
  assert.equal(originAllowed('http://evil.example', o), false);
  assert.equal(originAllowed('null', o), false);
  assert.equal(originAllowed('http://192.168.1.5:8025', { exposed: false, host: '192.168.1.5:8025' }), false);
});
test('#18 a required bind that fails rejects and releases the ones already bound', async () => {
  const port = await freePort();
  await assert.rejects(startSmtp(new Store(), port, [{ host: '127.0.0.1', optional: false }, { host: '203.0.113.9', optional: false }]));
  const probe = net.createServer();
  await new Promise<void>((res, rej) => probe.once('error', rej).listen(port, '127.0.0.1', res)); // would throw EADDRINUSE if leaked
  await new Promise((r) => probe.close(r));
});

// ---- #19 /api/v1/info
test('#19 GET /api/v1/info', async () => {
  const r = await fetch(`http://127.0.0.1:${HP}/api/v1/info`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { smtp_port: SP, http_port: HP, host: 'localhost', version: VERSION, max_emails: 50, evicted_count: 0 });
});
test('#19 the UI reads its SMTP hint from /api/v1/info instead of hard-coding it', async () => {
  const html = await (await fetch(`http://127.0.0.1:${HP}/`)).text();
  assert.match(html, /\/api\/v1\/info/);
  assert.doesNotMatch(html, /SMTP_PORT=1025/);
});
