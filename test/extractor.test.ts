import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractOtp, extractLinks, cleanText } from '../src/extract.ts';

const otp: [string, string | null][] = [
  ['Your verification code is 482910.', '482910'],
  ['Use code: 1234 to sign in', '1234'],
  ['Your OTP is 98765432', '98765432'],
  ['Enter this code 123-456 to continue', '123456'],
  ['Code is AB12CD', 'AB12CD'],
  ['482910 is your GitHub verification code', '482910'],
  ['Hi\n\n557799\n\nExpires in 10 minutes', '557799'],
  ['Verify at http://localhost:3000/verify?id=123456789 now', null],
  ['Your code is below, thanks', null],
  ['Order #2026 shipped', null],
];
for (const [t, want] of otp) test(`otp: ${t.slice(0, 40)}`, () => assert.equal(extractOtp(t), want));

test('links classified + deduped', () => {
  const html = `<a href="https://x.dev/verify?t=1&amp;u=2">Verify Email</a>
    <a href="https://x.dev/reset">Reset your password</a>
    <a href="https://x.dev/unsub">Unsubscribe</a><a href="mailto:a@b.c">m</a>`;
  const l = extractLinks('also https://x.dev/verify?t=1&u=2 again', html);
  assert.deepEqual(l.map((x) => x.type), ['verify', 'reset_password', 'unsubscribe']);
  assert.equal(l[0].url, 'https://x.dev/verify?t=1&u=2');
});

test('cleanText strips html/css', () => {
  assert.equal(cleanText('', '<style>p{}</style><p>Hi&nbsp;there</p><p>Code 1</p>'), 'Hi there\nCode 1');
});

test('bracketed bare URL (nodemailer text part) does not duplicate link', () => {
  const l = extractLinks('Verify Email [http://localhost:3000/verify?token=abc123]', '<a href="http://localhost:3000/verify?token=abc123">Verify Email</a>');
  assert.equal(l.length, 1);
});
