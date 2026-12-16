import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PACKAGE_ROOT, describeInstall, describeRunningVersion, readPackageVersion, rootOfScript } from "../package-version.js";
import { readOrigin, recordOrigin } from "../daemon/lifecycle.js";
import { createTestDb } from "./helpers.js";

// `meta.daemon_version` is major.minor on purpose, so `brane daemon status`
// could not say which release a daemon runs. The daemon now records its full
// package.json version at startup, and status compares it with what the
// install holds now: the files move under a running process.

function packageDir(pkg: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "brane-version-"));
  writeFileSync(join(dir, "package.json"), typeof pkg === "string" ? pkg : JSON.stringify(pkg));
  return dir;
}

describe("readPackageVersion", () => {
  it("reads the full version", () => {
    assert.equal(readPackageVersion(packageDir({ name: "brane", version: "0.3.23" })), "0.3.23");
  });

  it("is null without a readable version, and never throws", () => {
    assert.equal(readPackageVersion(mkdtempSync(join(tmpdir(), "brane-version-"))), null);
    assert.equal(readPackageVersion(packageDir("{ not json")), null);
    assert.equal(readPackageVersion(packageDir({ name: "brane" })), null);
    assert.equal(readPackageVersion(packageDir({ version: 3 })), null);
  });

  it("finds the daemon's own package.json", () => {
    assert.match(readPackageVersion(PACKAGE_ROOT) ?? "", /^\d+\.\d+\.\d+/);
  });

  it("finds the package root from the daemon's script", () => {
    assert.equal(rootOfScript("/opt/brane/dist/cli.js"), "/opt/brane");
  });
});

describe("describeRunningVersion", () => {
  it("says so when an older brane started the daemon", () => {
    assert.equal(describeRunningVersion(undefined, "0.3.23"), "unknown (started by an older brane)");
  });

  it("prints only the running version when the install agrees, or cannot be read", () => {
    assert.equal(describeRunningVersion("0.3.23", "0.3.23"), "0.3.23");
    assert.equal(describeRunningVersion("0.3.23", null), "0.3.23");
  });

  it("names what the install holds now when it moved under the daemon", () => {
    assert.equal(
      describeRunningVersion("0.3.23", "0.3.24"),
      "0.3.23 — on disk now: 0.3.24; `brane daemon restart` to run it",
    );
  });
});

describe("describeInstall", () => {
  it("names the package root of the daemon's recorded script, like whoami's install_dir", () => {
    assert.equal(describeInstall("/Users/someone/dev/brane/dist/cli.js"), "/Users/someone/dev/brane");
    assert.equal(
      describeInstall("/opt/homebrew/lib/node_modules/brane/dist/cli.js"),
      "/opt/homebrew/lib/node_modules/brane",
    );
  });

  it("does not guess when no script was recorded", () => {
    assert.equal(describeInstall(undefined), "unknown (started by an older brane)");
  });
});

describe("the recorded origin", () => {
  it("carries the version through recordOrigin and readOrigin", () => {
    const db = createTestDb();
    recordOrigin(db, { pid: 4242, at: "2026-12-01T00:00:00.000Z", script: "/opt/brane/dist/cli.js", version: "0.3.23" });
    assert.equal(readOrigin(db)?.version, "0.3.23");
  });
});
