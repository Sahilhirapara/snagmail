export type LinkType = 'verify' | 'reset_password' | 'magic_link' | 'unsubscribe' | 'other';
export interface ActionLink { type: LinkType; label: string; url: string }

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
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
        .replace(/<(br|\/p|\/div|\/tr|\/h\d|\/li)\b[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ''),
    );
  }
  return t.replace(/[ \t ]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const KW = '(?:code|otp|pin|passcode|passkey|verification|verify|token)';
const DIGITS = '(\\d{3}[ -]?\\d{3}|\\d{4,8})';

/** Deterministic OTP finder. Returns null rather than guess wildly. */
export function extractOtp(text: string): string | null {
  const t = text.replace(/https?:\/\/\S+/g, ' '); // URLs hold digits that are not codes
  const m =
    new RegExp(`\\b${KW}\\b[^\\d\\n]{0,40}?\\b${DIGITS}\\b`, 'i').exec(t) ||
    // alphanumeric only right after "code is"/"code:" and must contain a digit
    new RegExp(`\\b(?:code|otp|pin|passcode|token)\\s*(?:is|:)\\s*:?\\s*((?=[A-Z0-9]*\\d)[A-Z0-9]{4,8})\\b`, 'i').exec(t) ||
    new RegExp(`\\b${DIGITS}\\b[^\\n]{0,30}\\b${KW}\\b`, 'i').exec(t) ||
    /^\s*(\d{4,8})\s*$/m.exec(t);
  return m ? m[1].replace(/[ -]/g, '') : null;
}

function classify(url: string, label: string): LinkType {
  const s = `${url} ${label}`.toLowerCase();
  if (/unsubscribe|opt-?out/.test(s)) return 'unsubscribe';
  if (/reset|forgot|recover/.test(s)) return 'reset_password';
  if (/verif|confirm|activat/.test(s)) return 'verify';
  if (/magic|log-?in|sign-?in|token|otp|passwordless/.test(s)) return 'magic_link';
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
