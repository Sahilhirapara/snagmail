import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FilterError, Store, matches, type Email } from '../src/store.ts';

const base = { from: 'a@b.c', to: 'x@y.z', envelope_to: ['x@y.z'], header_to: '', cc: '', subject: 's', extracted_otp: null, action_links: [], clean_text: '', html: '', raw: '', attachments: [] };
const mk = (): Omit<Email, 'id' | 'received_at' | 'consumed'> => ({ ...base });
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

// #13 server side: eviction is announced so the UI can drop the row
test('#13 ring-buffer eviction emits "evict" with the dropped id and counts it', () => {
  const s = new Store(2);
  const evicted: string[] = [];
  s.on('evict', (id: string) => evicted.push(id));
  const a = s.add(mk()), b = s.add(mk());
  assert.deepEqual(evicted, []);
  const c = s.add(mk());
  assert.deepEqual(evicted, [a.id]);
  assert.equal(s.evictedCount, 1);
  assert.equal(s.get(a.id), undefined);
  assert.ok(s.get(b.id) && s.get(c.id));
  assert.equal(s.maxEmails, 2);
});
test('#13 clear() is not an eviction', () => {
  const s = new Store(5);
  let n = 0;
  s.on('evict', () => n++);
  s.add(mk()); s.add(mk());
  s.clear();
  assert.equal(n, 0);
  assert.equal(s.evictedCount, 0);
});

// #16 memory is bounded by bytes, not only by count
test('#16 byte budget evicts the oldest emails; the newest is always kept', () => {
  const big = (n: number) => ({ ...mk(), raw: 'x'.repeat(n) });
  const s = new Store(1000, 1000); // 1000-char budget
  const first = s.add(big(400)), second = s.add(big(400));
  assert.equal(s.evictedCount, 0);
  const third = s.add(big(400)); // 1200 > 1000 -> oldest goes
  assert.equal(s.evictedCount, 1);
  assert.equal(s.get(first.id), undefined);
  assert.ok(s.get(second.id) && s.get(third.id));
  const huge = s.add(big(5000)); // alone exceeds the budget: everything older goes, the newest stays
  assert.equal(s.list({}, 10).length, 1);
  assert.equal(s.list({}, 10)[0].id, huge.id);
  assert.equal(s.evictedCount, 3);
});
test('#16 clear() releases the byte budget', () => {
  const s = new Store(1000, 1000);
  s.add({ ...mk(), raw: 'x'.repeat(900) });
  s.clear();
  s.add({ ...mk(), raw: 'x'.repeat(900) });
  s.add({ ...mk(), raw: 'x'.repeat(50) });
  assert.equal(s.evictedCount, 0, 'cleared bytes must not count against the budget');
});
