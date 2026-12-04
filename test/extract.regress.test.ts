import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanText, extractLinks, extractOtp } from '../src/extract.ts';

// #4 table cells must not fuse
test('#4 <td>Code</td><td>482910</td> keeps a boundary and yields the OTP', () => {
  const t = cleanText('', '<table><tr><td>Code</td><td>482910</td></tr></table>');
  assert.equal(t, 'Code 482910');
  assert.equal(extractOtp(t), '482910');
});
test('#4 block tags become newlines', () => {
  assert.equal(cleanText('', '<p>Hello</p><div>Code</div><br>482910'), 'Hello\nCode\n\n482910'); // </div> and <br> each add a newline
});

// #5 false positives
const none: string[] = [
  'To verify your account call us on 555-123-4567.',
  'Verify: (555) 123-4567',
  'Your login code expires soon. Order 99887766 total.',
  'Your verification was requested in 2026 for security.',
  'Please verify your address: 12345 Main Street',
  'Verify your email. Total $12345 charged',
  'Version 3.14159 of the token spec',
];
for (const t of none) test(`#5 no OTP: ${t}`, () => assert.equal(extractOtp(t), null));

const yes: [string, string][] = [
  ['Your code: 2026', '2026'], // strong label beats the year guard
  ['Your verification code is 482910.', '482910'],
  ['Enter code 123 456 to continue', '123456'],
  ['482910 is your verification code', '482910'],
  ['Order 7777 confirmed.\nYour code is 482910', '482910'],
  ['Hi\n\n557799\n\nExpires in 10 minutes', '557799'],
];
for (const [t, want] of yes) test(`#5 OTP kept: ${t.replace(/\n/g, ' ')}`, () => assert.equal(extractOtp(t), want));

// #6 invalid numeric entities
test('#6 bad entity does not throw in cleanText', () => {
  const t = cleanText('', '<p>a &#99999999; b &#0; c &#x110000; d &#65;</p>');
  assert.match(t, /&#99999999;/);
  assert.match(t, /d A$/);
});
test('#6 bad entity does not throw in extractLinks', () => {
  const l = extractLinks('', '<a href="https://x.dev/v?a=&#99999999;&amp;b=2">Verify &#99999999;</a>');
  assert.equal(l.length, 1);
  assert.equal(l[0].type, 'verify');
});

// #21 leading word boundary in link classification
test('#21 preset/footprint are not reset/otp', () => {
  const l = extractLinks('', '<a href="https://x.dev/preset">Preset</a><a href="https://x.dev/footprint">x</a>');
  assert.deepEqual(l.map((x) => x.type), ['other', 'other']);
});
test('#21 reset-password / reset_password / resetPassword still classify', () => {
  const l = extractLinks('', ['reset-password', 'reset_password', 'resetPassword'].map((p) => `<a href="https://x.dev/${p}">go</a>`).join(''));
  assert.deepEqual(l.map((x) => x.type), ['reset_password', 'reset_password', 'reset_password']);
});
