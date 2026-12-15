import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import { freePort } from './helpers.ts';

const kids: ChildProcess[] = [];
after(() => kids.forEach((k) => k.kill()));

const hasV6 = await new Promise<boolean>((res) => {
  const s = net.createServer().once('error', () => res(false));
  s.listen(0, '::1', () => s.close(() => res(true)));
});
const lanIp = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

function start(args: string[]) {
  const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  kids.push(p);
  const o = { err: '' };
  p.stderr!.on('data', (d) => (o.err += d));
  return { p, o };
}
const ready = async (o: { err: string }, what = 'UI + REST') => {
  for (let i = 0; i < 200 && !o.err.includes(what); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(o.err, new RegExp(what.replace('+', '\\+')), 'server did not start:\n' + o.err);
};
const exited = (p: ChildProcess) => new Promise<number | null>((res, rej) => {
  const t = setTimeout(() => rej(new Error('did not exit')), 15_000);
  p.once('exit', (c) => { clearTimeout(t); res(c); });
});
const raw = (port: number, host: string, lines: string[]) => new Promise<string>((resolve) => {
  const s = net.connect(port, host, () => s.write([...lines, '', ''].join('\r\n')));
  let d = '';
  s.on('data', (c) => { d += c; if (d.includes('\r\n')) s.destroy(); });
  s.on('error', () => resolve('ERR'));
  s.on('close', () => resolve(d.split('\r\n')[0] || 'CLOSED'));
  setTimeout(() => s.destroy(), 2000);
});
const get = (port: number, hostHeader: string) => raw(port, '127.0.0.1', ['GET /api/v1/info HTTP/1.1', `Host: ${hostHeader}`, 'Connection: close']);
const up = (port: number, host: string, origin: string) => raw(port, '127.0.0.1', ['GET /ws HTTP/1.1', `Host: ${host}`, 'Upgrade: websocket', 'Connection: Upgrade',
  'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', `Origin: ${origin}`]);

// ---- #18
test('#18 --host 0.0.0.0: loud warning, reachable, Host check relaxed, /info reports it', async () => {
  const [sp, hp] = [await freePort(), await freePort()];
  const { p, o } = start(['--host', '0.0.0.0', '--smtp-port', String(sp), '--http-port', String(hp)]);
  await ready(o);
  assert.match(o.err, /WARNING: listening on 0\.0\.0\.0/);
  assert.match(o.err, /no authentication/);
  assert.match(o.err, new RegExp(`SMTP catching on 0\\.0\\.0\\.0:${sp}`));
  assert.match(await get(hp, 'host.docker.internal:' + hp), / 200 /); // Docker's name for the host: not blocked
  assert.match(await get(hp, `192.168.9.9:${hp}`), / 200 /);
  const info = await (await fetch(`http://127.0.0.1:${hp}/api/v1/info`)).json() as { host: string; smtp_port: number };
  assert.equal(info.host, '0.0.0.0');
  assert.equal(info.smtp_port, sp);
  if (lanIp) assert.equal((await fetch(`http://${lanIp}:${hp}/api/v1/info`)).status, 200, 'reachable on the LAN address');
  // same-origin WS passes, a foreign origin does not
  assert.match(await up(hp, `192.168.9.9:${hp}`, `http://192.168.9.9:${hp}`), /101/);
  assert.match(await up(hp, `192.168.9.9:${hp}`, 'http://evil.example'), /403/);
  p.kill();
});

test('#18 default (no --host): no warning, foreign Host refused', async () => {
  const [sp, hp] = [await freePort(), await freePort()];
  const { p, o } = start(['--smtp-port', String(sp), '--http-port', String(hp)]);
  await ready(o);
  assert.doesNotMatch(o.err, /WARNING/);
  assert.match(await get(hp, 'evil.example'), / 40[03] /);
  assert.match(await get(hp, `localhost:${hp}`), / 200 /);
  p.kill();
});

test('#18 --host 127.0.0.1 binds IPv4 only: no warning, nothing on ::1', async () => {
  const [sp, hp] = [await freePort(), await freePort()];
  const { p, o } = start(['--host', '127.0.0.1', '--smtp-port', String(sp), '--http-port', String(hp)]);
  await ready(o);
  assert.doesNotMatch(o.err, /WARNING/);
  assert.match(o.err, new RegExp(`SMTP catching on 127\\.0\\.0\\.1:${sp}(?! and)`));
  assert.match(await get(hp, `127.0.0.1:${hp}`), / 200 /);
  if (hasV6) assert.equal(await raw(hp, '::1', ['GET / HTTP/1.1', `Host: [::1]:${hp}`]), 'ERR');
  p.kill();
});

test('#18 --host with an address this machine does not own fails clearly, exit 1', async () => {
  const { p, o } = start(['--host', '203.0.113.9', '--smtp-port', String(await freePort()), '--http-port', String(await freePort())]);
  assert.equal(await exited(p), 1);
  assert.match(o.err, /SMTP failed/);
});

test('#18 --host with no value / empty value prints usage, exit 1', async () => {
  for (const args of [['--host'], ['--host', '']]) {
    const { p, o } = start(args);
    assert.equal(await exited(p), 1);
    assert.match(o.err, /Usage: snagmail/);
  }
});

// ---- #7 end to end through the real CLI
test('#7 CLI default: logs both loopbacks and serves on [::1]', { skip: hasV6 ? false : 'no IPv6' }, async () => {
  const [sp, hp] = [await freePort(), await freePort()];
  const { p, o } = start(['--smtp-port', String(sp), '--http-port', String(hp)]);
  await ready(o);
  assert.match(o.err, new RegExp(`SMTP catching on 127\\.0\\.0\\.1:${sp} and \\[::1\\]:${sp}`));
  assert.equal((await fetch(`http://[::1]:${hp}/api/v1/info`)).status, 200);
  p.kill();
});
