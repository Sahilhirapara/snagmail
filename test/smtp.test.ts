import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import tls from 'node:tls';
import nodemailer from 'nodemailer';
import { Store } from '../src/store.ts';
import { startSmtp } from '../src/smtp.ts';
import { startHttp } from '../src/http.ts';
import { selfSignedLocalhost } from '../src/tls.ts';
import { smtpTalk } from './helpers.ts';

const store = new Store(50);
const plain = await startSmtp(store, 0);
const small = await startSmtp(store, 0, undefined, { maxSize: 2000 }); // #17: tiny per-message limit
const cert = selfSignedLocalhost();
const secure = await startSmtp(store, 0, undefined, { tls: cert });
const http = await startHttp(store, 0);
after(() => { plain.close(); small.close(); secure.close(); http.closeAllConnections(); http.close(); });

// ---- AUTH
test('EHLO advertises AUTH PLAIN LOGIN on a plain connection', async () => {
  const r = await smtpTalk(plain.port, ['EHLO test.local']);
  assert.match(r[1], /AUTH[ =].*PLAIN/);
  assert.match(r[1], /AUTH[ =].*LOGIN/);
});

test('any non-empty credentials are accepted and the mail is delivered', async () => {
  const t = nodemailer.createTransport({ host: '127.0.0.1', port: plain.port, secure: false, ignoreTLS: true, auth: { user: 'anyone', pass: 'whatever' } });
  await t.sendMail({ from: 'a@b.c', to: 'auth@t.l', subject: 'auth ok', text: 'code is 424242' });
  assert.equal(store.list({ to: 'auth@t.l' })[0].extracted_otp, '424242');
});

test('empty credentials are rejected (535)', async () => {
  const empty = Buffer.from('\0\0').toString('base64'); // PLAIN: authzid, user, pass all empty
  const r = await smtpTalk(plain.port, ['EHLO test.local', 'AUTH PLAIN ' + empty]);
  assert.match(r[2], /^535/);
});

test('credentials never appear in the REST API or MCP output', async () => {
  const t = nodemailer.createTransport({ host: '127.0.0.1', port: plain.port, secure: false, ignoreTLS: true, auth: { user: 'secret-user-xyz', pass: 'secret-pass-xyz' } });
  await t.sendMail({ from: 'a@b.c', to: 'leak@t.l', subject: 'leak check', text: 'hello' });
  const id = store.list({ to: 'leak@t.l' })[0].id;
  const B = `http://127.0.0.1:${http.port}`;
  const rest = await (await fetch(`${B}/api/v1/emails/${id}`)).text() + await (await fetch(`${B}/api/v1/emails`)).text();
  const mcp = await (await fetch(B + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_email', arguments: { id, format: 'raw' } } }),
  })).text();
  for (const out of [rest, mcp, JSON.stringify(store.list({}, 100))]) assert.doesNotMatch(out, /secret-(user|pass)-xyz/);
});

// ---- #17
test('#17 a message over the size limit is rejected with 552 and not stored', async () => {
  const before = store.list({}, 100).length;
  const body = 'Subject: too big\r\n\r\n' + 'x'.repeat(6000) + '\r\n.';
  const r = await smtpTalk(small.port, ['EHLO test.local', 'MAIL FROM:<a@b.c>', 'RCPT TO:<big@t.l>', 'DATA', body]);
  assert.match(r[r.length - 1], /^552/);
  assert.equal(store.list({}, 100).length, before, 'the truncated mail must not be stored');
  assert.equal(store.list({ to: 'big@t.l' }).length, 0);
});
test('#17 a message under the limit is still accepted', async () => {
  const t = nodemailer.createTransport({ host: '127.0.0.1', port: small.port, secure: false, ignoreTLS: true });
  await t.sendMail({ from: 'a@b.c', to: 'ok@t.l', subject: 'small', text: 'code is 135790' });
  assert.equal(store.list({ to: 'ok@t.l' }).length, 1);
});

// ---- STARTTLS
test('STARTTLS is not offered by default, and is when enabled', async () => {
  assert.doesNotMatch((await smtpTalk(plain.port, ['EHLO test.local']))[1], /STARTTLS/);
  assert.match((await smtpTalk(secure.port, ['EHLO test.local']))[1], /STARTTLS/);
});

test('STARTTLS: a client can upgrade and deliver; the served certificate is the one we gave', async () => {
  const t = nodemailer.createTransport({
    host: '127.0.0.1', port: secure.port, secure: false, requireTLS: true,
    tls: { ca: cert.cert, servername: 'localhost' }, // trusts only our cert, so this fails if a different one is served
    auth: { user: 'u', pass: 'p' },
  });
  await t.sendMail({ from: 'a@b.c', to: 'tls@t.l', subject: 'over tls', text: 'code is 777888' });
  assert.equal(store.list({ to: 'tls@t.l' })[0].extracted_otp, '777888');
});

test('the generated certificate is self-signed, valid now, and covers localhost / 127.0.0.1 / ::1', async () => {
  const x = new (await import('node:crypto')).X509Certificate(cert.cert);
  assert.ok(new Date(x.validFrom) <= new Date() && new Date() <= new Date(x.validTo));
  assert.ok(x.checkHost('localhost'));
  assert.ok(x.checkIP('127.0.0.1'));
  assert.ok(x.checkIP('::1'));
  assert.ok(x.verify(x.publicKey), 'self-signed');
  assert.ok(tls.createSecureContext({ key: cert.key, cert: cert.cert }), 'key and cert load together');
});
