import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import { Store } from '../src/store.ts';
import { startSmtp } from '../src/smtp.ts';
import { startHttp } from '../src/http.ts';

const store = new Store(5);
const smtp = await startSmtp(store, 0);
const http = await startHttp(store, 0);
after(() => { smtp.close(); http.close(); });

const mail = nodemailer.createTransport({ host: '127.0.0.1', port: smtp.port, secure: false, ignoreTLS: true });
const send = (to: string, subject: string, text: string, html?: string, bcc?: string) =>
  mail.sendMail({ from: 'app@x.local', to, bcc, subject, text, html });

test('wait_for_email resolves on arrival with OTP + link, envelope match', async () => {
  const p = store.wait({ to: 'QA-*@test.local' }, 5000);
  await send('qa-42@test.local', 'Verify', 'Your code is 482910', '<a href="http://localhost:3000/verify?token=abc">Verify Email</a>');
  const e = (await p)!;
  assert.equal(e.extracted_otp, '482910');
  assert.equal(e.action_links[0].type, 'verify');
});

test('bcc recipient matched via envelope', async () => {
  await send('a@test.local', 'Hi', 'hello', undefined, 'secret@test.local');
  assert.equal(store.list({ to: 'secret@test.local' }).length, 1);
});

test('wait times out cleanly', async () => assert.equal(await store.wait({ to: 'nobody@x' }, 50), null));

test('REST + MCP over HTTP', async () => {
  const list = await (await fetch(`http://127.0.0.1:${http.port}/api/v1/emails`)).json() as any[];
  assert.ok(list.length >= 2 && !('html' in list[0]));
  const r = await fetch(`http://127.0.0.1:${http.port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_emails', arguments: { limit: 1 } } }),
  });
  assert.match(await r.text(), /extracted_otp/);
});

test('ring buffer caps', async () => {
  for (let i = 0; i < 6; i++) await send('r@test.local', 's' + i, 'x');
  assert.equal(store.list({}, 100).length, 5);
});

test('wait returns NEWEST existing match', async () => {
  await send('n@test.local', 'first', 'code 111111');
  await send('n@test.local', 'second', 'code 222222');
  assert.equal((await store.wait({ to: 'n@test.local' }, 50))!.extracted_otp, '222222');
});
