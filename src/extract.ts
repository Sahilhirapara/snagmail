export type LinkType = 'verify' | 'reset_password' | 'magic_link' | 'unsubscribe' | 'other';
export interface ActionLink { type: LinkType; label: string; url: string }

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      // out-of-range code points (e.g. &#99999999;) stay as raw text instead of throwing
      return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });

/** Token-efficient text: prefer text/plain, else strip HTML. */
export function cleanText(text: string, html: string): string {
  let t = text.trim();
  if (!t && html) {
    t = decode(
      html
        .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<\/(td|th)\s*>/gi, ' ') // cell boundary: <td>Code</td><td>482910</td> must not fuse
        .replace(/<(br|\/p|\/div|\/tr|\/h\d|\/li|\/table)\b[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ''),
    );
  }
  return t.replace(/[ \t ]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const KW = '(?:code|otp|pin|passcode|passkey|verification|verify|token)';
const STRONG = '(?:code|otp|pin|passcode|passkey)';
// 6-digit "123 456"/"123-456", or a 4-8 digit run. Lookarounds keep it out of phone numbers (555-123-4567),
// prices, decimals and longer digit runs.
const NUM = String.raw`(?<![\d$€£.,+-])(\d{3}[ -]\d{3}(?![ -]?\d)|\d{4,8}(?!\d|-\d|[.,]\d))`;
const YEAR = /^(19|20)\d\d$/;
const STREET = /^\s+[A-Za-z]+\s+(?:st|street|ave|avenue|rd|road|blvd|ln|lane|dr|drive|way|ct)\b/i;

/** First candidate that is not a bare year or a street number (those need a strong label, see pass 1). */
function pick(re: RegExp, t: string): string | null {
  for (const m of t.matchAll(re)) {
    const n = m[1].replace(/[ -]/g, '');
    const end = t.indexOf(m[1], m.index) + m[1].length;
    if (YEAR.test(n) || STREET.test(t.slice(end))) continue;
    return n;
  }
  return null;
}

/** Deterministic OTP finder. Returns null rather than guess wildly. */
export function extractOtp(text: string): string | null {
  const t = text.replace(/https?:\/\/\S+/g, ' '); // URLs hold digits that are not codes
  // 1. strong label directly before the value: "code: 2026" is a code even though it looks like a year
  const strong = new RegExp(`\\b${STRONG}\\b\\s*(?:is|:|-)?\\s*:?\\s*${NUM}`, 'i').exec(t);
  if (strong) return strong[1].replace(/[ -]/g, '');
  return (
    // 2. keyword ... value, never crossing a sentence boundary
    pick(new RegExp(`\\b${KW}\\b[^\\d\\n.!?]{0,40}?${NUM}`, 'gi'), t) ||
    // 3. alphanumeric only right after "code is"/"code:" and must contain a digit
    new RegExp(`\\b(?:code|otp|pin|passcode|token)\\s*(?:is|:)\\s*:?\\s*((?=[A-Z0-9]*\\d)[A-Z0-9]{4,8})\\b`, 'i').exec(t)?.[1] ||
    // 4. value ... keyword: "482910 is your verification code"
    pick(new RegExp(`${NUM}[^\\n.!?]{0,30}\\b${KW}\\b`, 'gi'), t) ||
    // 5. value alone on a line
    pick(/^\s*(\d{4,8})\s*$/gm, t)
  );
}

// Leading boundary only: "preset"/"footprint" don't match, "reset-password", "reset_password", "resetpassword" do.
const B = '(?<![a-z])';
function classify(url: string, label: string): LinkType {
  const s = `${url} ${label}`.toLowerCase();
  if (new RegExp(`${B}(?:unsubscribe|opt-?out)`).test(s)) return 'unsubscribe';
  if (new RegExp(`${B}(?:reset|forgot|recover)`).test(s)) return 'reset_password';
  if (new RegExp(`${B}(?:verif|confirm|activat)`).test(s)) return 'verify';
  if (new RegExp(`${B}(?:magic|log-?in|sign-?in|token|otp|passwordless)`).test(s)) return 'magic_link';
  return 'other';
}

export function extractLinks(text: string, html: string): ActionLink[] {
  const out = new Map<string, ActionLink>();
  const add = (raw: string, label: string) => {
    const url = decode(raw).replace(/[.,;:!?)\]]+$/, '');
    if (!/^https?:\/\//i.test(url) || out.has(url)) return;
    label = label.replace(/\s+/g, ' ').trim();
    out.set(url, { type: classify(url, label), label, url });
  };
  for (const m of html.matchAll(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    add(m[1], decode(m[2].replace(/<[^>]+>/g, '')));
  }
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'\]]+/g)) add(m[0], '');
  return [...out.values()];
}
