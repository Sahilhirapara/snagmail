import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { FilterError, Store, type Email } from '../src/store.ts';
import { startHttp } from '../src/http.ts';

const base = { from: 'a@b.c', to: 'x@y.z', envelope_to: ['x@y.z'], header_to: '', cc: '', subject: 's', extracted_otp: null, action_links: [], clean_text: '', html: '', raw: '', attachments: [] };
const mk = (over: Partial<Omit<Email, 'id' | 'received_at' | 'consumed'>> = {}) => ({ ...base, ...over });

// ---- store level
test('defaults unchanged: new mail is unconsumed, wait does not consume', async () => {
  const s = new Store();
  const e = s.add(mk({ extracted_otp: '111111' }));
  assert.equal(e.consumed, false);
  assert.equal((await s.wait({}, 50))!.id, e.id);
  assert.equal((await s.wait({}, 50))!.id, e.id, 'still there: nothing consumed it');
  assert.equal(s.get(e.id)!.consumed, false);
});

test('consume=true marks the match consumed; a second default wait skips it', async () => {
  const s = new Store();
  const e = s.add(mk());
  assert.equal((await s.wait({}, 50, undefined, { consume: true }))!.id, e.id);
  assert.equal(s.get(e.id)!.consumed, true);
  assert.equal(await s.wait({}, 30), null, 'consumed mail is skipped by default');
});

test('include_consumed=true matches already-consumed mail again', async () => {
  const s = new Store();
  const e = s.add(mk());
  await s.wait({}, 50, undefined, { consume: true });
  assert.equal((await s.wait({}, 50, undefined, { include_consumed: true }))!.id, e.id);
});

test('consume applies to mail that arrives while waiting', async () => {
  const s = new Store();
  const p = s.wait({ to: 'late@x' }, 2000, undefined, { consume: true });
  const e = s.add(mk({ to: 'late@x', envelope_to: ['late@x'] }));
  assert.equal((await p)!.id, e.id);
  assert.equal(s.get(e.id)!.consumed, true);
});

test('two concurrent consuming waiters, one email: exactly one gets it', async () => {
  const s = new Store();
  const a = s.wait({ to: 'race@x' }, 300, undefined, { consume: true });
  const b = s.wait({ to: 'race@x' }, 300, undefined, { consume: true });
  s.add(mk({ to: 'race@x', envelope_to: ['race@x'] }));
  const got = (await Promise.all([a, b])).filter(Boolean);
  assert.equal(got.length, 1);
});

test('after_id: only strictly newer mail matches; the referenced email itself does not', async () => {
  const s = new Store();
  const a = s.add(mk({ extracted_otp: '111111' }));
  assert.equal(await s.wait({ after_id: a.id }, 30), null, 'nothing newer than the newest');
  const b = s.add(mk({ extracted_otp: '222222' }));
  assert.equal((await s.wait({ after_id: a.id }, 50))!.id, b.id);
  assert.deepEqual(s.list({ after_id: a.id }).map((e) => e.id), [b.id]);
  assert.equal(s.list({ after_id: b.id }).length, 0);
});

test('after_id: a wait that is already blocked still gets later mail', async () => {
  const s = new Store();
  const a = s.add(mk());
  const p = s.wait({ after_id: a.id }, 2000);
  const b = s.add(mk());
  assert.equal((await p)!.id, b.id);
});

test('after_id: unknown or evicted id is a clear FilterError', () => {
  const s = new Store(1);
  const a = s.add(mk());
  s.add(mk()); // evicts a
  for (const call of [() => s.wait({ after_id: a.id }, 10), () => s.list({ after_id: 'msg_nope' })]) {
    assert.throws(call, (e: unknown) => e instanceof FilterError && /unknown after_id/.test((e as Error).message)
      && /list_emails/.test((e as Error).message) && /omit after_id/.test((e as Error).message), 'message tells the caller what to do');
  }
});

test('list exposes consumed and unconsumed_only filters', async () => {
  const s = new Store();
  const a = s.add(mk({ to: 'one@x', envelope_to: ['one@x'] }));
  const b = s.add(mk({ to: 'two@x', envelope_to: ['two@x'] }));
  await s.wait({ to: 'one@x' }, 50, undefined, { consume: true });
  const all = s.list({}, 10);
  assert.deepEqual(all.map((e) => [e.id, e.consumed]), [[b.id, false], [a.id, true]]);
  assert.deepEqual(s.list({ unconsumed_only: true }, 10).map((e) => e.id), [b.id]);
});

// ---- over HTTP: REST + MCP
const store = new Store(50);
const http = await startHttp(store, 0);
after(() => { http.closeAllConnections(); http.close(); });
const B = `http://127.0.0.1:${http.port}`;
const mcp = async (name: string, args: object) => {
  const r = await fetch(B + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const t = await r.text();
  const data = t.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? t;
  const res = JSON.parse(data).result;
  return { isError: !!res.isError, text: res.content[0].text as string };
};

test('REST wait: consume + include_consumed + after_id, unknown after_id -> 400', async () => {
  const a = store.add(mk({ to: 'rest@x', envelope_to: ['rest@x'], extracted_otp: '123456' }));
  const q = (extra: string) => fetch(`${B}/api/v1/emails/wait?to=rest@x&timeout_ms=100${extra}`);
  const got = await q('&consume=true');
  assert.equal(got.status, 200);
  const body = await got.json() as { id: string; consumed: boolean };
  assert.equal(body.id, a.id);
  assert.equal(body.consumed, true, 'the returned summary shows it is consumed');
  assert.equal((await q('')).status, 408, 'consumed mail skipped by default');
  assert.equal((await q('&include_consumed=true')).status, 200);
  assert.equal((await q('&include_consumed=1')).status, 200, '1 is accepted as true');
  assert.equal((await q(`&include_consumed=true&after_id=${a.id}`)).status, 408, 'nothing after it');
  const bad = await q('&after_id=msg_nope');
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /unknown after_id/);
});

test('REST list: consumed field + unconsumed_only', async () => {
  const x = store.add(mk({ to: 'lst@x', envelope_to: ['lst@x'] }));
  store.add(mk({ to: 'lst@x', envelope_to: ['lst@x'] }));
  await store.wait({ to: 'lst@x' }, 50, undefined, { consume: true }); // consumes the newest
  const all = await (await fetch(`${B}/api/v1/emails?to=lst@x`)).json() as { id: string; consumed: boolean }[];
  assert.equal(all.length, 2);
  assert.ok(all.every((e) => typeof e.consumed === 'boolean'));
  const open = await (await fetch(`${B}/api/v1/emails?to=lst@x&unconsumed_only=true`)).json() as { id: string }[];
  assert.deepEqual(open.map((e) => e.id), [x.id]);
});

test('MCP wait_for_email: after_id / consume / include_consumed; list_emails: consumed + unconsumed_only', async () => {
  const a = store.add(mk({ to: 'mcp@x', envelope_to: ['mcp@x'], extracted_otp: '654321' }));
  const first = await mcp('wait_for_email', { to: 'mcp@x', timeout_ms: 100, consume: true });
  assert.equal(JSON.parse(first.text).id, a.id);
  assert.equal(JSON.parse((await mcp('wait_for_email', { to: 'mcp@x', timeout_ms: 50 })).text).timed_out, true);
  assert.equal(JSON.parse((await mcp('wait_for_email', { to: 'mcp@x', timeout_ms: 50, include_consumed: true })).text).id, a.id);
  const listed = JSON.parse((await mcp('list_emails', { to: 'mcp@x' })).text) as { id: string; consumed: boolean }[];
  assert.deepEqual(listed.map((e) => [e.id, e.consumed]), [[a.id, true]]);
  assert.deepEqual(JSON.parse((await mcp('list_emails', { to: 'mcp@x', unconsumed_only: true })).text), []);
  const bad = await mcp('wait_for_email', { to: 'mcp@x', timeout_ms: 50, after_id: 'msg_nope' });
  assert.match(bad.text, /unknown after_id/);
});
