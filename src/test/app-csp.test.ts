import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The app page's Content-Security-Policy names its one inline script by hash.
// A stale hash fails silently: the script just doesn't run, and what it does
// (undoing iOS's stuck scroll) is missed only on a phone.
//
// Reads *source*, and the built page when there is one: the npm tarball
// carries only the latter.

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The policy, what precedes it, and each inline script's hash. */
function read(html: string) {
  // The comments quote markup; a browser skips them, and so does this.
  const live = html.replace(/<!--[\s\S]*?-->/g, "");
  const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/i.exec(live);
  assert.ok(meta, "no Content-Security-Policy");
  const inline = [...live.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => `'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`);
  const policy = new Map(meta[1].split(";").map((d) => {
    const [name, ...values] = d.trim().split(/\s+/);
    return [name, values] as const;
  }));
  return { policy, inline, before: live.slice(0, meta.index) };
}

describe("the app page's Content-Security-Policy", () => {
  for (const file of ["expo/public/index.html", "expo/dist/index.html"]) {
    it(`runs this origin's scripts and the inline ones it names: ${file}`, (t) => {
      const path = join(root, file);
      if (!existsSync(path)) return t.skip(`${file} is not present`);
      const { policy, inline, before } = read(readFileSync(path, "utf8"));
      assert.deepEqual(policy.get("script-src"), ["'self'", ...inline]);
      assert.deepEqual(policy.get("object-src"), ["'none'"]);
      assert.deepEqual(policy.get("base-uri"), ["'none'"]);
      assert.ok(!/<(script|link|style)\b/i.test(before), "the policy must come first: it covers only what follows");
    });
  }
});
