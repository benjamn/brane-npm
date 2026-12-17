/** The export as a page: how the daemon wraps it, and how the app shows it.
 *
 *  An export is HTML the daemon wrote. Opened as a `blob:` page it would run
 *  as the *app*, since a blob document has the origin of the page that made
 *  it, and that origin's `localStorage` holds every melded daemon's token. So
 *  the app never opens the daemon's document itself. It opens a page of its
 *  own (`exportViewerHtml`) that frames the document with scripts off and an
 *  origin of nobody's, and it draws the 💾 itself as a plain download link. */

/** The document with the 💾 button the daemon adds for a browser that opens
 *  it directly. The clean copy rides inside as base64, with the name to save
 *  it under. `readExport` takes this apart again, in apps that may be newer
 *  or older than the daemon: change the two together, and keep reading the
 *  old form. */
export function withSaveButton(cleanHtml: string, cleanBase64: string, fileName: string): string {
  // A function, not a string: the replacement must not read `$&` and kin.
  return cleanHtml.replace("</header>", () =>
    `<button id="save-btn" onclick="saveHtml()">💾</button>
</header>
<script>
function saveHtml() {
  var raw = atob("${cleanBase64}");
  var bytes = new Uint8Array(raw.length);
  for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  var blob = new Blob([new TextDecoder().decode(bytes)], { type: 'text/html' });
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url;
  a.download = ${JSON.stringify(fileName)};
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
` + `<` + `/script>`);
}

export interface ReadExport {
  /** The document without the daemon's button or script. */
  html: string;
  fileName: string;
}

const SAFE_FILE_NAME = /^[\w][\w.-]{0,200}\.html$/;

/** What `withSaveButton` wrapped. Anything else is taken whole, under
 *  `fallbackName`: the frame it is shown in is what makes it safe, not this. */
export function readExport(page: string, fallbackName: string): ReadExport {
  const at = page.indexOf('<button id="save-btn"');
  const script = at < 0 ? "" : page.slice(at);
  const data = /atob\("([A-Za-z0-9+/=]*)"\)/.exec(script);
  if (!data) return { html: page, fileName: fallbackName };
  try {
    const bytes = Uint8Array.from(atob(data[1]), (c) => c.charCodeAt(0));
    const name = /a\.download = "([^"\\]*)";/.exec(script)?.[1] ?? "";
    return {
      html: new TextDecoder().decode(bytes),
      fileName: SAFE_FILE_NAME.test(name) ? name : fallbackName,
    };
  } catch {
    return { html: page, fileName: fallbackName };
  }
}

/** The frame's permissions. No `allow-scripts` and no `allow-same-origin`,
 *  ever: either one hands the document something back. Popups are for the
 *  links in it, and a page they open is an ordinary page. */
export const EXPORT_SANDBOX = "allow-popups allow-popups-to-escape-sandbox";

const escAttr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The page the app opens: the document in its frame, and 💾 over it.
 *  `saveUrl` is the app's own blob URL for the clean document.
 *
 *  It has no script of its own, and says so in a policy the framed document
 *  inherits, so the sandbox is not the only thing in the way. Links to other
 *  sites open a tab: most sites refuse to load inside a frame. */
export function exportViewerHtml({ html, fileName }: ReadExport, saveUrl: string): string {
  const framed = html.replace(/<a (?=href="https?:)/g, '<a target="_blank" rel="noopener noreferrer" ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; base-uri 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escAttr(fileName.replace(/\.html$/, ""))}</title>
<style>
html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
iframe { display: block; width: 100%; height: 100%; border: 0; }
#save {
  position: fixed; top: 12px; right: 12px; padding: 6px; font-size: 28px; text-decoration: none;
  filter: drop-shadow(0 0 8px rgba(100, 180, 255, 0.6)) drop-shadow(0 0 20px rgba(100, 180, 255, 0.3));
  transition: filter 0.2s;
}
#save:hover, #save:active {
  filter: drop-shadow(0 0 12px rgba(100, 180, 255, 0.9)) drop-shadow(0 0 30px rgba(100, 180, 255, 0.5));
}
</style>
</head>
<body>
<iframe sandbox="${EXPORT_SANDBOX}" title="Exported conversation" srcdoc="${escAttr(framed)}"></iframe>
<a id="save" href="${escAttr(saveUrl)}" download="${escAttr(fileName)}" aria-label="Save this export" title="Save">💾</a>
</body>
</html>`;
}
