import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';

// Minimal DER encoding: just enough ASN.1 to write one self-signed X.509 v3 certificate with node:crypto alone.
const len = (n: number) => (n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
const tlv = (tag: number, ...body: Buffer[]) => { const b = Buffer.concat(body); return Buffer.concat([Buffer.from([tag]), len(b.length), b]); };
const seq = (...b: Buffer[]) => tlv(0x30, ...b);
const set = (...b: Buffer[]) => tlv(0x31, ...b);
const oid = (dotted: string) => {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [a * 40 + b];
  for (const n of rest) {
    const chunk = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
};
const utcTime = (d: Date) => tlv(0x17, Buffer.from(d.toISOString().replace(/^\d{2}(\d{2})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d+Z$/, '$1$2$3$4$5$6Z'))); // valid until 2049
const pem = (label: string, der: Buffer) => `-----BEGIN ${label}-----\n${der.toString('base64').replace(/.{1,64}/g, '$&\n')}-----END ${label}-----\n`;

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2')); // AlgorithmIdentifier, no parameters
const NAME = seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from('localhost'))))); // CN=localhost (issuer = subject)
const ext = (id: string, value: Buffer, critical = false) =>
  seq(oid(id), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), tlv(0x04, value));

/**
 * Ephemeral self-signed ECDSA P-256 certificate for `--starttls` without --tls-cert/--tls-key. In memory only.
 * CN=localhost with SANs localhost, 127.0.0.1 and ::1; valid from an hour ago for a year; serverAuth, not a CA.
 */
export function selfSignedLocalhost(): { key: string; cert: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01; // positive, no leading zero byte
  const now = Date.now();
  const san = seq(
    tlv(0x82, Buffer.from('localhost')), // dNSName
    tlv(0x87, Buffer.from([127, 0, 0, 1])), // iPAddress 127.0.0.1
    tlv(0x87, Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])), // iPAddress ::1
  );
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), // version: v3
    tlv(0x02, serial),
    ECDSA_SHA256,
    NAME,
    seq(utcTime(new Date(now - 3600_000)), utcTime(new Date(now + 365 * 86400_000))),
    NAME,
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, seq(
      ext('2.5.29.19', seq(), true), // basicConstraints: cA=false
      ext('2.5.29.15', Buffer.from([0x03, 0x02, 0x07, 0x80]), true), // keyUsage: digitalSignature
      ext('2.5.29.37', seq(oid('1.3.6.1.5.5.7.3.1'))), // extKeyUsage: serverAuth
      ext('2.5.29.17', san),
    )),
  );
  const cert = seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.from([0x00]), sign('sha256', tbs, privateKey))); // BIT STRING: 0 unused bits + DER signature
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, cert: pem('CERTIFICATE', cert) };
}
