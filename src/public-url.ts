// The daemon's public URL: the HTTPS origin a proxy in front of it answers
// at, set by the operator with `brane config public_url <url>`.
//
// The case it exists for: since Tailscale 1.106.3 a macOS account outside
// `admin` cannot run `tailscale cert`, so its daemon has no certificate and
// listens on loopback only. An admin can put Tailscale's own TLS in front of
// it, once, with `tailscale serve --bg --https=<port> http://127.0.0.1:<port>`;
// the key then never leaves Tailscale. What the daemon cannot know on its own
// is where it is reached, so the operator says: `brane meld` advertises this
// URL, and passkey ceremonies use its host as the relying party
// (docs/tailscale.md, "Behind a proxy").
//
// It decides where `brane meld` sends a fresh device token, so it is the
// operator's to set, never an agent's (`publicUrlRefusal`).

import { isIP } from "node:net";

export interface PublicUrl {
  /** `https://host` or `https://host:port`, as a browser's origin. */
  origin: string;
  /** The hostname alone: the passkey relying party ID. */
  host: string;
  /** `host` or `host:port`, as meld writes a daemon host. */
  hostPort: string;
}

/** Why `value` is not a usable public URL, or null if it is. */
export function publicUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `public_url must be a URL like https://<host>:<port>, not ${JSON.stringify(value)}`;
  }
  if (url.protocol !== "https:") return "public_url must be https://: it is where devices send their token";
  if (!url.hostname) return "public_url needs a host";
  if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) {
    return "public_url needs a domain name, not an IP address: passkeys cannot be bound to an IP";
  }
  if (url.username || url.password) return "public_url must not carry credentials";
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    return "public_url is an origin only: https://<host>[:<port>], with no path, query or fragment";
  }
  return null;
}

/** The configured public URL, or null when it is unset or unusable. */
export function parsePublicUrl(value: string | null | undefined): PublicUrl | null {
  if (!value || publicUrlProblem(value)) return null;
  const url = new URL(value);
  return { origin: url.origin, host: url.hostname.toLowerCase(), hostPort: url.host.toLowerCase() };
}

/** The port devices reach `public_url` on: its explicit port, else 443. */
export function publicUrlPort(publicUrl: PublicUrl): number {
  const port = new URL(publicUrl.origin).port;
  return port ? Number(port) : 443;
}

/** Whether a proxy holds the daemon's own port on the tailnet, so the daemon
 *  must listen on loopback only.
 *
 *  The recipe for an account Tailscale won't certify is `tailscale serve
 *  --https=P http://127.0.0.1:P` with `public_url` `https://<name>:P`: serve
 *  listens on this machine's tailnet addresses at P, the daemon's own port.
 *  A daemon that also tries to bind them gets EADDRINUSE when serve is
 *  already up (and, when it wins the race at boot, locks serve out). That
 *  stopped being hypothetical with Tailscale 1.106.5, whose read-only
 *  LocalAPI token lets a standard account's `tailscale status` see the
 *  tailnet again. A `public_url` on another port leaves the daemon's port to
 *  the daemon. Not under `--bind`, which is the operator's own choice. */
export function proxyHoldsTailnetPort(publicUrl: PublicUrl | null, daemonPort: number): boolean {
  return publicUrl !== null && daemonPort > 0 && publicUrlPort(publicUrl) === daemonPort;
}

/** The passkey relying party a daemon offers (src/daemon/verification-ceremony.ts),
 *  from its `public_url` and its own certificate's host and port.
 *
 *  `public_url` wins: it is where meld sends devices. When the daemon also
 *  has its own cert for the same host, a device that reaches it directly is
 *  on that origin, so both origins are accepted; a cert for another host
 *  cannot share the relying party ID and is left out. With neither, there
 *  is no relying party and ceremonies are refused. */
export function relyingPartyFor(
  publicUrl: PublicUrl | null,
  cert: { host: string; port: number } | null,
): { rpId: string; origin: string; origins: string[] } | null {
  const certOrigin = cert ? (cert.port === 443 ? `https://${cert.host}` : `https://${cert.host}:${cert.port}`) : null;
  if (publicUrl) {
    const origins = [publicUrl.origin];
    if (cert && certOrigin && cert.host.toLowerCase() === publicUrl.host && certOrigin !== publicUrl.origin) origins.push(certOrigin);
    return { rpId: publicUrl.host, origin: publicUrl.origin, origins };
  }
  if (!cert || !certOrigin) return null;
  return { rpId: cert.host, origin: certOrigin, origins: [certOrigin] };
}

/** What `brane config public_url` warns about a daemon that still has a
 *  certificate of its own, or null. Such a daemon speaks only HTTPS, on
 *  loopback too, so `tailscale serve`'s `http://127.0.0.1:<port>` target
 *  gets nothing it can read and answers every request with 502, which a
 *  browser reports as a CORS failure (claude-h58gbf68:113, :114). A standard
 *  account has one when its cert predates Tailscale 1.106.3, and cannot renew
 *  it. */
export function ownCertWarning(daemonTls: boolean): string | null {
  if (!daemonTls) return null;
  return (
    "This daemon has its own certificate, so it answers only HTTPS and serve's http://127.0.0.1 target gets 502. " +
    "If Tailscale will not renew it for this account, move it aside (mv ~/.brane/certs ~/.brane/certs.old) and restart the daemon."
  );
}

/**
 * Why `brane config public_url <value>` is refused, or null. An agent's
 * session (`BRANE_NARRATIVE_SECRET` set) may not set it, as it may not meld
 * remotely: the value decides where the next meld sends a device token.
 */
export function publicUrlRefusal(value: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.BRANE_NARRATIVE_SECRET) {
    return "public_url decides where brane meld sends a device's token, so it is set from the operator's own shell, not from an agent's session";
  }
  return publicUrlProblem(value);
}
