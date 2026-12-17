import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EXPORT_SANDBOX, exportViewerHtml, readExport, withSaveButton } from "../shared/export-page.js";
import { isPageScheme } from "../shared/link-scheme.js";

const CLEAN = "<!DOCTYPE html><html><body><header>膜 $& $1</header><p>\"hi\" &amp; bye</p></body></html>";
const b64 = (s: string) => Buffer.from(s, "utf-8").toString("base64");
const unesc = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const srcdoc = (page: string) => unesc(/ srcdoc="([^"]*)"/.exec(page)![1]);

describe("reading an export back out of the daemon's page", () => {
  it("recovers the clean document and the name it saves under", () => {
    const name = "claude-4c7289d1.3-of-47.9f2c1a.html";
    const page = withSaveButton(CLEAN, b64(CLEAN), name);
    assert.ok(page.includes("<script>"));
    assert.deepEqual(readExport(page, "fallback.html"), { html: CLEAN, fileName: name });
  });

  it("takes any other document whole, under the fallback name", () => {
    for (const page of [CLEAN, "", "<script>alert(1)</script>", '<button id="save-btn">atob("!")']) {
      assert.deepEqual(readExport(page, "n.html"), { html: page, fileName: "n.html" });
    }
  });

  it("does not let the daemon choose a file name that isn't one", () => {
    for (const name of ["../../x.html", "x.command", ".html", "a b.html", "x.html.app"]) {
      assert.equal(readExport(withSaveButton(CLEAN, b64(CLEAN), name), "n.html").fileName, "n.html", name);
    }
  });
});

describe("the page an export is shown in", () => {
  const hostile = '<script>alert(1)</script>"></iframe><img src=x onerror=alert(1)>';

  it("frames the document with no script and no origin", () => {
    assert.ok(!/allow-(scripts|same-origin|top-navigation|modals|downloads|forms)/.test(EXPORT_SANDBOX));
    const page = exportViewerHtml({ html: hostile, fileName: "n.html" }, "blob:https://app/1");
    assert.ok(page.includes(`<iframe sandbox="${EXPORT_SANDBOX}"`));
    assert.match(page, /script-src 'none'/);
    assert.ok(page.indexOf("Content-Security-Policy") < page.indexOf("<iframe"));
    assert.equal(srcdoc(page), hostile);
  });

  it("holds nothing of the document outside the frame's attribute", () => {
    const page = exportViewerHtml({ html: hostile, fileName: 'a"><script>x</script>.html' }, 'blob:"><script>');
    const outside = page.replace(/ srcdoc="[^"]*"/, "");
    assert.ok(!/<script|<img|onerror/i.test(outside), outside);
  });

  it("opens links to other sites in a tab, and leaves links within the document", () => {
    const html = '<a href="https://x.test/">x</a><a href="#seq-3">3</a>';
    const doc = srcdoc(exportViewerHtml({ html, fileName: "n.html" }, "blob:1"));
    assert.equal(doc, '<a target="_blank" rel="noopener noreferrer" href="https://x.test/">x</a><a href="#seq-3">3</a>');
  });
});

describe("isPageScheme", () => {
  it("catches the schemes that would run as the page, however they are spelled", () => {
    for (const url of [
      "javascript:alert(1)", "JavaScript:alert(1)", "java\nscript:alert(1)", "\u0001 javascript:x",
      "data:text/html,x", "vbscript:x", "blob:https://app/1",
    ]) assert.ok(isPageScheme(url), url);
  });
  it("leaves every other link alone", () => {
    for (const url of ["https://x/javascript:1", "mailto:a@b", "vscode://file/x", "tel:1", "database:x", "docs/a.md"]) {
      assert.ok(!isPageScheme(url), url);
    }
  });
});
