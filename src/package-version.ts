/**
 * Which release a daemon's install claims to be: the version its
 * `package.json` named at startup, in full, in the install it was invoked
 * from. A claim, not proof of the code it runs: patch-package, a hand edit
 * in `node_modules` or a fork that never bumped its version all leave the
 * number as it was (claude-h1s0tebv:10), and proving it would mean hashing
 * the install against the published tarball.
 *
 * `meta.daemon_version` is deliberately coarse (major.minor, for
 * `warnIfVersionMismatch()`), so it cannot say which release a daemon is.
 * The daemon reads its full version once at startup and records it in its
 * provenance (`meta.daemon_origin.version`), and reports it in
 * `GET /api/status`, because the files on disk move under a running process:
 * after an `npm i -g`, `package.json` names the new version while the daemon
 * still runs what it started with. `brane daemon status` reads the file again and
 * says when the two differ. A checkout between releases reports the version
 * its `package.json` names; no commit is read.
 * docs/daemon-api.md, "Starting and stopping".
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The package root this module was loaded from: `dist/` sits one level
 *  below `package.json` in both a checkout and an npm install. */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** `package.json`'s version at `root`, as it is on disk now, or null when
 *  there is no readable one. Never throws. */
export function readPackageVersion(root: string): string | null {
  try {
    const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown };
    return typeof version === "string" && version ? version : null;
  } catch {
    return null;
  }
}

/** The package root a daemon's script belongs to (`<root>/dist/cli.js`). */
export function rootOfScript(script: string): string {
  return dirname(dirname(resolve(script)));
}

/** The `version:` line of `brane daemon status`: the version the daemon's
 *  `package.json` named at startup, and what it names now when that
 *  differs. Pure. */
export function describeRunningVersion(running: string | undefined, onDisk: string | null): string {
  if (!running) return "unknown (started by an older brane)";
  if (!onDisk || onDisk === running) return running;
  return `${running} — on disk now: ${onDisk}; \`brane daemon restart\` to run it`;
}

/** The `install:` line of `brane daemon status`: the package root of the
 *  script the daemon recorded at startup, which `whoami` calls
 *  `install_dir`. Never this CLI's own install, which may be another. Pure. */
export function describeInstall(script: string | undefined): string {
  return script ? rootOfScript(script) : "unknown (started by an older brane)";
}
