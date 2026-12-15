// Brane behind a proxy that terminates TLS — `tailscale serve` for a macOS
// account Tailscale won't certify (docs/tailscale.md, "Behind a proxy"):
// the `public_url` config, meld's use of it, and "forwarded means remote".

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type Database from "better-sqlite3";

import { createTestDb } from "./helpers.js";
import {
  ownCertWarning,
  parsePublicUrl,
  proxyHoldsTailnetPort,
  publicUrlPort,
  publicUrlProblem,
  publicUrlRefusal,
  relyingPartyFor,
} from "../public-url.js";
import { configSetRefusal } from "../commands/config.js";
import { buildMeldUrl } from "../commands/meld.js";
import { isLoopbackRequest } from "../daemon/server.js";
import { markUnixConnection } from "../daemon/local-socket.js";

const SERVED = "https://box.tailnet-1234.ts.net:47913";

describe("public_url", () => {
  it("accepts an https origin, with or without a port", () => {
    assert.equal(publicUrlProblem(SERVED), null);
    assert.deepEqual(parsePublicUrl(SERVED), {
      origin: SERVED,
      host: "box.tailnet-1234.ts.net",
      hostPort: "box.tailnet-1234.ts.net:47913",
    });
    assert.deepEqual(parsePublicUrl("https://Box.Tailnet-1234.ts.net/"), {
      origin: "https://box.tailnet-1234.ts.net",
      host: "box.tailnet-1234.ts.net",
      hostPort: "box.tailnet-1234.ts.net",
    });
  });

  it("refuses anything but an https origin", () => {
    for (const bad of [
      "box.tailnet-1234.ts.net:47913",
      "http://box.tailnet-1234.ts.net:47913",
      "https://user:pw@box.tailnet-1234.ts.net",
      "https://box.tailnet-1234.ts.net/app",
      "https://box.tailnet-1234.ts.net/?x=1",
      "https://box.tailnet-1234.ts.net/#t",
      "https://100.64.1.2:47913",
      "https://[fd7a:115c:a1e0::1]:47913",
      "",
    ]) {
      assert.notEqual(publicUrlProblem(bad), null, bad);
      assert.equal(parsePublicUrl(bad), null, bad);
    }
  });

  it("is the operator's to set, never an agent session's", () => {
    assert.equal(publicUrlRefusal(SERVED, {}), null);
    assert.match(publicUrlRefusal(SERVED, { BRANE_NARRATIVE_SECRET: "s" }) ?? "", /operator's own shell/);
    assert.match(configSetRefusal("public_url", SERVED, undefined, { BRANE_NARRATIVE_SECRET: "s" }) ?? "", /operator's own shell/);
    assert.match(configSetRefusal("public_url", "http://x", undefined, {}) ?? "", /https/);
    assert.equal(configSetRefusal("public_url", SERVED, undefined, {}), null);
  });
});

describe("a daemon with its own certificate behind serve", () => {
  it("is warned about, since it answers serve's plain HTTP with nothing", () => {
    assert.match(ownCertWarning(true) ?? "", /502/);
    assert.equal(ownCertWarning(false), null);
  });
});

describe("a daemon behind serve on its own port", () => {
  it("reads the public URL's port, 443 when it names none", () => {
    assert.equal(publicUrlPort(parsePublicUrl("https://box.tailnet-1234.ts.net:49495")!), 49495);
    assert.equal(publicUrlPort(parsePublicUrl("https://box.tailnet-1234.ts.net")!), 443);
  });

  it("leaves the tailnet to the proxy when public_url is on the daemon's port", () => {
    // serve --https=49495 http://127.0.0.1:49495 listens on the tailnet at
    // 49495: binding it too is EADDRINUSE, or locks serve out at boot.
    assert.equal(proxyHoldsTailnetPort(parsePublicUrl("https://box.tailnet-1234.ts.net:49495"), 49495), true);
  });

  it("keeps the tailnet when public_url is on another port, or unset", () => {
    assert.equal(proxyHoldsTailnetPort(parsePublicUrl("https://box.tailnet-1234.ts.net"), 49495), false);
    assert.equal(proxyHoldsTailnetPort(parsePublicUrl("https://box.tailnet-1234.ts.net:8443"), 49495), false);
    assert.equal(proxyHoldsTailnetPort(null, 49495), false);
    assert.equal(proxyHoldsTailnetPort(parsePublicUrl("https://box.tailnet-1234.ts.net:443"), 0), false);
  });
});

describe("the passkey relying party", () => {
  const served = parsePublicUrl(SERVED);
  const host = "box.tailnet-1234.ts.net";

  it("is the public URL's host and origin behind a proxy, with no cert", () => {
    assert.deepEqual(relyingPartyFor(served, null), { rpId: host, origin: SERVED, origins: [SERVED] });
  });

  it("is the cert's host and the daemon's port with no public URL", () => {
    assert.deepEqual(relyingPartyFor(null, { host, port: 8443 }), {
      rpId: host,
      origin: `https://${host}:8443`,
      origins: [`https://${host}:8443`],
    });
    assert.equal(relyingPartyFor(null, { host, port: 443 })?.origin, `https://${host}`);
  });

  it("does not exist with neither", () => {
    assert.equal(relyingPartyFor(null, null), null);
  });

  it("accepts the daemon's own origin too when its cert is for the same host", () => {
    assert.deepEqual(relyingPartyFor(served, { host, port: 8443 })?.origins, [SERVED, `https://${host}:8443`]);
    // A cert for another host cannot share the RP ID.
    assert.deepEqual(relyingPartyFor(served, { host: "other.tailnet-1234.ts.net", port: 8443 })?.origins, [SERVED]);
  });
});

describe("buildMeldUrl with a public_url", () => {
  let db: Database.Database;
  const daemon = { port: "47913", token: "tok" };
  before(() => {
    db = createTestDb();
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('daemon_tls', 'false')").run();
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('config.public_url', ?)").run(SERVED);
  });
  after(() => db.close());

  it("advertises it over HTTPS, though the daemon has no cert and sees no Tailscale", () => {
    const r = buildMeldUrl({ db, daemon, tailscaleHost: undefined });
    assert.equal(r.scheme, "https");
    assert.equal(r.useLocal, false);
    assert.equal(r.daemonHost, "box.tailnet-1234.ts.net:47913");
    assert.equal(r.isLoopbackFallback, false);
    assert.equal(r.tlsDegraded, false);
    const conn = new URLSearchParams(new URL(r.url).hash.slice(1));
    assert.equal(conn.get("host"), "box.tailnet-1234.ts.net:47913");
    assert.equal(conn.get("token"), "tok");
  });

  it("yields to an explicit --host or --local", () => {
    assert.equal(buildMeldUrl({ db, daemon, tailscaleHost: undefined, host: "10.0.0.2" }).daemonHost, "10.0.0.2:47913");
    assert.equal(buildMeldUrl({ db, daemon, tailscaleHost: undefined, local: true }).useLocal, true);
  });
});

describe("forwarded means remote", () => {
  let port = 0;
  const seen: boolean[] = [];
  const server = createHttpServer((req, res) => {
    seen.push(isLoopbackRequest(req));
    res.end();
  });
  server.on("upgrade", (req: IncomingMessage, socket) => {
    seen.push(isLoopbackRequest(req));
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  before(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  async function ask(headers: Record<string, string>): Promise<boolean> {
    seen.length = 0;
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/", headers }, (res) => {
        res.resume();
        res.on("end", resolve);
      });
      req.on("error", reject);
      req.end();
    });
    return seen[0];
  }

  it("is loopback from 127.0.0.1 with no forwarding header", async () => {
    assert.equal(await ask({}), true);
  });

  it("is remote from 127.0.0.1 when a proxy says it forwarded the request", async () => {
    // What `tailscale serve` sends: it sets the header on every request and
    // overwrites any the client sent (measured, claude-h58gbf68:74).
    assert.equal(await ask({ "X-Forwarded-For": "100.64.167.92" }), false);
    assert.equal(await ask({ Forwarded: "for=100.64.167.92" }), false);
  });

  it("is remote for a forwarded WebSocket upgrade, the path agent tokens take", async () => {
    seen.length = 0;
    await new Promise<void>((resolve) => {
      const req = httpRequest({
        host: "127.0.0.1",
        port,
        path: "/ws/control",
        headers: { Connection: "Upgrade", Upgrade: "websocket", "X-Forwarded-For": "100.64.167.92" },
      });
      req.on("response", (res) => { res.resume(); res.on("end", resolve); });
      req.on("upgrade", () => resolve());
      req.on("error", () => resolve());
      req.end();
    });
    assert.deepEqual(seen, [false]);
  });

  it("outranks the daemon's own socket", () => {
    const socket = { remoteAddress: undefined } as never;
    markUnixConnection(socket);
    assert.equal(isLoopbackRequest({ socket, headers: {} } as unknown as IncomingMessage), true);
    assert.equal(isLoopbackRequest({ socket, headers: { "x-forwarded-for": "100.64.1.2" } } as unknown as IncomingMessage), false);
  });
});
