// Tailscale re-probe policy for the daemon's listeners.
//
// `startServer` asks Tailscale for its addresses exactly once, at startup, and
// binds to whatever comes back. That is the right first move and the wrong
// last one: a `tailscale status` that times out — the extension wedged, the
// app still launching after a reboot — leaves the daemon bound to loopback
// only, and it stays that way for as long as it runs. Observed on 2026-08-30:
// three consecutive daemon starts logged "No Tailscale detected" while the
// Tailscale extension was hung, and the phone stayed locked out through the
// recovery until the operator happened to restart the daemon again
// (claude-9ya34xr8:13, :23).
//
// The policy here is window-free and pure so `src/test/tailscale-rebind.test.ts`
// can pin it: how long to wait before asking again, and which of the addresses
// an answer carries still need a listener.

/** First retry after a probe that found nothing. */
export const TAILSCALE_PROBE_INITIAL_MS = 5_000;
/** Ceiling for the not-found backoff. */
export const TAILSCALE_PROBE_MAX_MS = 60_000;
/** Cadence once Tailscale has been seen — catches address changes and a
 *  restart that came back with new IPs. */
export const TAILSCALE_PROBE_STEADY_MS = 60_000;

/**
 * Delay before the next probe.
 *
 * Not found: exponential backoff from `TAILSCALE_PROBE_INITIAL_MS`, doubling
 * up to `TAILSCALE_PROBE_MAX_MS`. A Tailscale that is starting up is usually
 * ready within seconds; one that is wedged is not, and there is no point
 * hammering a hung CLI.
 *
 * Found: `TAILSCALE_PROBE_STEADY_MS`, regardless of what came before.
 */
export function nextProbeDelay(previous: number | null, found: boolean): number {
  if (found) return TAILSCALE_PROBE_STEADY_MS;
  if (previous === null || previous <= 0) return TAILSCALE_PROBE_INITIAL_MS;
  return Math.min(previous * 2, TAILSCALE_PROBE_MAX_MS);
}

/**
 * Addresses a probe returned that the daemon has not bound yet, in the order
 * Tailscale reported them, without duplicates or blanks. An address that is
 * already bound is never returned — rebinding it would throw EADDRINUSE
 * against our own listener.
 */
export function addressesToBind(bound: Iterable<string>, probed: readonly string[]): string[] {
  const have = new Set(bound);
  const out: string[] = [];
  for (const raw of probed) {
    const addr = raw.trim();
    if (!addr || have.has(addr)) continue;
    have.add(addr);
    out.push(addr);
  }
  return out;
}

/**
 * Delay before the first re-probe. Normally `nextProbeDelay(null, seen)`; but
 * when startup saw Tailscale and still left an address unbound, the steady
 * 60 s would be a long wait for an interface that was merely slow to come up
 * at boot, so the first retry comes at the initial delay. From then on the
 * ordinary schedule applies.
 */
export function firstProbeDelay(seen: boolean, unbound: number): number {
  return seen && unbound > 0 ? TAILSCALE_PROBE_INITIAL_MS : nextProbeDelay(null, seen);
}

/**
 * A tailnet address that won't bind must never take the daemon down: loopback
 * is the only bind startup requires (claude-8eup3v59:3, where `tailscale serve`
 * held the daemon's port on the tailnet and the EADDRINUSE killed startup).
 * Returns a function that binds each address in turn, never throws, warns once
 * per address and reason (not once a minute from every probe), names
 * `public_url` when something else holds the address, and resolves to the
 * addresses that did not bind. `bind` and `warn` are injected so
 * `src/test/tailscale-rebind.test.ts` can pin this without sockets.
 */
export function tailnetBinder(opts: {
  bind: (addr: string) => Promise<void>;
  warn: (message: string) => void;
  port: () => number;
}): (addrs: readonly string[]) => Promise<string[]> {
  const warned = new Map<string, string>();
  return async (addrs) => {
    const failed: string[] = [];
    for (const addr of addrs) {
      try {
        await opts.bind(addr);
        warned.delete(addr);
      } catch (err) {
        failed.push(addr);
        const why = String(err);
        if (warned.get(addr) === why) continue;
        warned.set(addr, why);
        const held = (err as NodeJS.ErrnoException | null)?.code === "EADDRINUSE";
        opts.warn(
          `[tailscale] could not bind ${addr} (port ${opts.port()}): ${why}` +
            (held
              ? " — something else holds it; if that is `tailscale serve` in front of this daemon, " +
                'set public_url to the URL it serves (docs/tailscale.md, "Behind a proxy") and restart'
              : "") +
            "; will retry on later probes",
        );
      }
    }
    return failed;
  };
}
