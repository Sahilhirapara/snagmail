import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FilterError, Store, matches, type Email } from '../src/store.ts';

const base = { from: 'a@b.c', to: 'x@y.z', envelope_to: ['x@y.z'], header_to: '', cc: '', subject: 's', extracted_otp: null, action_links: [], clean_text: '', html: '', raw: '', attachments: [] };
const mk = (): Omit<Email, 'id' | 'received_at'> => ({ ...base });
const fake = { ...base, id: 'msg_1', received_at: '2026-12-04T07:15:32.784Z' } as Email;

// #3
test('#3 since without millis compares as time, not text', () => {
  assert.equal(matches(fake, { since: '2026-12-04T07:15:32Z' }), true); // received 0.784s after
  assert.equal(matches(fake, { since: '2026-12-04T07:15:32.784Z' }), false); // equal -> not "after"
  assert.equal(matches(fake, { since: '2026-12-04T07:15:33Z' }), false);
  assert.equal(matches(fake, { since: '2026-12-04T09:15:32+02:00' }), true); // offsets parse
});
test('#3 invalid since is a clear FilterError everywhere', () => {
  const s = new Store();
  for (const call of [() => s.list({ since: 'banana' }), () => s.clear({ since: 'banana' }), () => s.wait({ since: 'banana' }, 10)]) {
    assert.throws(call, (e: unknown) => e instanceof FilterError && /invalid since_timestamp: "banana"/.test((e as Error).message));
  }
});
test('#3 wait honours since', async () => {
  const s = new Store();
  s.add(mk());
  assert.equal(await s.wait({ since: new Date(Date.now() + 60_000).toISOString() }, 30), null); // nothing newer than the future
  assert.ok(await s.wait({ since: new Date(Date.now() - 60_000).toISOString() }, 30)); // existing mail is newer than a minute ago
});

// #9
test('#9 many concurrent waiters raise no listener warning', async () => {
  const s = new Store();
  let warned = false;
  const on = (w: Error) => { if (w.name === 'MaxListenersExceededWarning') warned = true; };
  process.on('warning', on);
  const ps = Array.from({ length: 20 }, (_, i) => s.wait({ to: `n${i}@x` }, 100));
  await Promise.all(ps);
  await new Promise((r) => setImmediate(r));
  process.off('warning', on);
  assert.equal(warned, false);
});

// #12
test('#12 clear emits only when something was removed', () => {
  const s = new Store();
  let n = 0;
  s.on('clear', () => n++);
  assert.equal(s.clear(), 0);
  assert.equal(n, 0);
  s.add(mk());
  assert.equal(s.clear({ to: 'other@x' }), 0);
  assert.equal(n, 0);
  assert.equal(s.clear(), 1);
  assert.equal(n, 1);
});

// #15
test('#15 aborting a wait frees its listener immediately', async () => {
  const s = new Store();
  const ac = new AbortController();
  const p = s.wait({ to: 'nobody@x' }, 60_000, ac.signal);
  assert.equal(s.listenerCount('email'), 1);
  ac.abort();
  assert.equal(await p, null);
  assert.equal(s.listenerCount('email'), 0);
});
test('#15 already-aborted signal resolves null without a listener', async () => {
  const s = new Store();
  assert.equal(await s.wait({ to: 'nobody@x' }, 60_000, AbortSignal.abort()), null);
  assert.equal(s.listenerCount('email'), 0);
});
