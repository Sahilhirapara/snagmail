import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import nodemailer from 'nodemailer';
import { Store } from '../src/store.ts';
import { startSmtp } from '../src/smtp.ts';
import { originAllowed, parseTimeout, startHttp } from '../src/http.ts';

const store = new Store(100);
const smtp = await startSmtp(store, 0);
const http = await startHttp(store, 0);
const SP = smtp.port, HP = http.port, B = `http://127.0.0.1:${HP}`;
after(() => { http.closeAllConnections(); http.close(); smtp.close(); });

const mail = nodemailer.createTransport({ host: '127.0.0.1', port: SP, secure: false, ignoreTLS: true });
const send = (to: string, subject: string, o: { text?: string; html?: string }) => mail.sendMail({ from: 'a@b.c', to, subject, ...o });

const rawUpgrade = (origin: string | null) => new Promise<string>((resolve) => {
  const s = net.connect(HP, '127.0.0.1', () => {
    s.write(['GET /ws HTTP/1.1', `Host: 127.0.0.1:${HP}`, 'Upgrade: websocket', 'Connection: Upgrade',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', ...(origin === null ? [] : [`Origin: ${origin}`]), '', ''].join('\r\n'));
  });
  let d = '';
  s.on('data', (c) => { d += c; if (d.includes('\r\n')) s.destroy(); });
  s.on('error', () => {});
  s.on('close', () => resolve(d.split('\r\n')[0]));
  setTimeout(() => s.destroy(), 2000);
});

// #1
test('#1 originAllowed never throws', () => {
  for (const o of ['null', 'garbage', '', 'http://', '::::', 'http://evil.example', 'file://']) {
    assert.doesNotThrow(() => originAllowed(o));
  }
  assert.equal(originAllowed(undefined), true);
  assert.equal(originAllowed('http://localhost:3000'), true);
  assert.equal(originAllowed('http://127.0.0.1:8025'), true);
  assert.equal(originAllowed('http://[::1]:8025'), true);
  assert.equal(originAllowed('null'), false);
  assert.equal(originAllowed('garbage'), false);
  assert.equal(originAllowed('http://evil.example'), false);
});
test('#1 WS upgrade with Origin: null / garbage / foreign gets 403 and the server survives', async () => {
  for (const o of ['null', 'garbage', 'https://evil.example']) {
    assert.match(await rawUpgrade(o), /403/, `origin ${o}`);
  }
  assert.match(await rawUpgrade('http://localhost:3000'), /101/); // legit origin still upgrades
  assert.match(await rawUpgrade(null), /101/); // no Origin (non-browser client) still upgrades
  assert.equal((await fetch(B + '/')).status, 200); // process is alive
});

// #8
test('#8 parseTimeout', () => {
  assert.equal(parseTimeout('0'), 0);
  assert.equal(parseTimeout(undefined), 30_000);
  assert.equal(parseTimeout(''), 30_000);
  assert.equal(parseTimeout('abc'), 30_000);
  assert.equal(parseTimeout('-5'), 30_000);
  assert.equal(parseTimeout('1500'), 1500);
  assert.equal(parseTimeout('99999999'), 300_000);
});
test('#8 REST wait timeout_ms=0 returns 408 immediately, not after 30s', async () => {
  const t0 = Date.now();
  const r = await fetch(B + '/api/v1/emails/wait?to=nobody@x.y&timeout_ms=0');
  assert.equal(r.status, 408);
  assert.ok(Date.now() - t0 < 2000, 'took ' + (Date.now() - t0) + 'ms');
});

// #3 over the wire
test('#3 REST: since without millis works, invalid since -> 400 with a clear message', async () => {
  await send('since@t.l', 'since probe', { text: 'code is 111222' });
  const before = new Date(Date.now() - 5000).toISOString().slice(0, 19) + 'Z'; // no millis
  const r = await fetch(`${B}/api/v1/emails/wait?to=since@t.l&since_timestamp=${before}&timeout_ms=500`);
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { extracted_otp: string }).extracted_otp, '111222');
  const bad = await fetch(`${B}/api/v1/emails/wait?to=since@t.l&since_timestamp=banana&timeout_ms=500`);
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /invalid since_timestamp/);
});
test('#3 MCP: invalid since_timestamp surfaces the message', async () => {
  const r = await fetch(B + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait_for_email', arguments: { since_timestamp: 'banana', timeout_ms: 100 } } }),
  });
  assert.match(await r.text(), /invalid since_timestamp/);
});

// #4 / #6 end to end through SMTP
test('#4 html-only table email -> OTP extracted end to end', async () => {
  await send('tbl@t.l', 'Your code', { html: '<table><tr><td>Verification code</td><td>482910</td></tr></table>' });
  const e = store.list({ to: 'tbl@t.l' })[0];
  assert.equal(e.extracted_otp, '482910');
  assert.equal(e.clean_text, 'Verification code 482910');
});
test('#6 email with an out-of-range entity is accepted, not dropped', async () => {
  await send('ent@t.l', 'Verify', { html: '<p>code 654321</p><a href="https://x.dev/verify?a=&#99999999;">Verify &#99999999;</a>' });
  const e = store.list({ to: 'ent@t.l' })[0];
  assert.ok(e, 'email must be stored');
  assert.equal(e.extracted_otp, '654321');
  assert.equal(e.action_links[0].type, 'verify');
});

// #15 over the wire
test('#15 REST client disconnect frees the waiter', async () => {
  const base = store.listenerCount('email');
  const ac = new AbortController();
  const p = fetch(B + '/api/v1/emails/wait?to=ghost@t.l&timeout_ms=60000', { signal: ac.signal }).catch(() => {});
  for (let i = 0; i < 50 && store.listenerCount('email') === base; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.listenerCount('email'), base + 1, 'waiter registered');
  ac.abort();
  await p;
  for (let i = 0; i < 50 && store.listenerCount('email') > base; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.listenerCount('email'), base, 'waiter removed after disconnect');
});
