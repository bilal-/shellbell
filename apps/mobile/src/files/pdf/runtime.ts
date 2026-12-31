// The PDF page: Mozilla's pdf.js, unmodified and offline, drawing a file the app hands over in
// pieces. Nothing is fetched: fonts and image decoders the library would load come from this
// page's own table, and the page's policy allows no connection at all. Scripts inside a PDF are
// never run: no scripting sandbox is given to the library.

import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist/legacy/build/pdf.mjs";
import { WorkerMessageHandler } from "pdfjs-dist/legacy/build/pdf.worker.mjs";
import type { PdfPageMessage } from "./messages";

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage: (value: string) => void };
    /** Files the library asks for by name, as base64: two fonts and the image decoders. */
    shellbellPdfAssets: Readonly<Record<string, string>>;
    shellbellPdf: {
      begin(size: number): void;
      piece(offset: number, base64: string): void;
      open(): void;
    };
  }
  // The library looks here for its worker's code, and runs it on this thread.
  var pdfjsWorker: { WorkerMessageHandler: unknown } | undefined;
}

/** The most pixels in one page's canvas: 4 MP is 16 MB of memory. */
const CANVAS_PIXELS = 4_000_000;
/** Pages kept drawn around the one in view; the rest are blank boxes of the right size. */
const DRAWN_AROUND = 2;
const GAP = 8;

const post = (message: PdfPageMessage) =>
  window.ReactNativeWebView?.postMessage(JSON.stringify(message));

function decode(base64: string): Uint8Array {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

/** Answers the library's requests for its own files from this page's table. */
class BundledData {
  async fetch({ filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const found = window.shellbellPdfAssets[filename];
    if (found === undefined) throw new Error(`Not bundled: ${filename}`);
    return decode(found);
  }
}

interface Sheet {
  readonly box: HTMLDivElement;
  canvas: HTMLCanvasElement | null;
  task: RenderTask | null;
  /** Width over height, from the first page until its own is known. */
  ratio: number;
  sized: boolean;
}

let file: Uint8Array | null = null;
let doc: PDFDocumentProxy | null = null;
const sheets: Sheet[] = [];
let current = 0;

function fail(reason: unknown) {
  const name = (reason as { name?: string } | null)?.name;
  post({
    type: "error",
    error:
      name === "PasswordException"
        ? "locked"
        : name === "InvalidPDFException"
          ? "invalid"
          : "failed",
  });
}

function release(sheet: Sheet) {
  sheet.task?.cancel();
  sheet.task = null;
  if (!sheet.canvas) return;
  // Sized to nothing first: a canvas only dropped keeps its memory until collected.
  sheet.canvas.width = 0;
  sheet.canvas.height = 0;
  sheet.canvas.remove();
  sheet.canvas = null;
}

async function draw(index: number) {
  const sheet = sheets[index];
  if (!doc || !sheet || sheet.canvas || sheet.task) return;
  const page = await doc.getPage(index + 1);
  if (sheet.canvas || sheet.task || Math.abs(index - current) > DRAWN_AROUND) return;
  const base = page.getViewport({ scale: 1 });
  if (!sheet.sized) {
    sheet.sized = true;
    sheet.ratio = base.width / base.height;
    sheet.box.style.aspectRatio = `${base.width} / ${base.height}`;
  }
  const width = sheet.box.clientWidth;
  const wanted = (width * (window.devicePixelRatio || 1)) / base.width;
  const scale = Math.min(wanted, Math.sqrt(CANVAS_PIXELS / (base.width * base.height)));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  sheet.canvas = canvas;
  sheet.box.append(canvas);
  const task = page.render({ canvas, viewport });
  sheet.task = task;
  try {
    await task.promise;
  } catch {
    // Cancelled as the page scrolled away, or a page the library can't draw: its box stays.
  } finally {
    if (sheet.task === task) sheet.task = null;
    page.cleanup();
  }
}

function look() {
  const top = window.scrollY + window.innerHeight / 3;
  let nearest = current;
  for (let i = 0; i < sheets.length; i++) {
    const box = sheets[i]!.box;
    if (box.offsetTop <= top) nearest = i;
    else break;
  }
  if (nearest !== current) {
    current = nearest;
    post({ type: "page", page: current + 1 });
  }
  for (let i = 0; i < sheets.length; i++) {
    if (Math.abs(i - current) > DRAWN_AROUND) release(sheets[i]!);
  }
  for (let i = current - DRAWN_AROUND; i <= current + DRAWN_AROUND; i++) void draw(i);
}

let looking = false;
function lookSoon() {
  if (looking) return;
  looking = true;
  requestAnimationFrame(() => {
    looking = false;
    look();
  });
}

async function open() {
  const data = file;
  file = null;
  if (!data) return fail(null);
  try {
    globalThis.pdfjsWorker = { WorkerMessageHandler };
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    doc = await pdfjs.getDocument({
      data,
      // Nothing is fetched: what the library needs of its own comes from this page's table.
      BinaryDataFactory: BundledData,
      useWorkerFetch: false,
      // Helvetica, Times and Courier that a PDF doesn't embed are drawn in the phone's own
      // sans-serif, serif and monospace fonts; Symbol and Dingbats come from the table.
      useSystemFonts: true,
      enableXfa: false,
      stopAtErrors: false,
      disableWorkerRendering: true,
    }).promise;
    const first = (await doc.getPage(1)).getViewport({ scale: 1 });
    const pages = document.getElementById("pages")!;
    for (let i = 0; i < doc.numPages; i++) {
      const box = document.createElement("div");
      box.className = "page";
      box.style.aspectRatio = `${first.width} / ${first.height}`;
      box.style.marginBottom = `${GAP}px`;
      box.setAttribute("role", "img");
      box.setAttribute("aria-label", `Page ${i + 1} of ${doc.numPages}`);
      pages.append(box);
      sheets.push({
        box,
        canvas: null,
        task: null,
        ratio: first.width / first.height,
        sized: i === 0,
      });
    }
    post({ type: "opened", pages: doc.numPages });
    look();
    window.addEventListener("scroll", lookSoon, { passive: true });
    window.addEventListener("resize", () => {
      // Drawn for another width: drawn again for this one.
      for (const sheet of sheets) release(sheet);
      lookSoon();
    });
  } catch (reason) {
    fail(reason);
  }
}

window.shellbellPdf = {
  begin(size) {
    file = new Uint8Array(size);
  },
  piece(offset, base64) {
    if (!file) return;
    const bytes = decode(base64);
    if (offset + bytes.byteLength > file.byteLength) return fail(null);
    file.set(bytes, offset);
    post({ type: "piece", offset });
  },
  open() {
    void open();
  },
};
post({ type: "ready" });
