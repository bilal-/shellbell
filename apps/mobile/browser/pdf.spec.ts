import { deflateSync } from "node:zlib";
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

interface PdfOptions {
  /** Each page's size in points; by default odd pages are portrait Letter, even ones landscape A4. */
  readonly box?: (index: number) => readonly [number, number];
  /** A standard font the PDF names and doesn't carry. */
  readonly font?: "Helvetica" | "Symbol";
  /** Words in Japanese, by a table of characters the PDF names and doesn't carry. */
  readonly japanese?: boolean;
  /** A picture on every page, low down, that claims this many pixels a side, all of them black. */
  readonly picture?: number;
  /** Locked with a password nobody has. */
  readonly locked?: boolean;
}

/**
 * A small PDF of `pages` pages: a line of words 292 points below the top in a font it doesn't
 * embed, and a green box under them.
 */
function pdf(pages: number, options: PdfOptions = {}): Buffer {
  const objects: Buffer[] = [];
  const add = (body: string | Buffer) => objects.push(Buffer.from(body as string, "latin1"));
  const stream = (dictionary: string, data: Buffer) =>
    add(
      Buffer.concat([
        Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`, "latin1"),
        data,
        Buffer.from("\nendstream", "latin1"),
      ]),
    );
  add(
    options.japanese
      ? "<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /UniJIS-UCS2-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /FontDescriptor << /Type /FontDescriptor /FontName /HeiseiMin-W3 /Flags 6 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >> >>] >>"
      : `<< /Type /Font /Subtype /Type1 /BaseFont /${options.font ?? "Helvetica"} >>`,
  );
  const picture = options.picture
    ? stream(
        `/Type /XObject /Subtype /Image /Width ${options.picture} /Height ${options.picture} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /FlateDecode`,
        deflateSync(Buffer.alloc(Math.ceil(options.picture / 8) * options.picture, 0)),
      )
    : 0;
  const lock = options.locked
    ? add(
        `<< /Filter /Standard /V 1 /R 2 /Length 40 /O <${"ab".repeat(32)}> /U <${"cd".repeat(32)}> /P -44 >>`,
      )
    : 0;
  const tree = objects.length + 2 * pages + 1;
  const kids: number[] = [];
  for (let i = 0; i < pages; i++) {
    const [width, height] = options.box?.(i) ?? (i % 2 ? [842, 595] : [612, 792]);
    const words = `BT /F1 28 Tf 72 ${height - 292} Td (Page ${i + 1} of ${pages}) Tj ET\n`;
    const box = `0.2 0.6 0.4 rg 72 ${Math.max(0, height - 492)} 200 ${Math.min(100, height)} re f\n`;
    const drawn = picture ? "q 100 0 0 100 300 20 cm /Im1 Do Q\n" : "";
    const content = stream("", Buffer.from(words + box + drawn, "latin1"));
    const resources = `<< /Font << /F1 1 0 R >>${picture ? ` /XObject << /Im1 ${picture} 0 R >>` : ""} >>`;
    kids.push(
      add(
        `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${content} 0 R /Resources ${resources} >>`,
      ),
    );
  }
  add(`<< /Type /Pages /Count ${pages} /Kids [${kids.map((kid) => `${kid} 0 R`).join(" ")}] >>`);
  const catalog = add(`<< /Type /Catalog /Pages ${tree} 0 R >>`);
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  let at = parts[0]!.length;
  const offsets = objects.map((body, i) => {
    const part = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`, "latin1"),
      body,
      Buffer.from("\nendobj\n", "latin1"),
    ]);
    parts.push(part);
    const start = at;
    at += part.length;
    return start;
  });
  let end = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const start of offsets) end += `${String(start).padStart(10, "0")} 00000 n \n`;
  const id = `/ID [<${"01".repeat(16)}> <${"01".repeat(16)}>]`;
  end += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R${lock ? ` /Encrypt ${lock} 0 R ${id}` : ""} >>\nstartxref\n${at}\n%%EOF\n`;
  return Buffer.concat([...parts, Buffer.from(end, "latin1")]);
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
  /** The pages with any part on screen, and two either side: the ones to keep drawn. */
  const near = () =>
    page.evaluate(() => {
      const seen = Array.from(document.querySelectorAll(".page")).flatMap((box, i) => {
        const at = box.getBoundingClientRect();
        return at.bottom >= 0 && at.top <= window.innerHeight ? [i + 1] : [];
      });
      const from = Math.max(1, seen[0]! - 2);
      const to = Math.min(30, seen.at(-1)! + 2);
      return Array.from({ length: to - from + 1 }, (_, i) => from + i);
    });
  // Nothing further is read or drawn.
  await expect
    .poll(async () => [await drawn(), await near()])
    .toEqual([await near(), await near()]);
  expect((await drawn()).length).toBeLessThanOrEqual(6);
  await page.evaluate(() => document.querySelectorAll(".page")[19]!.scrollIntoView());
  await expect.poll(() => inked(page, 19)).toBe(true);
  expect((await viewer.events()).filter((e) => e.type === "page").at(-1)).toEqual({
    type: "page",
    page: 20,
  });
  const now = await drawn();
  expect(now).not.toContain(1);
  // Those on screen and two either side.
  expect(now.length).toBeLessThanOrEqual(6);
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

test("draws Symbol words in the font it carries", async ({ page }) => {
  const viewer = await open(page, pdf(1, { font: "Symbol" }));
  await viewer.said("opened");
  await expect.poll(() => inked(page, 0, 0.3, 0.4)).toBe(true);
  expect(viewer.blocked).toEqual([]);
});

test("draws a page far taller than wide on a canvas the phone can make", async ({ page }) => {
  // A receipt: four inches wide and five hundred long.
  const viewer = await open(page, pdf(1, { box: () => [300, 36_000] }));
  await viewer.said("opened");
  await expect.poll(() => inked(page, 0)).toBe(true);
  const side = await page.evaluate(() => {
    const canvas = document.querySelector("canvas")!;
    return Math.max(canvas.width, canvas.height);
  });
  expect(side).toBeLessThanOrEqual(16_384);
});

test("counts the last page at the end, however short the pages are", async ({ page }) => {
  // Slides so short that a screen holds several: the last never reaches its upper third.
  const viewer = await open(page, pdf(30, { box: () => [842, 60] }));
  await viewer.said("opened");
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect
    .poll(async () => (await viewer.events()).filter((e) => e.type === "page").at(-1))
    .toEqual({ type: "page", page: 30 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect
    .poll(async () => (await viewer.events()).filter((e) => e.type === "page").at(-1))
    .toEqual({ type: "page", page: 1 });
});

test("draws pages that come into view when those above turn out shorter than allowed for", async ({
  page,
}) => {
  // The first page sets the room each is given before it is read: the rest are far shorter.
  const viewer = await open(page, pdf(20, { box: (i) => (i === 0 ? [612, 792] : [842, 60]) }));
  await viewer.said("opened");
  const blank = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll(".page")).flatMap((box, i) => {
        const at = box.getBoundingClientRect();
        const seen = at.bottom > 0 && at.top < window.innerHeight;
        const canvas = box.querySelector("canvas");
        return seen && !(canvas && canvas.width > 0) ? [i + 1] : [];
      }),
    );
  // Settled: nothing more is drawn without a scroll.
  await page.waitForTimeout(1500);
  expect(await blank()).toEqual([]);
});

test("says so when a file's text needs tables of characters it doesn't carry", async ({ page }) => {
  const viewer = await open(page, pdf(1, { japanese: true }));
  await viewer.said("opened");
  await viewer.said("partial");
  // Once, however many times the table is wanted.
  await page.waitForTimeout(300);
  expect((await viewer.events()).filter((e) => e.type === "partial")).toHaveLength(1);
});

test("says nothing of missing text for a file in an ordinary font", async ({ page }) => {
  const viewer = await open(page, pdf(2));
  await viewer.said("opened");
  await expect.poll(() => inked(page, 0)).toBe(true);
  expect((await viewer.events()).filter((e) => e.type === "partial")).toEqual([]);
});

test("counts the next page once it is a third of the way up the screen", async ({ page }) => {
  const viewer = await open(page, pdf(12));
  await viewer.said("opened");
  const counted = async () => {
    const last = (await viewer.events()).filter((e) => e.type === "page").at(-1);
    return last?.type === "page" ? last.page : 1;
  };
  /** Scrolls so that the second page's top edge is this far down the screen, as a share of it. */
  const second = (share: number) =>
    page.evaluate((s) => {
      const box = document.querySelectorAll(".page")[1] as HTMLElement;
      window.scrollTo(0, box.offsetTop - window.innerHeight * s);
      return new Promise((done) => requestAnimationFrame(() => setTimeout(() => done(null), 50)));
    }, share);
  await second(0.5);
  expect(await counted()).toBe(1);
  await second(0.25);
  await expect.poll(counted).toBe(2);
});

test("draws every page on screen when many fit, and gives each its turn in the count", async ({
  page,
}) => {
  const viewer = await open(page, pdf(30, { box: () => [842, 60] }));
  await viewer.said("opened");
  /** The pages with any part on screen that have nothing drawn. */
  const blank = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll(".page")).flatMap((box, i) => {
        const at = box.getBoundingClientRect();
        const seen = at.bottom > 0 && at.top < window.innerHeight;
        const canvas = box.querySelector("canvas");
        return seen && !(canvas && canvas.width > 0) ? [i + 1] : [];
      }),
    );
  await expect.poll(blank).toEqual([]);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(blank).toEqual([]);
  // Down a little at a time from the top: the count goes up by ones, and misses none.
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect
    .poll(async () => (await viewer.events()).filter((e) => e.type === "page").at(-1))
    .toEqual({ type: "page", page: 1 });
  const before = (await viewer.events()).length;
  const most = await page.evaluate(
    () => document.documentElement.scrollHeight - window.innerHeight,
  );
  for (let y = 0; y <= most + 4; y += 4) {
    await page.evaluate((to) => window.scrollTo(0, to), y);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
  }
  await expect
    .poll(async () => (await viewer.events()).filter((e) => e.type === "page").at(-1))
    .toEqual({ type: "page", page: 30 });
  const counted = (await viewer.events())
    .slice(before)
    .flatMap((e) => (e.type === "page" ? [e.page] : []));
  expect(counted).toEqual(Array.from({ length: 29 }, (_, i) => i + 2));
});

test("leaves out a picture that claims more pixels than a phone has memory for", async ({
  page,
}) => {
  // 20,000 by 20,000 in 50 KB: 1.6 GB once every dot is a colour.
  const viewer = await open(page, pdf(1, { picture: 20_000 }));
  await viewer.said("opened");
  // The rest of the page is drawn all the same, and where the picture would be stays white.
  await expect.poll(() => inked(page, 0, 0.5, 0.7), { timeout: 15_000 }).toBe(true);
  expect(await inked(page, 0, 0.8, 0.99)).toBe(false);
});

test("draws a picture of an ordinary size", async ({ page }) => {
  const viewer = await open(page, pdf(1, { picture: 64 }));
  await viewer.said("opened");
  await expect.poll(() => inked(page, 0, 0.8, 0.99)).toBe(true);
});

test("opens once, whatever is asked twice", async ({ page }) => {
  const viewer = await open(page, pdf(2));
  await viewer.said("opened");
  await page.evaluate(() => window.shellbellPdf.open());
  await expect.poll(() => inked(page, 0)).toBe(true);
  const events = await viewer.events();
  expect(events.filter((e) => e.type === "error")).toEqual([]);
  expect(events.filter((e) => e.type === "opened")).toHaveLength(1);
  await expect(page.locator(".page")).toHaveCount(2);
});

test("says a locked PDF is locked", async ({ page }) => {
  const viewer = await open(page, pdf(1, { locked: true }));
  await viewer.said("error");
  expect((await viewer.events()).at(-1)).toEqual({ type: "error", error: "locked" });
});

test("says a PDF with no pages isn't one it can read", async ({ page }) => {
  const viewer = await open(page, pdf(0));
  await viewer.said("error");
  expect((await viewer.events()).at(-1)).toEqual({ type: "error", error: "invalid" });
});

test("says so when the file isn't a PDF it can read", async ({ page }) => {
  const viewer = await open(page, Buffer.from("%PDF-1.4\nnot really a document at all"));
  await viewer.said("error");
  expect((await viewer.events()).at(-1)).toEqual({ type: "error", error: "invalid" });
});
