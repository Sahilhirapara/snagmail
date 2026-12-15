import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { testFiles } from './discover.mjs';

const dir = new URL('.', import.meta.url);
const sources = readdirSync(dir)
  .filter((f) => f.endsWith('.ts') && f !== 'hygiene.test.ts')
  .map((f) => ({ f, text: readFileSync(new URL(f, dir), 'utf8') }));

// #22
test('#22 `npm test` discovers test files instead of listing them by hand', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.doesNotMatch(pkg.scripts.test, /\.test\.ts/, 'no hand-maintained file list in package.json');
  const onDisk = readdirSync(dir).filter((f) => f.endsWith('.test.ts')).map((f) => 'test/' + f);
  assert.deepEqual(testFiles(), onDisk.sort());
  assert.ok(testFiles().includes('test/hygiene.test.ts'), 'includes itself');
});

test('#22 tests never bind fixed ports: in-process servers use port 0', () => {
  for (const { f, text } of sources) {
    assert.doesNotMatch(text, /start(?:Smtp|Http)\([^,)]+,\s*\d{2,5}\b/, `${f}: startSmtp/startHttp with a literal port`);
    assert.doesNotMatch(text, /\.listen\(\s*\d{2,5}\b/, `${f}: listen() with a literal port`);
  }
});

test('#22 spawned CLIs get ephemeral or freshly-probed ports, never literals', () => {
  for (const { f, text } of sources) {
    for (const m of text.matchAll(/--(?:smtp|http)-port['"],\s*['"](\d+)['"]/g)) {
      const n = Number(m[1]);
      assert.ok(n === 0 || n > 65535, `${f}: literal port ${n} (only 0 or deliberately-invalid values may be hard-coded)`);
    }
  }
});

test('#22 the old fixed ports are gone', () => {
  const old = [21025, 28025, 23025, 29025, 24025, 30025, 24026, 24027, 33025, 39025, 36025, 42025, 36026, 42026, 36027, 42027, 36028, 42028, 36029, 42029];
  for (const { f, text } of sources) for (const p of old) assert.ok(!text.includes(String(p)), `${f} still mentions port ${p}`);
});
