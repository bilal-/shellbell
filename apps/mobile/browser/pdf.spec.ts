import { expect, type Page, test } from "@playwright/test";
import { PDF_PIECE_BYTES, type PdfPageMessage } from "../src/files/pdf/messages";

declare global {
  interface Window {
    __pdfEvents: PdfPageMessage[];
    ReactNativeWebView?: { postMessage: (value: string) => void };
    shellbellPdfAssets: Readonly<Record<string, string>>;
    shellbellPdf: {
      begin(size: number): void;
      piece(offset: number, base64: string): void;
      open(): void;
    };
  }
}

/**
 * A small PDF of `pages` pages in a standard font it doesn't embed, so drawing its words needs
 * the fonts bundled into the page. Odd pages are portrait Letter, even ones landscape A4.
 */
function pdf(pages: number): Buffer {
  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const tree = 2 + 2 * pages;
  const kids: number[] = [];
  for (let i = 0; i < pages; i++) {
    const stream = `BT /F1 28 Tf 72 500 Td (Page ${i + 1} of ${pages}) Tj ET\n0.2 0.6 0.4 rg 72 300 200 100 re f\n`;
    const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}endstream`);
    const box = i % 2 ? "[0 0 842 595]" : "[0 0 612 792]";
    kids.push(
      add(
        `<< /Type /Page /Parent ${tree} 0 R /MediaBox ${box} /Contents ${content} 0 R /Resources << /Font << /F1 1 0 R >> >> >>`,
      ),
    );
  }
  add(`<< /Type /Pages /Count ${pages} /Kids [${kids.map((kid) => `${kid} 0 R`).join(" ")}] >>`);
  const catalog = add(`<< /Type /Catalog /Pages ${tree} 0 R >>`);
  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) out += `${String(at).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** Opens the page as the app does: a file handed over piece by piece, each after the last. */
async function open(page: Page, file: Buffer, pieceBytes = PDF_PIECE_BYTES) {
  const blocked: string[] = [];
  page.on("request", (request) => {
    if (!request.url().endsWith("/pdf")) blocked.push(request.url());
  });
  await page.addInitScript(() => {
    window.__pdfEvents = [];
    window.ReactNativeWebView = {
      postMessage: (value: string) => window.__pdfEvents.push(JSON.parse(value)),
    };
  });
  await page.goto("/pdf");
  const said = (type: string) =>
    page.waitForFunction((wanted) => window.__pdfEvents.some((e) => e.type === wanted), type);
  await said("ready");
  await page.evaluate((size) => window.shellbellPdf.begin(size), file.byteLength);
  for (let offset = 0; offset < file.byteLength; offset += pieceBytes) {
    await page.evaluate(
      ([at, piece]) => window.shellbellPdf.piece(at as number, piece as string),
      [offset, file.subarray(offset, offset + pieceBytes).toString("base64")],
    );
    await page.waitForFunction(
      (at) => window.__pdfEvents.some((e) => e.type === "piece" && e.offset === at),
      offset,
    );
  }
  await page.evaluate(() => window.shellbellPdf.open());
  return { said, blocked, events: () => page.evaluate(() => window.__pdfEvents) };
}

/**
 * Whether a page's canvas has ink on it, something other than white, between two heights given
 * as parts of the page: the words sit at 0.30 to 0.40 of a portrait page, the box below them.
 */
const inked = (page: Page, index: number, from = 0, to = 1) =>
  page.evaluate(
    ([i, top, bottom]) => {
      const canvas = document.querySelectorAll(".page")[i!]?.querySelector("canvas");
      if (!canvas || canvas.width === 0) return false;
      const y = Math.floor(canvas.height * top!);
      const { data } = canvas
        .getContext("2d")!
        .getImageData(0, y, canvas.width, Math.max(1, Math.floor(canvas.height * bottom!) - y));
      for (let p = 0; p < data.length; p += 4)
        if (data[p]! < 200 || data[p + 1]! < 200 || data[p + 2]! < 200) return true;
      return false;
    },
    [index, from, to],
  );

test("draws a PDF handed over in pieces, with nothing fetched", async ({ page }) => {
  const file = pdf(3);
  // Pieces far smaller than the app's, so the file really arrives in several.
  const viewer = await open(page, file, 300);
  await viewer.said("opened");
  expect((await viewer.events()).find((e) => e.type === "opened")).toEqual({
    type: "opened",
    pages: 3,
  });
  await expect(page.locator(".page")).toHaveCount(3);
  await expect.poll(() => inked(page, 0)).toBe(true);
  // Its words too, in a font the PDF names and doesn't carry: the device's own stands in.
  await expect.poll(() => inked(page, 0, 0.3, 0.4)).toBe(true);
  expect(await inked(page, 0, 0.05, 0.25)).toBe(false);
  // The second page is landscape: its box takes its own shape once it is read.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const box = document.querySelectorAll(".page")[1]!.getBoundingClientRect();
        return box.width > box.height;
      }),
    )
    .toBe(true);
  expect(viewer.blocked).toEqual([]);
});

test("draws the pages near the one in view, and lets go of the rest", async ({ page }) => {
  const viewer = await open(page, pdf(30));
  await viewer.said("opened");
  await expect.poll(() => inked(page, 0)).toBe(true);
  const drawn = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll(".page")).flatMap((box, i) =>
        box.querySelector("canvas") ? [i + 1] : [],
      ),
    );
  expect((await drawn()).every((n) => n <= 3)).toBe(true);
  await page.evaluate(() => document.querySelectorAll(".page")[19]!.scrollIntoView());
  await expect.poll(() => inked(page, 19)).toBe(true);
  expect((await viewer.events()).filter((e) => e.type === "page").at(-1)).toEqual({
    type: "page",
    page: 20,
  });
  const now = await drawn();
  expect(now).not.toContain(1);
  expect(now.length).toBeLessThanOrEqual(5);
});

test("can start the image decoders it carries, under its own policy", async ({ page }) => {
  const viewer = await open(page, pdf(1));
  await viewer.said("opened");
  const compiled = await page.evaluate(async () => {
    const names = Object.keys(window.shellbellPdfAssets).sort();
    const sizes: number[] = [];
    for (const name of names.filter((n) => n.endsWith(".wasm"))) {
      const bytes = Uint8Array.from(atob(window.shellbellPdfAssets[name]!), (c) => c.charCodeAt(0));
      sizes.push(WebAssembly.Module.exports(await WebAssembly.compile(bytes)).length);
    }
    return { names, compiled: sizes.every((n) => n > 0) && sizes.length };
  });
  expect(compiled).toEqual({
    names: ["FoxitDingbats.pfb", "FoxitSymbol.pfb", "jbig2.wasm", "openjpeg.wasm"],
    compiled: 2,
  });
  // And nothing else can be run or reached from it.
  expect(
    await page.evaluate(async () => {
      try {
        await fetch("https://example.com/");
        return "fetched";
      } catch {
        return "refused";
      }
    }),
  ).toBe("refused");
});

test("says so when the file isn't a PDF it can read", async ({ page }) => {
  const viewer = await open(page, Buffer.from("%PDF-1.4\nnot really a document at all"));
  await viewer.said("error");
  expect((await viewer.events()).at(-1)).toEqual({ type: "error", error: "invalid" });
});
