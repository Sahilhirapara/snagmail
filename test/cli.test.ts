import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { freePort } from './helpers.ts';

const run = (args: string[]) => spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
const collect = (p: ReturnType<typeof run>) => {
  const o = { err: '' };
  p.stderr!.on('data', (d) => (o.err += d));
  return o;
};
const exited = (p: ReturnType<typeof run>, ms: number) => new Promise<number | null>((res, rej) => {
  const t = setTimeout(() => { p.kill(); rej(new Error('did not exit within ' + ms + 'ms')); }, ms);
  p.once('exit', (c) => { clearTimeout(t); res(c); });
});
const portFree = (port: number) => new Promise<boolean>((res) => {
  const s = net.createServer().once('error', () => res(false)).once('listening', () => s.close(() => res(true)));
  s.listen(port, '127.0.0.1');
});

// #10
test('#10 unknown flag -> usage text + exit 1, no stack trace', async () => {
  const p = run(['--bogus']);
  const o = collect(p);
  assert.equal(await exited(p, 15_000), 1);
  assert.match(o.err, /Unknown option '--bogus'/);
  assert.match(o.err, /Usage: snagmail/);
  assert.doesNotMatch(o.err, /\n\s+at /);
});

// #20
for (const [flag, val] of [['--smtp-port', '70000'], ['--smtp-port', '1.5'], ['--http-port', '70000'], ['--max-emails', '0'], ['--smtp-port', 'abc']] as const) {
  test(`#20 ${flag} ${val} rejected`, async () => {
    const p = run([flag, val]);
    const o = collect(p);
    assert.equal(await exited(p, 15_000), 1);
    assert.match(o.err, new RegExp(`invalid ${flag}`));
    assert.match(o.err, /Usage: snagmail/);
  });
}

// #2
test('#2 --mcp-stdio exits and frees its ports when stdin closes', async () => {
  const [sp, hp] = [await freePort(), await freePort()];
  const p = run(['--mcp-stdio', '--smtp-port', String(sp), '--http-port', String(hp)]);
  const o = collect(p);
  for (let i = 0; i < 150 && !o.err.includes('MCP stdio ready'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(o.err, /MCP stdio ready/);
  assert.equal(await portFree(sp), false, 'SMTP port held while running');
  p.stdin!.end(); // the IDE closed
  assert.equal(await exited(p, 8000), 0);
  assert.match(o.err, /stdin closed; shutting down/);
  assert.equal(await portFree(sp), true, 'SMTP port freed');
  assert.equal(await portFree(hp), true, 'HTTP port freed');
});
