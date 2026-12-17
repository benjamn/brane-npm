import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// Script that runs in the app can read every melded daemon's token, and a
// daemon can be a modified one. So each place the app turns a string into
// markup, code or a document, or goes to an address, is listed here with the reason it is safe, and a
// new one fails until it is (SECURITY.md, "What a daemon sends is never run").
//
// Reads *source*, which the npm tarball does not carry, so it skips without it.

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCAN = ["expo/app", "expo/components", "expo/lib"];
const SINK = /dangerouslySetInnerHTML=|\.(?:inner|outer)HTML\s*=(?!=)|insertAdjacentHTML|document\.write|createContextualFragment|\bsrcDoc=|\bnew Function\(|createObjectURL\(|window\.open\(|location\.(?:assign|replace)\(|location(?:\.href)?\s*=(?!=)|Linking\.openURL\(|createElement\("(?:script|iframe|object|embed)"\)/g;

const KNOWN: Record<string, [count: number, why: string]> = {
  "expo/app/[nid].tsx": [1, "buildIsolateUrl, always http(s)"],
  "expo/app/index.tsx": [2, "buildIsolateUrl, always http(s)"],
  "expo/app/+html.tsx": [1, "a constant stylesheet"],
  "expo/components/CredentialsSection.tsx": [2, "ceremonyPageUrl, in beginCeremony"],
  "expo/components/DiagramView.tsx": [1, "safeDiagramSvg"],
  "expo/components/Markdown.tsx": [3, "KaTeX run in the app, with trust: false; openURL is native only, past isPageScheme"],
  "expo/components/NarrativeMenu.tsx": [3, "opens only exportViewerHtml, whose frame is sandboxed; the other URL is a save-only octet-stream"],
  "expo/components/PdfView.web.tsx": [2, "a script tag for our own pdf.js, and clearing the stage"],
  "expo/components/TerminalPane.tsx": [1, "ansi_up, which escapes HTML"],
  "expo/lib/verification.ts": [2, "ceremonyPageUrl, in beginCeremony"],
  "expo/lib/download.ts": [1, "saved through a download link, never opened"],
};

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.tsx?$/.test(name)) yield p;
  }
}

describe("the app's raw HTML sinks", () => {
  it("are the ones listed here, each with a reason", (t) => {
    if (!SCAN.every((d) => existsSync(join(root, d)))) return t.skip("source is not present (an installed package)");
    const found: Record<string, number> = {};
    for (const dir of SCAN) {
      for (const file of files(join(root, dir))) {
        // Whole-line comments talk about sinks without being one.
        const code = readFileSync(file, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join("\n");
        const n = [...code.matchAll(SINK)].length;
        if (n) found[relative(root, file)] = n;
      }
    }
    assert.deepEqual(found, Object.fromEntries(Object.entries(KNOWN).map(([f, [n]]) => [f, n])));
  });
});
