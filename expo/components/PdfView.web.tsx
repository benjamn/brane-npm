import React, { useEffect, useRef, useState } from "react";
import { isCurrent, placeRegion, regionDensity, sharpRegion, visibleRegion, type Rect } from "@shared/pdf-region";

// Why not just <iframe src=pdf>? On iOS Safari the browser's built-in PDF
// viewer renders page one only, with no scroll or zoom. Painting each page to
// a canvas ourselves gives consistent multi-page scroll + pinch-zoom everywhere.
//
// Why load pdf.js this way? The app is built with web.output:"single", whose
// metro pipeline won't code-split — a normal `import("pdfjs-dist")` would fold
// pdf.js (~450KB) into the one main bundle. Instead we ship the standalone ESM
// build to public/ and add a <script type="module"> for it the first time a
// PDF is opened, taking the API from the `pdfjsLib` global it sets. So pdf.js
// is in no bundle at all, and metro never sees an import to follow. Not an
// eval-style import: the page's Content-Security-Policy refuses those.
// Those two files are pdf.js's *legacy* build, vendored by `npm run sync:pdfjs`;
// the modern build calls newer builtins than browsers ship, and renders blank.

let pdfjsPromise: Promise<any> | null = null;
// Chromium remembers a module that failed to load and fails it again at once,
// without asking the network, so each retry needs an address of its own.
let failedLoads = 0;
function loadPdfjs(): Promise<any> {
  pdfjsPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.type = "module";
    script.src = failedLoads ? `/pdf.min.mjs?retry=${failedLoads}` : "/pdf.min.mjs";
    // Forget a load that failed (offline, say), so the next PDF tries again.
    const fail = () => {
      script.remove();
      failedLoads++;
      pdfjsPromise = null;
      reject(new Error("The PDF viewer could not be loaded"));
    };
    script.onerror = fail;
    script.onload = () => {
      const pdfjs = (globalThis as any).pdfjsLib;
      if (!pdfjs) return fail();
      pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
      resolve(pdfjs);
    };
    document.head.appendChild(script);
  });
  return pdfjsPromise;
}

// Module-level caches so the viewer survives remounts/reloads without losing
// the reader's place or re-downloading: fetched bytes, and per-url view state
// (zoom + scroll offset).
const bytesCache = new Map<string, Uint8Array>();
const viewState = new Map<string, { zoom: number; left: number; top: number }>();

// Zoom is applied by CSS-resizing the page canvases — NOT by re-rasterizing.
// Re-rendering 34 pages at a higher zoom spikes memory, and iOS WebKit reloads
// the tab under memory pressure. Each canvas is rasterized once at fit-width ×
// device-pixel-ratio (constant memory); zoom just scales its CSS box, so the
// browser upscales the existing bitmap and native scroll keeps panning. What
// that leaves soft is redrawn sharply over it, for the part on screen only
// (the sharp layer, below).
function applyZoom(stage: HTMLDivElement, zoom: number) {
  for (const el of Array.from(stage.children)) {
    const c = el as HTMLElement;
    const bw = Number(c.dataset.baseW);
    const bh = Number(c.dataset.baseH);
    if (bw && bh) {
      c.style.width = `${Math.round(bw * zoom)}px`;
      c.style.height = `${Math.round(bh * zoom)}px`;
    }
  }
}

/** A sharp drawing of part of one page, laid over it. `region` is in the
 *  page's CSS pixels at the page width `pageW` it was drawn for. */
interface Sharp {
  canvas: HTMLCanvasElement;
  pageW: number;
  region: Rect;
}

/** How long the view must hold still before it is redrawn. */
const SHARPEN_AFTER_MS = 120;

const boxOf = (el: HTMLElement): Rect => ({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });

type Status = "loading" | "ready" | "error";

const MIN_Z = 1; // fit-to-width
const MAX_Z = 6;

export function PdfView({ url }: { url: string }) {
  const scrollRef = useRef<HTMLDivElement | null>(null); // scroll surface (pan)
  const stageRef = useRef<HTMLDivElement | null>(null); // holds the page canvases
  const docRef = useRef<any>(null);
  const renderIdRef = useRef(0);
  // The pages and their canvases, in order, for the sharp layer to draw from.
  const pagesRef = useRef<{ page: any; canvas: HTMLCanvasElement }[]>([]);
  // Set by the sharp layer's effect: redraw soon, and put what is drawn back
  // over its page after a zoom has resized it.
  const sharpRef = useRef<{ schedule: () => void; place: () => void } | null>(null);
  const [zoom, setZoom] = useState(() => viewState.get(url)?.zoom ?? 1);
  const zoomRef = useRef(zoom); // committed zoom, mirrored for touch handlers
  const [status, setStatus] = useState<Status>("loading");
  const [error, setError] = useState("");

  // Mirror zoom + persist it (with current scroll) so a remount restores it.
  useEffect(() => {
    zoomRef.current = zoom;
    const s = scrollRef.current;
    if (s) viewState.set(url, { zoom, left: s.scrollLeft, top: s.scrollTop });
  }, [zoom, url]);

  // Load the document once per url (bytes cached to avoid re-downloading).
  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setError("");
    (async () => {
      try {
        const pdfjs: any = await loadPdfjs();
        let bytes = bytesCache.get(url);
        if (!bytes) {
          const res = await fetch(url);
          if (!res.ok) throw new Error(`fetch ${res.status}`);
          bytes = new Uint8Array(await res.arrayBuffer());
          bytesCache.set(url, bytes);
        }
        if (cancelled) return;
        // pdf.js may detach the buffer it's handed — give it a copy so the
        // cached bytes stay reusable for the next mount.
        const doc = await pdfjs.getDocument({ data: bytes.slice() }).promise;
        if (cancelled) {
          doc.destroy?.();
          return;
        }
        docRef.current = doc;
        setStatus("ready");
      } catch (e: any) {
        if (!cancelled) {
          setError(String(e?.message ?? e));
          setStatus("error");
        }
      }
    })();
    return () => {
      cancelled = true;
      const d = docRef.current;
      docRef.current = null;
      d?.destroy?.();
    };
  }, [url]);

  // Render every page ONCE at fit-width × dpr. Zoom is applied via CSS afterward
  // (applyZoom), so this effect does NOT depend on zoom — no re-raster on pinch.
  useEffect(() => {
    const doc = docRef.current;
    const stage = stageRef.current;
    const scroll = scrollRef.current;
    if (status !== "ready" || !doc || !stage || !scroll) return;
    const myId = ++renderIdRef.current;
    const tasks: any[] = [];
    (async () => {
      const dpr = window.devicePixelRatio || 1;
      const cssW = Math.max(120, scroll.clientWidth || 800);
      const pages = await Promise.all(
        Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)),
      );
      if (renderIdRef.current !== myId) return;

      // Pass 1 — create + size every canvas (backing = fit×dpr, CSS = fit) so
      // layout/scroll extent is final, then apply the current zoom via CSS.
      stage.innerHTML = "";
      const jobs: { page: any; canvas: HTMLCanvasElement; viewport: any }[] = [];
      for (const page of pages) {
        const unit = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: (cssW / unit.width) * dpr });
        const baseW = viewport.width / dpr;
        const baseH = viewport.height / dpr;
        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.dataset.baseW = String(baseW);
        canvas.dataset.baseH = String(baseH);
        canvas.style.width = `${Math.round(baseW)}px`;
        canvas.style.height = `${Math.round(baseH)}px`;
        canvas.style.display = "block";
        canvas.style.margin = "0 auto 6px";
        canvas.style.background = "#fff";
        canvas.style.boxShadow = "0 1px 4px rgba(0,0,0,0.4)";
        stage.appendChild(canvas);
        jobs.push({ page, canvas, viewport });
      }
      applyZoom(stage, zoomRef.current);
      pagesRef.current = jobs;

      // Restore the persisted scroll offset for this url (hold position across
      // re-renders / remounts).
      const saved = viewState.get(url);
      if (saved) {
        scroll.scrollLeft = saved.left;
        scroll.scrollTop = saved.top;
      }
      sharpRef.current?.schedule();

      // Pass 2 — paint (viewport already carries the dpr scale).
      for (const { page, canvas, viewport } of jobs) {
        if (renderIdRef.current !== myId) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) continue;
        const task = page.render({ canvas, canvasContext: ctx, viewport });
        tasks.push(task);
        try {
          await task.promise;
        } catch {
          /* superseded — ignore */
        }
      }
    })();
    return () => {
      // Never let the sharp layer draw from a document that is gone, nor a
      // render still fetching that document's pages put them back.
      renderIdRef.current++;
      pagesRef.current = [];
      for (const t of tasks) t.cancel?.();
    };
  }, [status, url]);

  // The sharp layer. Once a zoomed view holds still, the part of each page on
  // screen is drawn again at the size it is shown, over the stretched one. A
  // drawing replaces the last only when it is finished, so nothing blinks,
  // and there is never more of it than a screen and its margin.
  useEffect(() => {
    const scroll = scrollRef.current;
    const stage = stageRef.current;
    if (!scroll || !stage || status !== "ready") return;
    const drawn = new Map<number, Sharp>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let run = 0;
    let task: any = null;

    const drop = (i: number) => {
      const s = drawn.get(i);
      if (!s) return;
      s.canvas.remove();
      // Give the memory back now; iOS is slow to collect a canvas.
      s.canvas.width = s.canvas.height = 0;
      drawn.delete(i);
    };
    const placeOne = (i: number) => {
      const s = drawn.get(i);
      const under = pagesRef.current[i]?.canvas;
      if (!s || !under) return;
      const at = placeRegion(s.pageW, s.region, boxOf(under));
      s.canvas.style.left = `${at.left}px`;
      s.canvas.style.top = `${at.top}px`;
      s.canvas.style.width = `${at.width}px`;
      s.canvas.style.height = `${at.height}px`;
    };

    const sharpen = async () => {
      const mine = ++run;
      task?.cancel?.();
      if (zoomRef.current <= 1.001) {
        for (const i of [...drawn.keys()]) drop(i);
        return;
      }
      const view = { left: scroll.scrollLeft, top: scroll.scrollTop, width: scroll.clientWidth, height: scroll.clientHeight };
      for (let i = 0; i < pagesRef.current.length; i++) {
        const { page, canvas: under } = pagesRef.current[i];
        const box = boxOf(under);
        const needed = visibleRegion(box, view);
        const region = sharpRegion(box, view);
        if (!needed || !region) {
          drop(i);
          continue;
        }
        const have = drawn.get(i);
        if (have && isCurrent(have.pageW, have.region, box, needed)) continue;

        const density = regionDensity(region, window.devicePixelRatio || 1);
        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(region.width * density);
        canvas.height = Math.floor(region.height * density);
        const ctx = canvas.getContext("2d");
        if (!ctx) continue;
        const unit = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({
          scale: (box.width / unit.width) * density,
          offsetX: -region.left * density,
          offsetY: -region.top * density,
        });
        task = page.render({ canvas, canvasContext: ctx, viewport });
        try {
          await task.promise;
        } catch {
          // Overtaken by a newer view, or the page can't be drawn: the
          // stretched one is still there.
          canvas.width = canvas.height = 0;
          if (run !== mine) return;
          continue;
        }
        if (run !== mine) {
          canvas.width = canvas.height = 0;
          return;
        }
        drop(i);
        canvas.dataset.sharp = "";
        canvas.style.position = "absolute";
        canvas.style.pointerEvents = "none";
        // Its size as drawn: whole canvas pixels can be a hair under `region`.
        const size = { width: canvas.width / density, height: canvas.height / density };
        drawn.set(i, { canvas, pageW: box.width, region: { ...region, ...size } });
        placeOne(i);
        stage.appendChild(canvas);
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(sharpen, SHARPEN_AFTER_MS);
    };
    sharpRef.current = { schedule, place: () => { for (const i of drawn.keys()) placeOne(i); } };
    scroll.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      run++;
      clearTimeout(timer);
      task?.cancel?.();
      sharpRef.current = null;
      scroll.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      for (const i of [...drawn.keys()]) drop(i);
    };
  }, [status, url]);

  // Pinch-to-zoom, scoped to the frame. Non-passive touch listeners let us
  // stopPropagation the app's tab swipe; the browser's native pinch (WebKit
  // gesture* events) is suppressed document-wide by FilesView while a file is
  // open. Live CSS transform during the gesture, then commit by CSS-resizing the
  // canvases (no re-raster) and restoring scroll so the focal point stays put.
  useEffect(() => {
    const scroll = scrollRef.current;
    const stage = stageRef.current;
    if (!scroll || !stage || status !== "ready") return;

    let pinch:
      | null
      | {
          startDist: number;
          startZoom: number;
          startScrollLeft: number;
          startScrollTop: number;
          screenX: number;
          screenY: number;
          target: number;
        } = null;

    const distance = (t: TouchList) =>
      Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const midpoint = (t: TouchList) => ({
      x: (t[0].clientX + t[1].clientX) / 2,
      y: (t[0].clientY + t[1].clientY) / 2,
    });

    const onTouchStart = (e: TouchEvent) => {
      e.stopPropagation();
      if (e.touches.length !== 2) return;
      e.preventDefault();
      const m = midpoint(e.touches);
      const r = scroll.getBoundingClientRect();
      pinch = {
        startDist: distance(e.touches),
        startZoom: zoomRef.current,
        startScrollLeft: scroll.scrollLeft,
        startScrollTop: scroll.scrollTop,
        screenX: m.x - r.left,
        screenY: m.y - r.top,
        target: zoomRef.current,
      };
    };

    const onTouchMove = (e: TouchEvent) => {
      e.stopPropagation();
      if (!pinch || e.touches.length !== 2) return;
      e.preventDefault();
      const ratio = distance(e.touches) / pinch.startDist;
      pinch.target = Math.min(MAX_Z, Math.max(MIN_Z, pinch.startZoom * ratio));
      const live = pinch.target / pinch.startZoom;
      const fx = pinch.startScrollLeft + pinch.screenX;
      const fy = pinch.startScrollTop + pinch.screenY;
      stage.style.transformOrigin = "0 0";
      stage.style.transform = `translate(${-fx * (live - 1)}px, ${-fy * (live - 1)}px) scale(${live})`;
    };

    const onTouchEnd = (e: TouchEvent) => {
      e.stopPropagation();
      if (!pinch) return;
      const committed = pinch.target;
      const k = committed / pinch.startZoom;
      const fx = pinch.startScrollLeft + pinch.screenX;
      const fy = pinch.startScrollTop + pinch.screenY;
      stage.style.transform = "";
      stage.style.transformOrigin = "";
      // CSS-resize (no re-raster), then put the focal point back under the fingers.
      applyZoom(stage, committed);
      sharpRef.current?.place();
      scroll.scrollLeft = Math.max(0, fx * k - pinch.screenX);
      scroll.scrollTop = Math.max(0, fy * k - pinch.screenY);
      pinch = null;
      if (Math.abs(committed - zoomRef.current) > 0.001) {
        // Now, not on the next render: the redraw reads it.
        zoomRef.current = committed;
        setZoom(committed);
      }
      sharpRef.current?.schedule();
    };

    const onScroll = () => {
      viewState.set(url, { zoom: zoomRef.current, left: scroll.scrollLeft, top: scroll.scrollTop });
    };

    scroll.addEventListener("touchstart", onTouchStart, { passive: false });
    scroll.addEventListener("touchmove", onTouchMove, { passive: false });
    scroll.addEventListener("touchend", onTouchEnd, { passive: false });
    scroll.addEventListener("touchcancel", onTouchEnd, { passive: false });
    scroll.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroll.removeEventListener("touchstart", onTouchStart);
      scroll.removeEventListener("touchmove", onTouchMove);
      scroll.removeEventListener("touchend", onTouchEnd);
      scroll.removeEventListener("touchcancel", onTouchEnd);
      scroll.removeEventListener("scroll", onScroll);
    };
  }, [status, url]);

  if (status === "error") {
    return <div style={ERR}>Failed to render PDF: {error}</div>;
  }
  return (
    <div ref={scrollRef} style={SCROLL}>
      <div ref={stageRef} style={STAGE} />
    </div>
  );
}

const SCROLL: React.CSSProperties = {
  height: "100%",
  width: "100%",
  overflow: "auto",
  background: "#2b2b2b",
  touchAction: "pan-x pan-y",
  WebkitOverflowScrolling: "touch",
};
// Positioned, so a page's offset and a sharp drawing's place are both from it.
const STAGE: React.CSSProperties = { position: "relative", transformOrigin: "0 0" };
const ERR: React.CSSProperties = { color: "#f88", padding: 12, fontFamily: "monospace", fontSize: 13 };

export default PdfView;
