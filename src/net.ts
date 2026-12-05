/** Where to listen. `optional` binds may fail (e.g. IPv6 disabled) without failing startup. */
export interface Bind { host: string; optional: boolean }

export const isLoopback = (h: string) => h === 'localhost' || h === '::1' || h === '[::1]' || /^127\./.test(h);

/**
 * No --host (or "localhost"): both loopbacks, so SMTP_HOST=localhost works whichever family the OS resolves first.
 * The IPv6 one is optional. An explicit --host binds exactly that address, and it is required.
 */
export function resolveBinds(host?: string): Bind[] {
  const h = host?.trim().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost') return [{ host: '127.0.0.1', optional: false }, { host: '::1', optional: true }];
  return [{ host: h, optional: false }];
}

export const fmtHosts = (hosts: string[], port: number) =>
  hosts.map((h) => (h.includes(':') ? `[${h}]:${port}` : `${h}:${port}`)).join(' and ');

export interface Bound<S> {
  servers: S[];
  /** Hosts that actually bound. */
  hosts: string[];
  /** Optional binds that failed, with the error code, so the caller can say why. */
  skipped: { host: string; code?: string; message: string }[];
  close(cb?: () => void): void;
}

/** Start one server per bind. A required bind failing closes the others and rethrows; an optional one is skipped. */
export async function bindAll<S>(
  binds: Bind[],
  start: (host: string) => Promise<S>,
  stop: (s: S, done: () => void) => void,
): Promise<Bound<S>> {
  const servers: S[] = [];
  const hosts: string[] = [];
  const skipped: Bound<S>['skipped'] = [];
  const close = (cb?: () => void) => {
    let n = servers.length;
    if (!n) return cb?.();
    for (const s of servers) stop(s, () => { if (--n === 0) cb?.(); });
  };
  for (const b of binds) {
    try {
      servers.push(await start(b.host));
      hosts.push(b.host);
    } catch (e) {
      if (!b.optional) { close(); throw e; }
      const err = e as NodeJS.ErrnoException;
      skipped.push({ host: b.host, code: err.code, message: err.message });
    }
  }
  return { servers, hosts, skipped, close };
}
