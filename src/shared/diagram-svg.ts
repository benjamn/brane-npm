/** The check a diagram's SVG passes before the app puts it in the page.
 *
 *  The app inserts the daemon's SVG as markup, and a modified daemon can
 *  answer with anything: `<img onerror>` inside a `<foreignObject>` would run
 *  as the app, which can read every melded daemon's token. `svg.ts` promises
 *  nothing executable, but that is the daemon's promise, so the app checks.
 *
 *  This is not a general SVG sanitizer. It knows the few elements
 *  `src/diagram/svg.ts` emits, in the exact form it emits them, and rebuilds
 *  the string from those tokens. None of them is one where an HTML parser
 *  switches back to HTML (`foreignObject`, `title`, `desc`) or reads raw text
 *  (`style`, `script`), and no `<` survives outside a token, so the string
 *  means to the browser what it meant here.
 *
 *  An unknown *element* refuses the whole drawing, and the app shows the
 *  fence as source. An unknown *attribute* is only dropped, so a newer
 *  daemon's extra presentation attribute does not cost an older app the
 *  picture. `src/test/diagram-svg.test.ts` holds this list to what `svg.ts`
 *  really emits: every drawing must come through unchanged. */

const ELEMENTS = new Set([
  "svg", "defs", "marker", "path", "rect", "ellipse", "polygon", "text", "tspan", "a", "g",
]);

/** Attributes whose value is a number, a keyword, a colour, a font or a path:
 *  anything without a character that could leave the attribute, decode to
 *  something else, or (below) name a resource. */
const PLAIN = new Set([
  "viewBox", "width", "height", "markerUnits", "markerWidth", "markerHeight", "refX", "refY",
  "orient", "d", "points", "x", "y", "dy", "cx", "cy", "rx", "ry", "fill", "stroke",
  "stroke-width", "stroke-dasharray", "stroke-linecap", "opacity", "pointer-events",
  "text-anchor", "text-decoration", "font-family", "font-size", "font-weight", "font-style",
]);
const PLAIN_VALUE = /^[^<>"&\\]*$/;

/** Attributes held to one form each. */
const EXACT: Record<string, RegExp> = {
  xmlns: /^http:\/\/www\.w3\.org\/2000\/svg$/,
  role: /^img$/,
  tabindex: /^0$/,
  class: /^brane-diagram(-edge-hl)?$/,
  id: /^ah-[\w-]+$/,
  "marker-start": /^url\(#ah-[\w-]+\)$/,
  "marker-end": /^url\(#ah-[\w-]+\)$/,
  // Only brane's own scheme, which `DiagramView` handles itself. React's
  // `javascript:` check never sees a link inside inserted markup.
  href: /^brane:\/\/nid\/[A-Za-z0-9-]+(\/\d+)?$/,
  "aria-label": /^[^<>"]*$/,
};

function attributeIsSafe(name: string, value: string): boolean {
  if (Object.hasOwn(EXACT, name)) return EXACT[name].test(value);
  return PLAIN.has(name) && PLAIN_VALUE.test(value) && !/url\s*\(/i.test(value);
}

/** `svg` rebuilt from what brane's renderer emits, or null if it holds
 *  anything else. */
export function safeDiagramSvg(svg: unknown): string | null {
  if (typeof svg !== "string") return null;
  // Sticky, so each match starts where the last ended and nothing is skipped.
  const text = /[^<]+/y;
  const close = /<\/([a-z]+)>/y;
  const open = /<([a-z]+)/y;
  const attr = /\s+([A-Za-z][A-Za-z-]*)="([^"]*)"/y;
  const end = /\s*(\/?)>/y;

  let at = 0;
  const take = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = at;
    const m = re.exec(svg);
    if (m) at = re.lastIndex;
    return m;
  };

  const out: string[] = [];
  const stack: string[] = [];
  let roots = 0;
  while (at < svg.length) {
    let m: RegExpExecArray | null;
    if ((m = take(text))) {
      if (stack.length === 0) return null;
      out.push(m[0]);
    } else if ((m = take(close))) {
      if (stack.pop() !== m[1]) return null;
      out.push(m[0]);
    } else if ((m = take(open))) {
      const name = m[1];
      if (!ELEMENTS.has(name)) return null;
      // One root, an `<svg>`, and no other `<svg>` inside it.
      if ((stack.length === 0) !== (name === "svg")) return null;
      if (stack.length === 0 && ++roots > 1) return null;
      let tag = `<${name}`;
      while ((m = take(attr))) {
        if (attributeIsSafe(m[1], m[2])) tag += ` ${m[1]}="${m[2]}"`;
      }
      if (!(m = take(end))) return null;
      out.push(`${tag}${m[1]}>`);
      if (!m[1]) stack.push(name);
    } else {
      return null;
    }
  }
  return roots === 1 && stack.length === 0 ? out.join("") : null;
}
