import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderDiagram } from "../diagram/index.js";
import { safeDiagramSvg } from "../shared/diagram-svg.js";

// The app puts the daemon's SVG in its own page as markup. `safeDiagramSvg`
// is what stands between a modified daemon and script running as the app.

const DRAWN: Record<string, string> = {
  plain: "flowchart TD\n A --> B",
  shapes: [
    "flowchart LR", " A[rect] --> B(round) --> C([stadium]) --> D[[subroutine]]",
    " D --> E[(cylinder)] --> F((circle)) --> G{diamond} --> H{{hexagon}} --> I>asymmetric]",
  ].join("\n"),
  edges: "flowchart TD\n A -->|yes & no| B\n B -.-> C\n C ==> D\n D <--> A\n A --- D\n A --> A",
  styled: [
    "flowchart TD", " A[one] --> B[two]", " style A fill:#f9f,stroke:#333,stroke-width:4px,color:#000",
    " classDef hot fill:rgb(200,30,30),stroke-dasharray:5 5,font-weight:bold", " class B hot",
  ].join("\n"),
  subgraph: "flowchart TD\n subgraph one [First<br/>group]\n A --> B\n end\n B --> C",
  markup: "flowchart TD\n A[\"<b>b</b> <i>i</i> <code>c</code> <u>u</u> <s>s</s><br/>two\"] --> B[\"`**bold** and *it*`\"]",
  table: "flowchart TD\n A[\"`| a | b |\n| :-: | --: |\n| 1 | 2 |`\"] --> B",
  escapes: "flowchart TD\n A[\"</text><script>alert(1)</script> & ' url(x) \\\\ π\"] -->|\"a 'quoted' <b>label</b>\"| B",
  linked: "flowchart TD\n A[claude-4c7289d1] --> B[claude-4c7289d1:42]",
};
const hrefFor = (label: string) => {
  const m = /^([a-z]+-[0-9a-z]+)(?::(\d+))?$/.exec(label.trim());
  return m ? `brane://nid/${m[1]}${m[2] ? `/${m[2]}` : ""}` : null;
};

const svgWith = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;

describe("safeDiagramSvg", () => {
  for (const [name, source] of Object.entries(DRAWN)) {
    it(`passes brane's own drawing through unchanged: ${name}`, () => {
      for (const edgeHighlight of [true, false]) {
        const drawn = renderDiagram(source, { hrefFor, edgeHighlight });
        assert.ok(drawn, "expected the diagram to draw");
        if (name === "linked") assert.match(drawn.svg, /<a href="brane:\/\/nid\/claude-4c7289d1\/42">/);
        assert.equal(safeDiagramSvg(drawn.svg), drawn.svg);
      }
    });
  }

  it("refuses a drawing that holds any element svg.ts does not emit", () => {
    for (const inner of [
      "<script>alert(1)</script>",
      "<foreignObject><img src=x onerror=alert(1)></foreignObject>",
      '<image href="x:" onerror="alert(1)"/>',
      "<style>*{display:none}</style>",
      "<title><img src=x onerror=alert(1)></title>",
      "<desc></desc>",
      '<use href="data:image/svg+xml,x"/>',
      '<a><animate attributeName="href" values="javascript:alert(1)"/></a>',
      '<set attributeName="onmouseover" to="alert(1)"/>',
      "<SCRIPT>alert(1)</SCRIPT>",
      "<svg></svg>",
      "<!-- --><g></g>",
      "<![CDATA[<img src=x onerror=alert(1)>]]>",
      "<?xml version='1.0'?>",
      "<iframe srcdoc='x'></iframe>",
    ]) {
      assert.equal(safeDiagramSvg(svgWith(inner)), null, inner);
    }
  });

  it("refuses markup that is not in the exact form svg.ts writes", () => {
    for (const svg of [
      "", "text", "<g></g>", '<img src=x onerror="alert(1)">',
      svgWith("") + "<img src=x onerror=alert(1)>",
      svgWith("") + svgWith(""),
      svgWith("</svg><img src=x onerror=alert(1)><svg>"),
      svgWith("<g>"), svgWith("</g>"), svgWith("<g></a>"), svgWith("<text>a < b</text>"),
      svgWith("<rect fill=red/>"), svgWith("<rect fill='red'/>"), svgWith("<rect/onload=alert(1)>"),
      svgWith('<rect fill="red"onload="alert(1)"/>'), svgWith("<rect"), "<svg",
    ]) {
      assert.equal(safeDiagramSvg(svg), null, svg);
    }
    for (const v of [null, undefined, 7, {}, ["<svg></svg>"]]) assert.equal(safeDiagramSvg(v), null);
  });

  it("drops an attribute it does not know, and keeps the drawing", () => {
    const strip = (attr: string) => safeDiagramSvg(svgWith(`<rect x="1" ${attr}/>`));
    for (const attr of [
      'onload="alert(1)"', 'onclick="alert(1)"', 'ONCLICK="alert(1)"', 'style="background:url(//x)"',
      'href="brane:x"', 'fill="url(https://x/y)"', 'fill="URL (x)"', 'fill="u&#114;l(x)"', 'fill="u\\72l(x)"',
      'id="root"', 'class="other"', 'marker-end="url(https://x/#a)"', 'constructor="x"', 'future-thing="1"',
    ]) {
      assert.equal(strip(attr), svgWith('<rect x="1"/>'), attr);
    }
  });

  it("keeps a link only when it is brane's own scheme", () => {
    const link = (href: string) => safeDiagramSvg(svgWith(`<a href="${href}"><text>t</text></a>`));
    const bare = svgWith("<a><text>t</text></a>");
    for (const href of [
      "javascript:alert(1)", "JaVaScRiPt:alert(1)", "java&#115;cript:alert(1)", "data:text/html,x",
      "https://example.com", "//example.com", "brane://protocol/x", "brane://nid/a/1/../x", "", " brane://nid/a-1",
    ]) {
      assert.equal(link(href), bare, href);
    }
    assert.equal(link("brane://nid/claude-1/2"), svgWith('<a href="brane://nid/claude-1/2"><text>t</text></a>'));
  });

  it("is linear in what it is sent", () => {
    const start = performance.now();
    for (const s of [" ".repeat(400_000), "<".repeat(400_000), 'x="'.repeat(130_000), ' a="b"'.repeat(60_000)]) {
      safeDiagramSvg(`<svg${s}`);
      safeDiagramSvg(svgWith(s));
    }
    assert.ok(performance.now() - start < 2_000, `took ${performance.now() - start} ms`);
  });
});
