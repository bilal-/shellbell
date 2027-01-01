import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import type { TerminalFrame } from "../src/terminal/bridge";
import type { TerminalCommand } from "../src/terminal/controls";
import type { TerminalVtMessage } from "../src/terminal/vt-wire";
import { nativeVtFixture } from "./native-vt-fixture";

const { TerminalVtBridge, VtReplayLog, nativeHistoryProof, VT_CONTINUATION_PREAMBLE } =
  nativeVtFixture();

type Event = {
  type: string;
  document: string;
  revision?: number;
  data?: string;
  submit?: boolean;
  text?: string;
  html?: string;
  /** The copy request a copy event answers. */
  request?: string;
  resultCount?: number;
  following?: boolean;
  topKey?: string;
  sequence?: number;
  epoch?: number;
  reason?: string;
  alternate?: boolean;
  cursorLine?: string;
  cols?: number;
  rows?: number;
  width?: number;
  height?: number;
  fontSize?: number;
};
declare global {
  interface Window {
    __terminalEvents: Event[];
  }
}

/** What the app sends: the font it ships for its own text, as base64. */
const FONT = readFileSync(
  join(__dirname, "../assets/fonts/JetBrainsMonoNerdFont-Regular.ttf"),
).toString("base64");

async function open(page: Page, dom = false) {
  await page.addInitScript((forceDom) => {
    window.__terminalEvents = [];
    window.ReactNativeWebView = {
      postMessage: (text) => window.__terminalEvents.push(JSON.parse(text)),
    };
    if (forceDom) {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (
        this: HTMLCanvasElement,
        type: string,
        ...args: unknown[]
      ) {
        return type.startsWith("webgl") ? null : original.call(this, type as "2d", ...args);
      } as typeof original;
    }
  }, dom);
  await page.goto("/");
  await page.evaluate((font) => window.shellbellFont(font), FONT);
  await expect
    .poll(() =>
      page.evaluate(() => window.__terminalEvents.some((event) => event.type === "ready")),
    )
    .toBe(true);
}

test("waits for the app's font before it reports ready", async ({ page }) => {
  await page.addInitScript(() => {
    window.__terminalEvents = [];
    window.ReactNativeWebView = {
      // Note, as the app would see it, whether the font was in use when each message was sent.
      postMessage: (text) =>
        window.__terminalEvents.push({
          ...JSON.parse(text),
          font: [...(document.fonts as unknown as Set<FontFace>)].some(
            (face) => face.family === "ShellbellMono" && face.status === "loaded",
          ),
        }),
    };
  });
  await page.goto("/");
  const ready = () => page.evaluate(() => window.__terminalEvents.find((e) => e.type === "ready"));
  // The page carries no font of its own, and doesn't start without it.
  expect(await ready()).toBeUndefined();
  await page.evaluate((font) => window.shellbellFont(font), FONT);
  await expect.poll(ready).toMatchObject({ font: true });
});

test("ignores the app's font if it finishes loading after the page fell back", async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    window.__terminalEvents = [];
    window.ReactNativeWebView = {
      postMessage: (text) => window.__terminalEvents.push(JSON.parse(text)),
    };
    // A slow device: the font arrives in time but takes six seconds to load.
    const load = FontFace.prototype.load;
    FontFace.prototype.load = function (this: FontFace) {
      return new Promise((resolve) => setTimeout(() => resolve(load.call(this)), 6000));
    } as typeof load;
  });
  await page.goto("/");
  await page.evaluate((font) => window.shellbellFont(font), FONT);
  await page.clock.runFor(4100);
  await expect
    .poll(() => page.evaluate(() => window.__terminalEvents.some((e) => e.type === "ready")))
    .toBe(true);
  // The load finishes after the terminal was laid out in the fallback; it must not switch.
  await page.clock.runFor(3000);
  const added = await page.evaluate(() =>
    [...(document.fonts as unknown as Set<FontFace>)].some(
      (face) => face.family === "ShellbellMono",
    ),
  );
  expect(added).toBe(false);
});

test("shows the terminal in a fallback font if the app has none to send", async ({ page }) => {
  await page.addInitScript(() => {
    window.__terminalEvents = [];
    window.ReactNativeWebView = {
      postMessage: (text) => window.__terminalEvents.push(JSON.parse(text)),
    };
  });
  await page.goto("/");
  await page.evaluate(() => window.shellbellFont(null));
  await expect
    .poll(() =>
      page.evaluate(() => window.__terminalEvents.some((event) => event.type === "ready")),
    )
    .toBe(true);
});
async function frame(page: Page, patch: Partial<TerminalFrame>) {
  const state = await page.evaluate(() => ({
    document: window.__terminalEvents.find((event) => event.type === "ready")!.document,
    revision:
      (window.__terminalEvents.filter((event) => event.type === "ack").at(-1)?.revision ?? 0) + 1,
  }));
  await page.evaluate((value) => window.shellbellReceive(value), {
    cols: 80,
    liveRows: 3,
    fontSize: 14,
    fitWidth: true,
    cursor: { key: "live:0", x: 3, accent: "#10B981", blinking: false },
    upsert: [],
    inputReady: true,
    ...patch,
    ...state,
  });
  await expect
    .poll(() =>
      page.evaluate(
        (revision) =>
          window.__terminalEvents.some(
            (event) => event.type === "ack" && event.revision === revision,
          ),
        state.revision,
      ),
    )
    .toBe(true);
}
async function touchDriver(page: Page, browserName: string) {
  const cdp = browserName === "chromium" ? await page.context().newCDPSession(page) : null;
  return {
    async send(type: "touchStart" | "touchMove" | "touchEnd", x: number, y: number) {
      if (cdp)
        await cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1 }],
        });
      else
        await page.evaluate(
          ({ type, x, y }) => {
            const event = new Event(type.toLowerCase(), { bubbles: true, cancelable: true });
            Object.defineProperty(event, "touches", {
              value: type === "touchEnd" ? [] : [{ identifier: 1, clientX: x, clientY: y }],
            });
            document.querySelector(".xterm-screen")!.dispatchEvent(event);
          },
          { type, x, y },
        );
    },
    async dispose() {
      await cdp?.detach();
    },
  };
}

async function command(page: Page, value: TerminalCommand) {
  await page.evaluate(
    (command) =>
      window.shellbellCommand({
        ...command,
        document: window.__terminalEvents.find((event) => event.type === "ready")!.document,
      }),
    value,
  );
}
const historical = Array.from({ length: 1000 }, (_, index) => ({
  key: `history:${index}`,
  history: true,
  absoluteRow: index,
  line: {
    r: [{ t: `row-${String(index).padStart(5, "0")} 漢字 é 👩‍💻 <literal>`, fg: index % 16 }],
  },
}));
const live = (text = "live prompt") =>
  [0, 1, 2].map((index) => ({
    key: `live:${index}`,
    history: false,
    liveRow: index,
    absoluteRow: 1000 + index,
    line: { r: [{ t: index === 0 ? text : "" }] },
  }));

for (const renderer of ["normal", "dom"] as const) {
  test(`${renderer}: smaller host grids stay framed and top-aligned as their last row changes`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 700, height: 800 });
    await open(page, renderer === "dom");
    const rows = Array.from({ length: 24 }, (_, index) => ({
      key: `small:${index}`,
      history: false,
      liveRow: index,
      line: { r: [{ t: index === 0 ? "prompt" : "" }] },
    }));
    await frame(page, {
      cols: 40,
      liveRows: 24,
      fitWidth: false,
      order: rows.map((row) => row.key),
      upsert: rows,
      cursor: null,
    });
    await page.evaluate(() => document.fonts.ready);
    const screen = page.locator(".xterm-screen");
    const original = (await screen.boundingBox())!;
    for (const text of ["footer", "", "footer again"]) {
      await frame(page, {
        cols: 40,
        liveRows: 24,
        fitWidth: false,
        cursor: null,
        upsert: [{ ...rows[23]!, line: { r: [{ t: text }] } }],
      });
      expect((await screen.boundingBox())!.y).toBe(original.y);
    }
    for (const height of [500, 800]) {
      await page.setViewportSize({ width: 700, height });
      await expect.poll(async () => (await screen.boundingBox())!.y).toBe(0);
      const surface = (await page.locator("#terminal").boundingBox())!;
      expect(surface.width).toBeLessThan(700);
      expect(Math.abs(surface.x - (700 - surface.width) / 2)).toBeLessThan(1);
      await expect(page.locator("#terminal")).toHaveClass(/framed/);
      const scrollbar = (await page.locator(".scrollbar.vertical").boundingBox())!;
      const grid = (await screen.boundingBox())!;
      expect(scrollbar.x).toBeGreaterThanOrEqual(grid.x + grid.width - 1);
    }
  });

  test(`${renderer}: wheel scrolling works in both frame gutters and the grid`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 700, height: 800 });
    await open(page, renderer === "dom");
    const rows = [...historical.slice(0, 100), ...live()];
    await frame(page, {
      cols: 40,
      liveRows: 24,
      fitWidth: false,
      cursor: null,
      order: rows.map((row) => row.key),
      upsert: rows,
    });
    const screen = (await page.locator(".xterm-screen").boundingBox())!;
    const top = () =>
      page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.topKey,
      );
    for (const x of [1, 699, screen.x + screen.width / 2]) {
      await page.mouse.move(x, screen.y + 100);
      await page.mouse.wheel(0, -500);
      await expect.poll(top, { message: `wheel at x=${x}` }).toMatch(/^history:/);
      await page.mouse.wheel(0, 10000);
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)
                ?.following,
          ),
        )
        .toBe(true);
    }
  });

  test(`${renderer}: horizontal wheel gestures below a wide short grid pan the outer viewport`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 640 });
    await open(page, renderer === "dom");
    const rows = live();
    await frame(page, {
      cols: 80,
      liveRows: 3,
      fitWidth: false,
      cursor: null,
      order: rows.map((row) => row.key),
      upsert: rows,
    });
    await expect
      .poll(() =>
        page.locator("#container").evaluate((element) => element.scrollWidth > element.clientWidth),
      )
      .toBe(true);
    await page.mouse.move(100, 500);
    await page.mouse.wheel(500, 0);
    await expect
      .poll(() => page.locator("#container").evaluate((element) => element.scrollLeft))
      .toBeGreaterThan(0);
  });

  test(`${renderer}: centered grids preserve mouse cells and ignore empty gutters`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 700, height: 800 });
    await open(page, renderer === "dom");
    const rows = live("centered prompt");
    await frame(page, {
      cols: 40,
      fitWidth: false,
      mouse: true,
      upsert: rows,
      order: rows.map((row) => row.key),
    });
    const screen = (await page.locator(".xterm-screen").boundingBox())!;
    expect(screen.x).toBeGreaterThan(0);
    await page.mouse.click(screen.x + (screen.width * 5.5) / 40, screen.y + screen.height / 6);
    expect(
      await page.evaluate(() => window.__terminalEvents.filter((event) => event.type === "mouse")),
    ).toMatchObject([{ column: 5, row: 0, key: "live:0", button: "left" }]);
    await page.mouse.click(screen.x / 2, screen.y + screen.height / 6);
    await page.mouse.click(699, screen.y + screen.height / 6);
    expect(
      await page.evaluate(() => window.__terminalEvents.filter((event) => event.type === "mouse")),
    ).toHaveLength(1);
    await command(page, { type: "select-all" });
    await command(page, { type: "copy", format: "text", request: "centered-copy" });
    expect(
      await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "copy").at(-1)?.text,
      ),
    ).toContain("centered prompt");
  });

  test(`${renderer}: reports the phone grid at the intended font before fitting a remote screen`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const rows = live();
    await frame(page, {
      cols: 160,
      fontSize: 14,
      fitWidth: true,
      upsert: rows,
      order: rows.map((row) => row.key),
    });
    await page.evaluate(() => document.fonts.ready);
    const measured = () =>
      page.evaluate(() =>
        window.__terminalEvents.filter((event) => event.type === "viewport-grid").at(-1),
      );
    await expect.poll(async () => (await measured())?.fontSize).toBe(14);
    const fitted = (await measured())!;
    expect(fitted.cols).toBeGreaterThan(35);
    expect(fitted.cols).toBeLessThan(60);
    expect(fitted.rows).toBeGreaterThan(24);
    expect(fitted.width).toBe(390);
    expect(fitted.height).toBe(640);
    const reports = await page.evaluate(
      () => window.__terminalEvents.filter((event) => event.type === "viewport-grid").length,
    );
    await frame(page, { cols: 80, fontSize: 14, fitWidth: false });
    const unfitted = (await measured())!;
    expect(unfitted.cols).toBe(fitted.cols);
    expect(unfitted.rows).toBe(fitted.rows);
    expect(
      await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "viewport-grid").length,
      ),
    ).toBe(reports);
    await frame(page, { fontSize: 20, fitWidth: true });
    const larger = (await measured())!;
    expect(larger.fontSize).toBe(20);
    expect(larger.cols).toBeLessThan(fitted.cols!);
    expect(larger.rows).toBeLessThan(fitted.rows!);
  });

  test(`${renderer}: the initial history anchor survives automatic sizing`, async ({ page }) => {
    await open(page, renderer === "dom");
    const rows = [...historical, ...live()];
    await frame(page, {
      order: rows.map((row) => row.key),
      upsert: rows,
      initialAnchor: "history:500",
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.topKey,
        ),
      )
      .toBe("history:500");
  });

  test(`${renderer}: paints a frame sent before the session reports its screen size`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { liveRows: 0, cursor: null, order: [], upsert: [] });
    const rows = live();
    await frame(page, { order: rows.map((row) => row.key), upsert: rows });
    expect(
      await page.evaluate(() => window.__terminalEvents.some((event) => event.type === "error")),
    ).toBe(false);
  });

  test(`${renderer}: automatic font sizing stays stable across unchanged geometry`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const rows = live();
    await frame(page, { order: rows.map((row) => row.key), upsert: rows });
    await page.evaluate(() => document.fonts.ready);
    const widths: number[] = [];
    for (let index = 0; index < 6; index++) {
      await frame(page, { upsert: [{ ...rows[0]!, line: { r: [{ t: `live ${index}` }] } }] });
      widths.push(
        await page.evaluate(
          () =>
            new Promise<number>((resolve) => {
              requestAnimationFrame(() =>
                resolve(document.querySelector(".xterm-screen")!.getBoundingClientRect().width),
              );
            }),
        ),
      );
    }
    expect(new Set(widths).size, `Grid widths across identical settings: ${widths}`).toBe(1);
  });

  test(`${renderer}: a flick survives lift-off jitter and stops on Jump to live`, async ({
    page,
  }) => {
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await open(page, renderer === "dom");
    const rows = [...historical, ...live()];
    await frame(page, {
      order: rows.map((row) => row.key),
      upsert: rows,
      initialAnchor: "history:500",
    });
    // A fixed later instant cannot expire during a separate browser roundtrip.
    await page.clock.pauseAt(new Date("2026-01-01T01:00:00Z"));
    const touch = async (type: string, y: number) => {
      await page.evaluate(
        ({ type, y }) => {
          const event = new Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(event, "touches", {
            value: type === "touchend" ? [] : [{ identifier: 1, clientX: 100, clientY: y }],
          });
          document.querySelector("#container")!.dispatchEvent(event);
        },
        { type, y },
      );
    };
    const top = () =>
      page.evaluate(() =>
        Number(
          window.__terminalEvents
            .filter((event) => event.type === "viewport")
            .at(-1)!
            .topKey!.split(":")[1],
        ),
      );
    await touch("touchstart", 100);
    for (const y of [150, 200, 250, 300, 300]) {
      await page.clock.runFor(16);
      await touch("touchmove", y);
    }
    await touch("touchend", 300);
    const released = await top();
    await page.clock.runFor(700);
    expect(released - (await top())).toBeGreaterThan(30);
    await page.evaluate(() => window.shellbellJumpToLive());
    await page.clock.runFor(1_500);
    expect(
      await page.evaluate(
        () =>
          window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)!.following,
      ),
    ).toBe(true);
    expect(
      await page.evaluate(() =>
        window.__terminalEvents.filter((event) => event.type === "input" || event.type === "paste"),
      ),
    ).toHaveLength(0);
  });

  test(`${renderer}: phone swipes scroll xterm history without typing or hijacking selection`, async ({
    page,
    browserName,
  }) => {
    await open(page, renderer === "dom");
    const liveRows = Array.from({ length: 24 }, (_, index) => ({
      key: `live:${index}`,
      history: false,
      liveRow: index,
      line: { r: [{ t: `live ${index}` }] },
    }));
    const rows = [...historical, ...liveRows];
    await frame(page, {
      order: rows.map((row) => row.key),
      upsert: rows,
      liveRows: 24,
      initialAnchor: "history:500",
    });
    const screen = (await page.locator(".xterm-screen").boundingBox())!;
    const x = screen.x + screen.width / 2;
    const y = screen.y + 30;
    const driver = await touchDriver(page, browserName);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", offset: number) =>
      driver.send(type, x, y + offset);
    try {
      await touch("touchStart", 0);
      await touch("touchMove", 20);
      await page.evaluate(
        ({ x, y }) => {
          window.shellbellReceive({
            document: window.__terminalEvents.find((event) => event.type === "ready")!.document,
            revision: 2,
            cols: 80,
            liveRows: 24,
            fontSize: 14,
            fitWidth: true,
            inputReady: true,
            cursor: null,
            upsert: [
              {
                key: "live:0",
                history: false,
                liveRow: 0,
                line: { r: [{ t: "updated during swipe" }] },
              },
            ],
          });
          // Force the reachable overlap while xterm's asynchronous write is pending.
          const event = new Event("touchmove", { bubbles: true, cancelable: true });
          Object.defineProperty(event, "touches", {
            value: [{ identifier: 1, clientX: x, clientY: y + 50 }],
          });
          document.querySelector(".xterm-screen")!.dispatchEvent(event);
        },
        { x, y },
      );
      await expect
        .poll(() =>
          page.evaluate(
            () => window.__terminalEvents.filter((event) => event.type === "ack").at(-1)?.revision,
          ),
        )
        .toBe(2);
      const retained = await page.evaluate(() =>
        Number(
          window.__terminalEvents
            .filter((event) => event.type === "viewport")
            .at(-1)!
            .topKey!.split(":")[1],
        ),
      );
      await touch("touchMove", 180);
      await expect
        .poll(() =>
          page.evaluate(() =>
            Number(
              window.__terminalEvents
                .filter((event) => event.type === "viewport")
                .at(-1)!
                .topKey!.split(":")[1],
            ),
          ),
        )
        .toBeLessThan(retained);
      await touch("touchEnd", 180);
      await command(page, { type: "select", enabled: true });
      const before = await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)!.topKey,
      );
      await touch("touchStart", 0);
      await touch("touchMove", 180);
      await touch("touchEnd", 180);
      expect(
        await page.evaluate(
          () => window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)!.topKey,
        ),
      ).toBe(before);
      expect(
        await page.evaluate(() =>
          window.__terminalEvents.filter(
            (event) => event.type === "input" || event.type === "mouse",
          ),
        ),
      ).toHaveLength(0);
    } finally {
      await driver.dispose();
    }
  });
  test(`${renderer}: phone history scrolling survives zooming in and out`, async ({
    page,
    browserName,
  }) => {
    await open(page, renderer === "dom");
    const rows = [
      ...historical,
      ...Array.from({ length: 24 }, (_, index) => ({
        key: `live:${index}`,
        history: false,
        liveRow: index,
        line: { r: [{ t: index === 0 ? "prompt" : "" }] },
      })),
    ];
    await frame(page, {
      order: rows.map((row) => row.key),
      upsert: rows,
      initialAnchor: "history:500",
      liveRows: 24,
      fitWidth: false,
    });
    const top = () =>
      page.evaluate(() =>
        Number(
          window.__terminalEvents
            .filter((event) => event.type === "viewport")
            .at(-1)!
            .topKey!.split(":")[1],
        ),
      );
    const driver = await touchDriver(page, browserName);
    const touch = async (type: "touchStart" | "touchMove" | "touchEnd", y: number) => {
      if (browserName === "chromium") {
        await driver.send(type, 150, y);
      } else {
        await page.evaluate(
          ({ type, y }) => {
            const event = new Event(type.toLowerCase(), { bubbles: true, cancelable: true });
            Object.defineProperty(event, "touches", {
              value: type === "touchEnd" ? [] : [{ identifier: 1, clientX: 150, clientY: y }],
            });
            document.elementFromPoint(150, y)!.dispatchEvent(event);
          },
          { type, y },
        );
      }
    };
    try {
      for (const fontSize of [22, 8, 16]) {
        await frame(page, { fontSize, fitWidth: false, liveRows: 24 });
        if (fontSize === 8) {
          expect(await page.evaluate(() => document.elementFromPoint(150, 400)?.id)).toBe(
            "container",
          );
        }
        await touch("touchStart", 400);
        const before = await top();
        await touch("touchMove", 500);
        await expect
          .poll(top, { message: `font ${fontSize}: scroll toward older history` })
          .toBeLessThan(before);
        await touch("touchEnd", 500);
        await touch("touchStart", 500);
        const older = await top();
        await touch("touchMove", 400);
        await expect
          .poll(top, { message: `font ${fontSize}: scroll toward live output` })
          .toBeGreaterThan(older);
        await touch("touchEnd", 400);
      }
    } finally {
      await driver.dispose();
    }
  });

  test(`${renderer}: phone gestures pan a large live grid before entering history`, async ({
    page,
    browserName,
  }) => {
    await open(page, renderer === "dom");
    const liveRows = Array.from({ length: 80 }, (_, index) => ({
      key: `live:${index}`,
      history: false,
      liveRow: index,
      line: { r: [{ t: `live ${index}` }] },
    }));
    const rows = [...historical, ...liveRows];
    await frame(page, {
      order: rows.map((row) => row.key),
      upsert: rows,
      liveRows: 80,
      fitWidth: false,
    });
    const driver = await touchDriver(page, browserName);
    try {
      const before = await page.locator("#container").evaluate((element) => element.scrollTop);
      await driver.send("touchStart", 100, 100);
      await driver.send("touchMove", 100, 350);
      const after = await page.locator("#container").evaluate((element) => element.scrollTop);
      expect(after).toBeLessThan(before);
      expect(after).toBeGreaterThan(0);
      expect(
        await page.evaluate(
          () => window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)!.topKey,
        ),
      ).toMatch(/^live:/);
      await driver.send("touchEnd", 100, 350);
      for (let index = 0; index < 2; index++) {
        await driver.send("touchStart", 100, 100);
        await driver.send("touchMove", 100, 550);
        await driver.send("touchEnd", 100, 550);
      }
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)!.topKey,
          ),
        )
        .toMatch(/^history:/);
      await driver.send("touchStart", 300, 200);
      const top = await page.locator("#container").evaluate((element) => element.scrollTop);
      const anchor = await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)!.topKey,
      );
      await driver.send("touchMove", 100, 200);
      await driver.send("touchEnd", 100, 200);
      if (browserName === "chromium")
        await expect
          .poll(() => page.locator("#container").evaluate((element) => element.scrollLeft))
          .toBeGreaterThan(0);
      expect(await page.locator("#container").evaluate((element) => element.scrollTop)).toBe(top);
      expect(
        await page.evaluate(
          () => window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)!.topKey,
        ),
      ).toBe(anchor);
    } finally {
      await driver.dispose();
    }
  });
  test(`${renderer}: history paging survives a live frame during scrollbar drag`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const liveRows = Array.from({ length: 24 }, (_, index) => ({
      key: `live:${index}`,
      liveRow: index,
      history: false,
      line: { r: [{ t: `live ${index}` }] },
    }));
    const rows = [...historical, ...liveRows];
    await frame(page, {
      order: rows.map((row) => row.key),
      upsert: rows,
      liveRows: 24,
      initialAnchor: "history:500",
      fitWidth: true,
    });
    const slider = page.locator(".xterm-scrollable-element > .scrollbar.vertical > .slider");
    await page.locator("#container").evaluate((element) => {
      element.scrollLeft = element.scrollWidth - element.clientWidth;
    });
    const handle = (await slider.boundingBox())!;
    const screen = (await page.locator(".xterm-screen").boundingBox())!;
    // Fractional font metrics can leave part of a wide grid's handle outside the phone viewport.
    // Grab its visible portion rather than sending a pointer event outside the browser.
    const visibleRight = Math.min(handle.x + handle.width, page.viewportSize()!.width);
    expect(visibleRight).toBeGreaterThan(handle.x);
    const grabX = (handle.x + visibleRight) / 2;
    await page.mouse.move(grabX, handle.y + handle.height / 2);
    await page.mouse.down();
    await expect(slider).toHaveClass(/\bactive\b/);
    await frame(page, {
      upsert: [{ ...liveRows[0]!, line: { r: [{ t: "updated while dragging" }] } }],
      liveRows: 24,
      fitWidth: true,
    });
    expect(
      await page.evaluate(() => window.__terminalEvents.filter((event) => event.type === "older")),
    ).toHaveLength(0);
    await page.mouse.move(grabX, screen.y + 1);
    await page.mouse.up();
    await expect
      .poll(() =>
        page.evaluate(
          () => window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.topKey,
        ),
      )
      .toBe("history:0");
    await expect
      .poll(() =>
        page.evaluate(
          () => window.__terminalEvents.filter((event) => event.type === "older").length,
        ),
      )
      .toBe(1);
  });
  for (const change of ["prepend", "evict"] as const) {
    test(`${renderer}: a held selection drag follows retained rows after history ${change}`, async ({
      page,
    }) => {
      await open(page, renderer === "dom");
      const historyRows = Array.from({ length: 50 }, (_, index) => ({
        key: `h:${index}`,
        history: true,
        absoluteRow: index + 100,
        line: { r: [{ t: `history-${index}:`.padEnd(80, String(index % 10)) }] },
      }));
      const liveRows = live();
      const rows = [...historyRows, ...liveRows];
      await frame(page, {
        order: rows.map((row) => row.key),
        upsert: rows,
        initialAnchor: "h:20",
        fitWidth: false,
      });
      await command(page, {
        type: "search",
        text: "history-20:",
        direction: "next",
        caseSensitive: false,
        wholeWord: false,
        regex: false,
      });
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.topKey,
          ),
        )
        .toMatch(/^h:(19|20)$/);
      const top = await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)!.topKey!,
      );
      const relativeRow = 20 - historyRows.findIndex((row) => row.key === top);
      await command(page, { type: "select", enabled: true });
      const screen = (await page.locator(".xterm-screen").boundingBox())!;
      await page.locator("#terminal").dispatchEvent("pointerdown", {
        pointerType: "touch",
        clientX: screen.x + 2,
        clientY: screen.y + (screen.height * (relativeRow + 0.5)) / 3,
      });
      await command(page, { type: "copy", format: "text", request: "before-drag" });
      expect(
        await page.evaluate(
          () => window.__terminalEvents.filter((event) => event.type === "copy").at(-1)?.text,
        ),
      ).toBe(historyRows[20]!.line.r[0]!.t);
      const handle = (await page
        .getByRole("button", { name: "End of terminal selection" })
        .boundingBox())!;
      const pointer = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
      await page.mouse.move(pointer.x, pointer.y);
      await page.mouse.down();
      const older = Array.from({ length: 10 }, (_, index) => ({
        key: `older:${index}`,
        history: true,
        absoluteRow: index + 90,
        line: { r: [{ t: `older-${index}:`.padEnd(80, "o") }] },
      }));
      const retained =
        change === "prepend" ? [...older, ...rows] : [...historyRows.slice(10), ...liveRows];
      await frame(page, {
        order: retained.map((row) => row.key),
        upsert: change === "prepend" ? older : [],
        fitWidth: false,
      });
      await page.mouse.move(pointer.x - (8 * screen.width) / 80, pointer.y);
      await page.mouse.up();
      await command(page, { type: "copy", format: "text", request: "after-shift" });
      expect(
        await page.evaluate(
          () => window.__terminalEvents.filter((event) => event.type === "copy").at(-1)?.text,
        ),
      ).toBe(historyRows[20]!.line.r[0]!.t.slice(0, 72));
    });
  }

  test(`${renderer}: programmatic search does not request older history after an earlier tap`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const rows = [...historical, ...live()];
    await frame(page, { order: rows.map((row) => row.key), upsert: rows });
    const screen = (await page.locator(".xterm-screen").boundingBox())!;
    await page.mouse.click(screen.x + 5, screen.y + screen.height / 6);
    await command(page, {
      type: "search",
      text: "row-00000",
      direction: "next",
      caseSensitive: false,
      wholeWord: false,
      regex: false,
    });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            window.__terminalEvents.filter((event) => event.type === "search-result").at(-1)
              ?.resultCount,
        ),
      )
      .toBe(1);
    expect(
      await page.evaluate(() => window.__terminalEvents.filter((event) => event.type === "older")),
    ).toHaveLength(0);
  });

  test(`${renderer}: touch selection handles stay reachable at both viewport edges`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const selectedText = "0123456789".repeat(8);
    const nextText = "next!repeat".repeat(8).slice(0, 80);
    const rows = Array.from({ length: 24 }, (_, index) => ({
      key: `live:${index}`,
      history: false,
      liveRow: index,
      absoluteRow: index,
      line: { r: [{ t: index === 2 ? selectedText : index === 3 ? nextText : "" }] },
    }));
    await frame(page, {
      order: rows.map((row) => row.key),
      upsert: rows,
      liveRows: 24,
      fontSize: 16,
    });
    await command(page, { type: "select", enabled: true });
    const screen = (await page.locator(".xterm-screen").boundingBox())!;
    await page.locator("#terminal").dispatchEvent("pointerdown", {
      pointerType: "touch",
      clientX: screen.x + 2,
      clientY: screen.y + (screen.height * 2.5) / 24,
    });
    await expect(page.locator(".selection-handle:not([hidden])")).toHaveCount(2);
    const viewport = (await page.locator("#container").boundingBox())!;
    for (const handle of await page.locator(".selection-handle:not([hidden])").all()) {
      const box = (await handle.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x).toBeGreaterThanOrEqual(viewport.x);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.x + viewport.width);
      expect(box.y).toBeGreaterThanOrEqual(viewport.y);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.y + viewport.height);
    }
    const start = (await page
      .getByRole("button", { name: "Start of terminal selection" })
      .boundingBox())!;
    const pointer = { x: start.x + start.width / 2, y: start.y + start.height / 2 };
    const cell = { width: screen.width / 80, height: screen.height / 24 };
    await page.mouse.move(pointer.x, pointer.y);
    await page.mouse.down();
    await page.mouse.move(pointer.x + 5 * cell.width, pointer.y);
    await command(page, { type: "copy", format: "text", request: "edge-drag" });
    expect(
      await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "copy").at(-1)?.text,
      ),
    ).toBe(selectedText.slice(5));
    // Crossing the other endpoint keeps the original fixed endpoint throughout the gesture.
    await page.mouse.move(pointer.x + 7 * cell.width, pointer.y + cell.height);
    await command(page, { type: "copy", format: "text", request: "crossed" });
    expect(
      await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "copy").at(-1)?.text,
      ),
    ).toBe(nextText.slice(0, 7));
    await page.mouse.move(pointer.x + 9 * cell.width, pointer.y + cell.height);
    await command(page, { type: "copy", format: "text", request: "crossed-again" });
    expect(
      await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "copy").at(-1)?.text,
      ),
    ).toBe(nextText.slice(0, 9));
    await page.mouse.up();
  });

  test(`${renderer}: copy and search retain soft wraps across the history/live boundary`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const history = {
      key: "wrapped-history",
      history: true,
      absoluteRow: 0,
      line: { r: [{ t: "abcde" }], w: true },
    };
    const current = {
      key: "wrapped-live",
      history: false,
      liveRow: 0,
      absoluteRow: 1,
      line: { r: [{ t: "fgh" }] },
    };
    await frame(page, {
      cols: 5,
      liveRows: 2,
      fitWidth: false,
      order: [history.key, current.key],
      upsert: [history, current],
      cursor: null,
    });
    await frame(page, {
      cols: 5,
      liveRows: 2,
      fitWidth: false,
      upsert: [{ ...current, line: { r: [{ t: "xyz" }] } }],
      cursor: null,
    });
    await command(page, {
      type: "search",
      text: "abcdexyz",
      direction: "next",
      caseSensitive: false,
      wholeWord: false,
      regex: false,
    });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            window.__terminalEvents.filter((event) => event.type === "search-result").at(-1)
              ?.resultCount,
        ),
      )
      .toBe(1);
    await command(page, { type: "copy", format: "text", request: "wrapped" });
    expect(
      await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "copy").at(-1)?.text,
      ),
    ).toBe("abcdexyz");
  });

  test(`${renderer}: search and select the real retained scrollback, including off-screen history`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const rows = [...historical, ...live()];
    await frame(page, { order: rows.map((row) => row.key), upsert: rows });
    await command(page, {
      type: "search",
      text: "row-00000",
      direction: "next",
      caseSensitive: true,
      wholeWord: false,
      regex: false,
    });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            window.__terminalEvents.filter((event) => event.type === "search-result").at(-1)
              ?.resultCount,
        ),
      )
      .toBe(1);
    await command(page, { type: "copy", format: "text", request: "first" });
    expect(
      await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "copy").at(-1)?.text,
      ),
    ).toBe("row-00000");
    await frame(page, { upsert: live("changed live prompt") });
    await command(page, { type: "copy", format: "text", request: "second" });
    expect(
      await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "copy").at(-1)?.text,
      ),
    ).toBe("row-00000");
    await command(page, { type: "clear-search" });
    await command(page, { type: "select-all" });
    await command(page, { type: "copy", format: "html", request: "all" });
    // Copying the whole buffer can finish after the command returns; read this request's answer.
    const ownCopy = () =>
      page.evaluate(() =>
        window.__terminalEvents.find((event) => event.type === "copy" && event.request === "all"),
      );
    await expect.poll(async () => (await ownCopy()) !== undefined).toBe(true);
    const copied = (await ownCopy())!;
    expect(copied.text).toContain("row-00000");
    expect(copied.text).toContain("row-00999");
    expect(copied.text).toContain("changed live prompt");
    const parsed = await page.evaluate((html) => {
      const doc = new DOMParser().parseFromString(html!, "text/html");
      return {
        text: doc.body.textContent,
        executableTags: doc.querySelectorAll("literal,script").length,
      };
    }, copied.html);
    expect(parsed.text).toContain("<literal>");
    expect(parsed.executableTags).toBe(0);
  });
  test(`${renderer}: tapping the terminal never opens the phone keyboard`, async ({ page }) => {
    await open(page, renderer === "dom");
    const rows = live();
    await frame(page, { order: rows.map((row) => row.key), upsert: rows });
    const focused = () =>
      page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea"));
    await page.locator(".xterm-screen").click();
    expect(await focused()).toBe(false);
    // Even a focus request only reaches xterm with a hardware keyboard attached.
    await command(page, { type: "focus" });
    expect(await focused()).toBe(false);
    await page.keyboard.type("autocorrected words");
    expect(
      await page.evaluate(() => window.__terminalEvents.filter((event) => event.type === "input")),
    ).toHaveLength(0);
    await frame(page, { hardwareKeyboard: true });
    await command(page, { type: "focus" });
    expect(await focused()).toBe(true);
  });
  test(`${renderer}: xterm handles hardware keys and stops input while paused`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const rows = live();
    await frame(page, { order: rows.map((row) => row.key), upsert: rows, hardwareKeyboard: true });
    await command(page, { type: "focus" });
    await page.locator(".xterm-helper-textarea").press("Shift+ArrowLeft");
    await page.locator(".xterm-helper-textarea").press("Control+c");
    const inputs = await page.evaluate(() =>
      window.__terminalEvents.filter((event) => event.type === "input").map((event) => event.data),
    );
    expect(inputs).toContain("\x1b[1;2D");
    expect(inputs).toContain("\x03");
    await frame(page, { inputReady: false });
    await page.locator(".xterm-helper-textarea").press("ArrowLeft");
    expect(
      await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "input").length,
      ),
    ).toBe(inputs.length);
  });
  test(`${renderer}: a physical keyboard types again after a pause or a selection`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const typing = () =>
      page.evaluate(() => document.activeElement?.className.includes("xterm-helper-textarea"));
    for (const raw of [false, true]) {
      const rows = live();
      const state = raw
        ? { vt: true, order: [], upsert: [], cursor: null }
        : { order: rows.map((row) => row.key), upsert: rows };
      const keys = { ...state, hardwareKeyboard: true };
      await frame(page, { ...keys, inputReady: false });
      expect(await typing()).toBe(false);
      await frame(page, keys);
      expect(await typing()).toBe(true);
      await command(page, { type: "select", enabled: true });
      expect(await typing()).toBe(false);
      await command(page, { type: "select", enabled: false });
      expect(await typing()).toBe(true);
      // Chat has the keyboard while it covers the terminal.
      await frame(page, { ...keys, inputReady: false, covered: true });
      await frame(page, { ...keys, covered: true });
      expect(await typing()).toBe(false);
      await frame(page, keys);
      expect(await typing()).toBe(true);
    }
  });
  test(`${renderer}: pasted commands use one input event with their submit key`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const rows = live();
    await frame(page, { order: rows.map((row) => row.key), upsert: rows });
    await command(page, { type: "paste", text: "first\nsecond", submit: true });
    const inputs = await page.evaluate(() =>
      window.__terminalEvents.filter((event) => event.type === "input").map((event) => event.data),
    );
    expect(inputs).toEqual(["first\rsecond\r"]);
  });
  test(`${renderer}: native paste stays one request and oversized input never sends Enter`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const rows = live();
    await frame(page, { order: rows.map((row) => row.key), upsert: rows, hostPaste: true });
    await command(page, { type: "paste", text: "first\nsecond", submit: true });
    expect(
      await page.evaluate(() => window.__terminalEvents.filter((event) => event.type === "paste")),
    ).toMatchObject([{ data: "first\rsecond", submit: true }]);
    await command(page, { type: "paste", text: "x".repeat(60_000), submit: true });
    expect(
      await page.evaluate(() => window.__terminalEvents.filter((event) => event.type === "input")),
    ).toHaveLength(0);
    expect(
      await page.evaluate(() => window.__terminalEvents.filter((event) => event.type === "paste")),
    ).toHaveLength(1);
    expect(
      await page.evaluate(() =>
        window.__terminalEvents.some((event) => event.type === "input-rejected"),
      ),
    ).toBe(true);
  });
  test(`${renderer}: a still long press starts selection on the pressed line; a moving one does not`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const rows = live();
    await frame(page, { order: rows.map((row) => row.key), upsert: rows });
    await page.clock.install();
    const screen = (await page.locator(".xterm-screen").boundingBox())!;
    const at = { clientX: screen.x + 2, clientY: screen.y + screen.height / 6 };
    const press = (type: string, init: object = {}) =>
      page
        .locator("#terminal")
        .dispatchEvent(type, { pointerType: "touch", pointerId: 7, ...at, ...init });
    const starts = () =>
      page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "select-start").length,
      );
    // A finger that travels is a scroll, and a quick tap is a tap.
    await press("pointerdown");
    await press("pointermove", { clientY: at.clientY + 30 });
    await page.clock.runFor(1_000);
    await press("pointerup");
    await press("pointerdown");
    await page.clock.runFor(200);
    await press("pointerup");
    await page.clock.runFor(1_000);
    expect(await starts()).toBe(0);
    await expect(page.locator(".selection-handle:not([hidden])")).toHaveCount(0);
    // A held, still finger turns selection on and selects that line.
    await press("pointerdown");
    await page.clock.runFor(500);
    expect(await starts()).toBe(1);
    await press("pointerup");
    await expect(page.locator(".selection-handle:not([hidden])")).toHaveCount(2);
    await command(page, { type: "copy", format: "text", request: "held" });
    expect(
      await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "copy").at(-1)?.text,
      ),
    ).toBe("live prompt");
    // While selecting, another hold adjusts the selection rather than starting again.
    await press("pointerdown");
    await page.clock.runFor(1_000);
    await press("pointerup");
    expect(await starts()).toBe(1);
  });

  test(`${renderer}: touch selection uses xterm's buffer and survives unrelated live updates`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    const rows = live();
    await frame(page, { order: rows.map((row) => row.key), upsert: rows });
    await command(page, { type: "select", enabled: true });
    const screen = await page.locator(".xterm-screen").boundingBox();
    await page.locator("#terminal").dispatchEvent("pointerdown", {
      pointerType: "touch",
      clientX: screen!.x + 2,
      clientY: screen!.y + screen!.height / 6,
    });
    await command(page, { type: "copy", format: "text", request: "touch" });
    expect(
      await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "copy").at(-1)?.text,
      ),
    ).toBe("live prompt");
    await expect(page.locator(".selection-handle:not([hidden])")).toHaveCount(2);
    await frame(page, { upsert: [{ ...rows[1]!, line: { r: [{ t: "unrelated change" }] } }] });
    await command(page, { type: "copy", format: "text", request: "stable" });
    expect(
      await page.evaluate(
        () => window.__terminalEvents.filter((event) => event.type === "copy").at(-1)?.text,
      ),
    ).toBe("live prompt");
    await frame(page, { upsert: [{ ...rows[0]!, line: { r: [{ t: "replaced content" }] } }] });
    await command(page, { type: "copy", format: "text", request: "stale" });
    expect(await page.evaluate(() => window.__terminalEvents.at(-1)?.type)).toBe("copy-empty");
  });
  test(`${renderer}: a short viewport keeps the live footer visible and respects a user's pan`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await page.setViewportSize({ width: 390, height: 250 });
    const rows = Array.from({ length: 24 }, (_, index) => ({
      key: `screen:${index}`,
      history: false,
      liveRow: index,
      absoluteRow: index,
      line: { r: [{ t: index === 23 ? "Footer status" : `line ${index}` }] },
    }));
    await frame(page, {
      order: rows.map((row) => row.key),
      upsert: rows,
      liveRows: 24,
      fontSize: 16,
      fitWidth: false,
    });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.querySelector(".xterm-screen")!.getBoundingClientRect().bottom -
            document.querySelector("#container")!.getBoundingClientRect().bottom,
        ),
      )
      .toBeLessThan(2);
    await page.evaluate(() => {
      document.querySelector("#container")!.scrollTop = 0;
    });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.following,
        ),
      )
      .toBe(false);
    await frame(page, { upsert: [{ ...rows[23]!, line: { r: [{ t: "Updated footer" }] } }] });
    expect(await page.evaluate(() => document.querySelector("#container")!.scrollTop)).toBe(0);
    await page.evaluate(() => window.shellbellJumpToLive());
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.following,
        ),
      )
      .toBe(true);
  });
}

for (const renderer of ["normal", "dom"] as const) {
  test(`${renderer}: xterm commits IME composition once and keeps ordinary prompts visible`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await page.setViewportSize({ width: 390, height: 180 });
    const rows = Array.from({ length: 24 }, (_, index) => ({
      key: `ime:${index}`,
      history: false,
      liveRow: index,
      line: { r: [{ t: index === 0 ? "prompt" : "" }] },
    }));
    await frame(page, {
      order: rows.map((row) => row.key),
      upsert: rows,
      liveRows: 24,
      fitWidth: false,
      cursor: { key: "ime:0", x: 6, accent: "#10B981", blinking: false },
      // xterm only takes input from a hardware keyboard; its IME still composes there.
      hardwareKeyboard: true,
    });
    expect(await page.evaluate(() => document.querySelector("#container")!.scrollTop)).toBe(0);
    await command(page, { type: "focus" });
    await page.evaluate(() => {
      const input = document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.value = "日";
      input.dispatchEvent(new CompositionEvent("compositionupdate", { data: "日", bubbles: true }));
      input.dispatchEvent(
        new InputEvent("input", {
          data: "日",
          inputType: "insertCompositionText",
          isComposing: true,
          bubbles: true,
        }),
      );
      input.value = "日本";
      input.dispatchEvent(
        new CompositionEvent("compositionupdate", { data: "日本", bubbles: true }),
      );
      input.dispatchEvent(new CompositionEvent("compositionend", { data: "日本", bubbles: true }));
    });
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.__terminalEvents
            .filter((event) => event.type === "input")
            .map((event) => event.data),
        ),
      )
      .toEqual(["日本"]);
  });
  test(`${renderer}: reports its screen less often under Chat, but a lone change at once`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, cursor: null, covered: true });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    const result = await page.evaluate(async (document) => {
      const statuses = () => window.__terminalEvents.filter((e) => e.type === "vt-status");
      const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
      let sequence = 0;
      const send = async (text: string, reset?: { cols: number; rows: number }) => {
        const n = ++sequence;
        window.shellbellVt({
          document,
          sequence: n,
          data: btoa(text),
          ...(reset ? { reset } : {}),
        });
        while (!window.__terminalEvents.some((e) => e.type === "vt-ack" && e.sequence === n))
          await pause(2);
      };
      await send("\x1b[2J\x1b[Hready ", { cols: 60, rows: 10 });
      await pause(600);
      const before = statuses().length;
      const started = performance.now();
      await send("question");
      while (statuses().length === before) await pause(2);
      const alone = performance.now() - started;
      await pause(400);
      const from = statuses().length;
      const streaming = performance.now();
      while (performance.now() - streaming < 1000) await send(".");
      const during = statuses().length - from;
      // On a line of its own: after enough dots the word would wrap and the cursor's line hold
      // only its last letter.
      await send("\r\nend");
      await pause(500);
      return { alone, during, last: statuses().at(-1)?.cursorLine };
    }, document);
    expect(result.alone).toBeLessThan(200);
    expect(result.during).toBeGreaterThanOrEqual(2);
    expect(result.during).toBeLessThanOrEqual(6);
    // The last state always arrives, however the output stopped.
    expect(result.last).toContain("end");
  });

  test(`${renderer}: a reply queued in raw mode is not typed after switching to snapshots`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, cursor: null, hardwareKeyboard: true });
    const rows = live();
    await page.evaluate(async () => {
      await window.shellbellVt({
        document: window.__terminalEvents.find((e) => e.type === "ready")!.document,
        sequence: 1,
        data: btoa("ready"),
        reset: { cols: 80, rows: 3 },
      });
    });
    await page.evaluate(
      ({ rows }) => {
        const ready = window.__terminalEvents.find((event) => event.type === "ready")!;
        const ack = window.__terminalEvents.filter((event) => event.type === "ack").at(-1)!;
        // A cursor-position query, then the switch back to snapshots before xterm parses it.
        window.shellbellVt({
          document: ready.document,
          sequence: 2,
          data: btoa(`${"x".repeat(200_000)}\x1b[6n`),
        });
        window.shellbellReceive({
          cols: 80,
          liveRows: 3,
          fontSize: 14,
          fitWidth: true,
          cursor: null,
          inputReady: true,
          order: rows.map((row) => row.key),
          upsert: rows,
          document: ready.document,
          revision: (ack.revision ?? 0) + 1,
        });
      },
      { rows },
    );
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.__terminalEvents.some((e) => e.type === "ack" && e.revision === 2),
        ),
      )
      .toBe(true);
    const inputs = await page.evaluate(() =>
      window.__terminalEvents.filter((e) => e.type === "input").map((e) => e.data),
    );
    expect(inputs).toEqual([]);
    expect(
      await page.evaluate(() =>
        window.__terminalEvents.some((e) => e.type === "vt-ack" && e.sequence === 2),
      ),
    ).toBe(false);
  });

  test(`${renderer}: raw mode keeps history after a snapshot that had none`, async ({ page }) => {
    // Only the DOM renderer has rows to read; history is the same for both.
    test.skip(renderer !== "dom", "the canvas renderer has no row text to read");
    await open(page, renderer === "dom");
    // A snapshot with no history shrinks xterm's scrollback to nothing.
    const rows = live();
    await frame(page, { order: rows.map((row) => row.key), upsert: rows });
    await frame(page, { vt: true, cursor: null, hardwareKeyboard: true });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\r\n");
    await page.evaluate((message) => window.shellbellVt(message), {
      document,
      sequence: 1,
      data: Buffer.from(lines, "utf8").toString("base64"),
      reset: { cols: 40, rows: 10 },
    });
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.__terminalEvents.some((e) => e.type === "vt-ack" && e.sequence === 1),
        ),
      )
      .toBe(true);
    // Scrolled to the top, the first line is still there.
    await page.locator(".xterm-screen").hover();
    await expect
      .poll(
        async () => {
          await page.mouse.wheel(0, -2000);
          return page.locator(".xterm-rows").innerText();
        },
        { timeout: 30_000 },
      )
      .toMatch(/^line 1\n/);
  });

  test(`${renderer}: raw output that rewrites a selected row drops the selection before Copy`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, cursor: null });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    const send = async (sequence: number, text: string, reset?: { cols: number; rows: number }) => {
      await page.evaluate((message) => window.shellbellVt(message), {
        document,
        sequence,
        data: Buffer.from(text, "utf8").toString("base64"),
        ...(reset ? { reset } : {}),
      });
      await expect
        .poll(() =>
          page.evaluate(
            (n) => window.__terminalEvents.some((e) => e.type === "vt-ack" && e.sequence === n),
            sequence,
          ),
        )
        .toBe(true);
    };
    const copied = async (request: string) => {
      await command(page, { type: "copy", format: "text", request });
      const reply = () =>
        page.evaluate(
          (id) =>
            window.__terminalEvents.find(
              (e) => "request" in e && e.request === id && e.type.startsWith("copy"),
            ),
          request,
        );
      await expect.poll(reply).toBeTruthy();
      const event = await reply();
      return event?.type === "copy" ? event.text : event?.type;
    };
    await send(1, "alpha\r\nother", { cols: 40, rows: 10 });
    await command(page, { type: "select", enabled: true });
    const screen = await page.locator(".xterm-screen").boundingBox();
    await page.locator("#terminal").dispatchEvent("pointerdown", {
      pointerType: "touch",
      clientX: screen!.x + 2,
      clientY: screen!.y + screen!.height / 20,
    });
    expect(await copied("selected")).toBe("alpha");
    // Output elsewhere leaves the selection alone.
    await send(2, "\x1b[2;1H\x1b[2Kchanged");
    expect(await copied("unrelated")).toBe("alpha");
    // A redraw of the selected row would otherwise copy text the user never selected.
    await send(3, "\x1b[1;1H\x1b[2Kbravo");
    expect(await copied("rewritten")).toBe("copy-empty");
    // Select All follows new output rather than being dropped by it.
    await command(page, { type: "select-all" });
    await send(4, "\x1b[3;1Hmore");
    expect(await copied("all")).toContain("more");
  });
  test(`${renderer}: a scrolling write keeps auto-follow in a tall host grid`, async ({ page }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, cols: 20, liveRows: 80, fitWidth: false, cursor: null });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    await page.evaluate((message) => window.shellbellVt(message), {
      document,
      sequence: 1,
      reset: { cols: 20, rows: 80 },
      data: Buffer.from("prompt").toString("base64"),
    });
    expect(await page.evaluate(() => window.document.getElementById("container")!.scrollTop)).toBe(
      0,
    );
    await page.evaluate((message) => window.shellbellVt(message), {
      document,
      sequence: 2,
      data: Buffer.from("\r\n".repeat(100) + "bottom").toString("base64"),
    });
    expect(
      await page.evaluate(() => window.document.getElementById("container")!.scrollTop),
    ).toBeGreaterThan(100);
    expect(
      await page.evaluate(
        () =>
          window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.following,
      ),
    ).toBe(true);
  });

  test(`${renderer}: search stays available while ordinary raw bytes are parsing`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, cursor: null });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    await page.evaluate((message) => window.shellbellVt(message), {
      document,
      sequence: 1,
      reset: { cols: 60, rows: 10 },
      data: Buffer.from(
        `searchable history\r\n${Array.from({ length: 150 }, (_, i) => `line ${i}`).join("\r\n")}`,
      ).toString("base64"),
    });
    await page.evaluate(
      async (message) => {
        const pending = window.shellbellVt(message);
        window.shellbellCommand({
          document: message.document,
          type: "search",
          text: "searchable history",
          direction: "next",
          caseSensitive: false,
          wholeWord: false,
          regex: false,
        });
        await pending;
      },
      { document, sequence: 2, data: Buffer.from("\x1b[0m".repeat(50000)).toString("base64") },
    );
    expect(
      await page.evaluate(
        () =>
          window.__terminalEvents.filter((event) => event.type === "search-result").at(-1)
            ?.resultCount,
      ),
    ).toBe(1);
    expect(
      await page.evaluate(
        () =>
          window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.following,
      ),
    ).toBe(false);
  });

  test(`${renderer}: native scrollbar reading wins during a pending raw write`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, cursor: null });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    await page.evaluate((message) => window.shellbellVt(message), {
      document,
      sequence: 1,
      reset: { cols: 60, rows: 10 },
      data: Buffer.from(Array.from({ length: 150 }, (_, i) => `line ${i}`).join("\r\n")).toString(
        "base64",
      ),
    });
    await expect
      .poll(() =>
        page.locator(".scrollbar.vertical").evaluate((bar) => bar.getBoundingClientRect().height),
      )
      .toBeGreaterThan(50);
    const following = await page.evaluate(
      async (message) => {
        const pending = window.shellbellVt(message);
        const bar = window.document.querySelector<HTMLElement>(".scrollbar.vertical")!;
        const rect = bar.getBoundingClientRect();
        const pointer = {
          pointerId: 1,
          pointerType: "mouse",
          button: 0,
          buttons: 1,
          bubbles: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + 5,
        };
        bar.dispatchEvent(new PointerEvent("pointerdown", pointer));
        bar.dispatchEvent(new PointerEvent("pointerup", { ...pointer, buttons: 0 }));
        const during = window.__terminalEvents
          .filter((event) => event.type === "viewport")
          .at(-1)?.following;
        await pending;
        return [
          during,
          window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.following,
        ];
      },
      { document, sequence: 2, data: Buffer.from("\x1b[0m".repeat(50000)).toString("base64") },
    );
    expect(following).toEqual([false, false]);
  });

  test(`${renderer}: a rejected raw reset preserves the reader's selection`, async ({ page }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, cursor: null });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    const message = {
      document,
      sequence: 1,
      reset: { cols: 60, rows: 10 },
      data: Buffer.from("selected text").toString("base64"),
    };
    await page.evaluate((message) => window.shellbellVt(message), message);
    await command(page, { type: "select-all" });
    await command(page, { type: "copy", format: "text", request: "before-rejected-reset" });
    await page.evaluate((message) => window.shellbellVt(message), message);
    await command(page, { type: "copy", format: "text", request: "after-rejected-reset" });
    const copies = await page.evaluate(() =>
      window.__terminalEvents.filter((event) => event.type === "copy").map((event) => event.text),
    );
    expect(copies).toHaveLength(2);
    expect(copies[0]).toContain("selected text");
    expect(copies[1]).toBe(copies[0]);
  });

  test(`${renderer}: raw mode writes the terminal's own bytes and never types its answers`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, cursor: null, hardwareKeyboard: true });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    const send = async (sequence: number, text: string, reset?: { cols: number; rows: number }) => {
      await page.evaluate((message) => window.shellbellVt(message), {
        document,
        sequence,
        data: Buffer.from(text, "utf8").toString("base64"),
        ...(reset ? { reset } : {}),
      });
      await expect
        .poll(() =>
          page.evaluate(
            (n) => window.__terminalEvents.some((e) => e.type === "vt-ack" && e.sequence === n),
            sequence,
          ),
        )
        .toBe(true);
    };
    // Device attributes, cursor position, a colour query, focus and mouse reporting: xterm would
    // answer each through its data event. The real terminal already did.
    await send(1, "\x1b[2J\x1b[Hprompt$ \x1b[c\x1b[6n\x1b]11;?\x07\x1b[?1004h\x1b[?1000h", {
      cols: 60,
      rows: 10,
    });
    await send(2, "\x1b[1;31mred\x1b[0m");
    const screen = await page.evaluate(() => {
      const text = window.__terminalEvents.filter((e) => e.type === "vt-status").at(-1)?.cursorLine;
      return text;
    });
    await expect
      .poll(() =>
        page.evaluate(() => window.__terminalEvents.filter((e) => e.type === "vt-status").at(-1)),
      )
      .toMatchObject({ alternate: false, cursorLine: expect.stringContaining("prompt$ red") });
    expect(screen === undefined || typeof screen === "string").toBe(true);
    await page.locator(".xterm-screen").click();
    await command(page, { type: "focus" });
    await page.locator(".xterm-helper-textarea").press("ArrowUp");
    await page.locator(".xterm-helper-textarea").press("x");
    const inputs = await page.evaluate(() =>
      window.__terminalEvents.filter((e) => e.type === "input").map((e) => e.data),
    );
    // Only the keys pressed; no `\x1b[?…c`, `\x1b[1;9R`, colour, focus or mouse report.
    expect(inputs).toEqual(["\x1b[A", "x"]);
    // A full-screen program switches the reported screen.
    await send(3, "\x1b[?1049h\x1b[Hvim");
    await expect
      .poll(() =>
        page.evaluate(() => window.__terminalEvents.filter((e) => e.type === "vt-status").at(-1)),
      )
      .toMatchObject({ alternate: true });
    // A gap in the sequence is refused, so the app replays from the starting point.
    await page.evaluate(
      (doc) => window.shellbellVt({ document: doc, sequence: 9, data: "" }),
      document,
    );
    expect(
      await page.evaluate(() => window.__terminalEvents.some((e) => e.type === "vt-error")),
    ).toBe(true);
  });

  for (const atLimit of [false, true]) {
    test(`${renderer}: native older history keeps selection search and input${atLimit ? " when live output fills retention during rebuild" : " through an atomic swap"}`, async ({
      page,
    }) => {
      await open(page, renderer === "dom");
      await frame(page, { vt: true, order: [], upsert: [], cursor: null, inputReady: true });
      const queue: TerminalVtMessage[] = [],
        errors: string[] = [];
      const bridge = new TerminalVtBridge(
        (message) => queue.push(message),
        (_source, reason) => errors.push(reason),
      );
      const document = await page.evaluate(
        () => window.__terminalEvents.find((e) => e.type === "ready")!.document,
      );
      let seen = 0;
      const step = async (copyDuringWrite = false) => {
        const message = queue.shift()!;
        await page.evaluate(
          async ({ value, copy }) => {
            const write = window.shellbellVt(value);
            if (copy)
              window.shellbellCommand({
                type: "copy",
                format: "text",
                request: "during-hidden-write",
                document: value.document,
              });
            await write;
          },
          { value: message, copy: copyDuringWrite },
        );
        const events = await page.evaluate((start) => window.__terminalEvents.slice(start), seen);
        seen += events.length;
        for (const event of events) {
          if (bridge.receiveHistory(event)) continue;
          if (event.type === "vt-ack" && typeof event.sequence === "number")
            bridge.acknowledge(event.document, event.sequence, event.epoch);
          if (event.type === "vt-error")
            bridge.reject(event.document, event.sequence, event.epoch, event.reason);
        }
        expect(errors).toEqual([]);
      };
      const pump = async () => {
        let count = 0;
        while (queue.length) {
          expect(++count).toBeLessThan(50);
          await step();
        }
      };
      bridge.ready(document);
      const log = new VtReplayLog(
        {
          kind: "vt-seed",
          generation: 1,
          cols: 40,
          rows: 4,
          capture: "aaaaaaaaaaaaaaaaaaaaaa",
          disposition: "initial",
          reason: "start",
          cursor: "real",
          alternate: "real",
          historyBefore: atLimit ? 9990 : 2,
          historyRows: 2,
          historyProof: nativeHistoryProof(40, ["new4", "new5"])!,
        },
        new TextEncoder().encode(
          `${VT_CONTINUATION_PREAMBLE}new4\r\nnew5\r\nlive0\r\nlive1\r\nlive2\r\nlive3`,
        ),
      );
      bridge.present(log);
      await pump();
      if (atLimit) {
        // Reach the cap through proved pages, without inventing earlier live output
        // that would have invalidated the computer's native capture.
        for (let before = 9990; before > 2; ) {
          const from = Math.max(2, before - 200);
          expect(
            log.prependNativeHistory(
              {
                kind: "history",
                status: "page",
                generation: 1,
                requestId: "p".repeat(22),
                before,
                from,
                to: before,
                oldestAvailable: 0,
                nextBefore: from,
                lines: Array.from({ length: before - from }, (_, i) => ({
                  r: [{ t: `retained-${from + i}` }],
                })),
              },
              log.meta.capture,
              log.nativeRowCount!,
            ),
          ).toBe("ok");
          bridge.present(log);
          await pump();
          before = from;
        }
        expect(log.nativeRowCount).toBe(9990);
      }
      expect(log.olderBefore).toBe(2);
      await command(page, {
        type: "search",
        text: atLimit ? "retained-5000" : "older-target",
        direction: "next",
        caseSensitive: false,
        wholeWord: false,
        regex: false,
      });
      expect(
        log.prependNativeHistory(
          {
            kind: "history",
            status: "page",
            generation: 1,
            requestId: "r".repeat(22),
            before: 2,
            from: 0,
            to: 2,
            oldestAvailable: 0,
            nextBefore: 0,
            lines: [{ r: [{ t: "older-target" }] }, { r: [{ t: "older-two" }] }],
          },
          log.meta.capture,
          log.nativeRowCount!,
        ),
      ).toBe("ok");
      bridge.present(log);
      await step(); // Hidden restore has started; the old view still works.
      await command(page, { type: "input", data: "x" });
      if (atLimit)
        await command(page, {
          type: "search",
          text: "retained-5000",
          direction: "next",
          caseSensitive: false,
          wholeWord: false,
          regex: false,
        });
      else await command(page, { type: "select-all" });
      await command(page, { type: "copy", format: "text", request: "while-hidden" });
      const copied = await page.evaluate(
        () => window.__terminalEvents.find((e) => e.request === "while-hidden")?.text,
      );
      if (atLimit) expect(copied).toBe("retained-5000");
      else expect(copied).toContain("new4");
      expect(copied).not.toContain("older-target");
      await step(true);
      expect(
        await page.evaluate(
          () => window.__terminalEvents.find((e) => e.request === "during-hidden-write")?.text,
        ),
      ).toBe(copied);
      if (atLimit) {
        expect(log.append(0, new TextEncoder().encode("\r\ncontinued".repeat(20)))).toBe("ok");
        bridge.present(log);
      }
      // A keyboard/layout or font change while building belongs to the visible
      // terminal. The new terminal must recompute it rather than reuse its old font.
      await frame(page, {
        vt: true,
        order: [],
        upsert: [],
        cursor: null,
        inputReady: true,
        fontSize: 18,
      });
      const currentWidth = await page
        .locator("#terminal .xterm-screen")
        .evaluate((e) => e.getBoundingClientRect().width);
      await pump();
      expect(
        await page
          .locator("#terminal .xterm-screen")
          .evaluate((e) => e.getBoundingClientRect().width),
      ).toBeCloseTo(currentWidth, 0);
      expect(log.olderBefore).toBe(atLimit ? null : 0);
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.__terminalEvents.filter((e) => e.type === "search-result").at(-1)?.resultCount,
          ),
        )
        .toBe(1);
      await command(page, { type: "copy", format: "text", request: "after-hidden" });
      expect(
        await page.evaluate(
          () => window.__terminalEvents.find((e) => e.request === "after-hidden")?.text,
        ),
      ).toBe(copied);
      await command(page, { type: "input", data: "y" });
      expect(
        await page.evaluate(() =>
          window.__terminalEvents.filter((e) => e.type === "input").map((e) => e.data),
        ),
      ).toEqual(["x", "y"]);
      await command(page, { type: "select-all" });
      await command(page, { type: "copy", format: "text", request: "all-after-hidden" });
      const all = await page.evaluate(
        () => window.__terminalEvents.find((e) => e.request === "all-after-hidden")?.text,
      );
      if (atLimit) expect(all).not.toContain("older-target");
      else expect(all).toContain("older-target");
      expect(await page.locator(".xterm").count()).toBe(1);
    });
  }

  test(`${renderer}: a reconnect keeps the last picture up while the terminal is rebuilt`, async ({
    page,
    browserName,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, order: [], upsert: [], cursor: null });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    let sequence = 0;
    const send = (
      epoch: number,
      text: string,
      checkpoint: NonNullable<TerminalVtMessage["checkpoint"]>,
    ) =>
      page.evaluate((message) => window.shellbellVt(message), {
        document,
        sequence: ++sequence,
        epoch,
        data: Buffer.from(text).toString("base64"),
        checkpoint,
      } as TerminalVtMessage);
    // The cursor stays hidden, so two pictures of the same text are the same.
    const words = Array.from({ length: 8 }, (_, row) => `kept row ${row} ########`).join("\r\n");
    const seed = `\x1b[?25l${words}`;
    const size = { cols: 40, rows: 10 };
    const none = { bytes: 0, rows: 0, dropped: false };
    await send(1, "", { kind: "restore", ...size, history: none });
    await send(1, seed, { kind: "seed", complete: true });
    const stills = page.locator("[data-still]");
    await expect(stills).toHaveCount(0);
    const terminal = page.locator(".xterm-screen").first();
    // The picture once the rows are painted: on a loaded machine the canvas can be a frame behind.
    let before = await terminal.screenshot();
    await expect
      .poll(async () => {
        const again = await terminal.screenshot();
        const settled = again.equals(before);
        before = again;
        return settled;
      })
      .toBe(true);

    await send(2, "", { kind: "capture", ...size, stitch: "reconnect" });
    await expect(stills).toHaveCount(1);
    // WebKit on Linux, which no phone runs, copies a canvas a shade off: there the copy must
    // hold the rows' ink, and everywhere else it is the same picture to the pixel.
    if (browserName === "webkit" && process.platform === "linux") {
      const inked = await stills.evaluate((still) => {
        let marks = 0;
        for (const canvas of Array.from(still.querySelectorAll("canvas"))) {
          const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
          for (let at = 0; at < pixels.data.length; at += 4)
            if (pixels.data[at + 3]! > 0 && pixels.data[at]! + pixels.data[at + 1]! > 200) marks++;
        }
        return still.querySelectorAll("canvas").length === 0 ? -1 : marks;
      });
      expect(inked === -1 || inked > 500).toBe(true);
    } else expect((await terminal.screenshot()).equals(before)).toBe(true);
    await send(2, seed, { kind: "seed", complete: true });
    await expect(stills).toHaveCount(0);
    // The same rows drawn again; Linux WebKit draws them a shade off the first time's.
    if (!(browserName === "webkit" && process.platform === "linux"))
      expect((await terminal.screenshot()).equals(before)).toBe(true);

    // A rebuild that fails must not leave an old picture over the terminal.
    await send(3, "", { kind: "capture", ...size, stitch: "reconnect" });
    await expect(stills).toHaveCount(1);
    await send(3, "", { kind: "seed", complete: "no" as never });
    await expect(stills).toHaveCount(0);
  });

  test(`${renderer}: an update during a rebuild leaves a tall terminal where it was`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, order: [], upsert: [], cursor: null });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    let sequence = 0;
    const send = (
      epoch: number,
      text: string,
      checkpoint: NonNullable<TerminalVtMessage["checkpoint"]>,
    ) =>
      page.evaluate((message) => window.shellbellVt(message), {
        document,
        sequence: ++sequence,
        epoch,
        data: Buffer.from(text).toString("base64"),
        checkpoint,
      } as TerminalVtMessage);
    const size = { cols: 40, rows: 80 };
    const none = { bytes: 0, rows: 0, dropped: false };
    const seed = Array.from({ length: 80 }, (_, row) => `row ${row}`).join("\r\n");
    const top = () => page.evaluate(() => window.document.querySelector("#container")!.scrollTop);
    await send(1, "", { kind: "restore", ...size, history: none });
    await send(1, seed, { kind: "seed", complete: true });
    const end = await top();
    expect(end).toBeGreaterThan(100);

    await send(2, "", { kind: "restore", ...size, history: none });
    await frame(page, { vt: true, order: [], upsert: [], cursor: null, inputReady: false });
    expect(await top()).toBe(end);
    await page.setViewportSize({ width: 390, height: 640 });
    await page.waitForTimeout(100);
    expect(await top()).toBeGreaterThan(100);
    await send(2, seed, { kind: "seed", complete: true });
    const resized = await top();
    await frame(page, { vt: true, order: [], upsert: [], cursor: null });
    expect(await top()).toBe(resized);
    expect(resized).toBeGreaterThan(100);
  });

  test(`${renderer}: a rebuild right behind another keeps the picture up`, async ({ page }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, order: [], upsert: [], cursor: null });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    const size = { cols: 40, rows: 10 };
    const none = { bytes: 0, rows: 0, dropped: false };
    let sequence = 0;
    const message = (
      epoch: number,
      text: string,
      checkpoint: NonNullable<TerminalVtMessage["checkpoint"]>,
    ) =>
      ({
        document,
        sequence: ++sequence,
        epoch,
        data: Buffer.from(text).toString("base64"),
        checkpoint,
      }) as TerminalVtMessage;
    // Sent from inside the page, so nothing is drawn between the end of one and the next.
    const send = (messages: TerminalVtMessage[]) =>
      page.evaluate(async (all) => {
        for (const one of all) await window.shellbellVt(one);
      }, messages);
    await send([
      message(1, "", { kind: "restore", ...size, history: none }),
      message(1, "kept", { kind: "seed", complete: true }),
      message(2, "", { kind: "capture", ...size, stitch: "reconnect" }),
      message(2, "kept", { kind: "seed", complete: true }),
      message(3, "", { kind: "capture", ...size, stitch: "reconnect" }),
    ]);
    const stills = page.locator("[data-still]");
    // Longer than the first rebuild waits for a drawing.
    await page.waitForTimeout(400);
    await expect(stills).toHaveCount(1);
    await send([message(3, "kept", { kind: "seed", complete: true })]);
    await expect(stills).toHaveCount(0);
  });

  test(`${renderer}: reaching the top after a reconnect is reported, though no page can join`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, order: [], upsert: [], cursor: null });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    const size = { cols: 40, rows: 10 };
    const text = Array.from({ length: 60 }, (_, row) => `kept row ${row}`).join("\r\n");
    const steps: [number, string, NonNullable<TerminalVtMessage["checkpoint"]>][] = [
      [1, "", { kind: "restore", ...size, history: { bytes: 0, rows: 0, dropped: false } }],
      [1, text, { kind: "seed", complete: true }],
      [2, "", { kind: "capture", ...size, stitch: "reconnect" }],
      [2, text, { kind: "seed", complete: true }],
    ];
    for (const [index, [epoch, data, checkpoint]] of steps.entries())
      await page.evaluate((message) => window.shellbellVt(message), {
        document,
        sequence: index + 1,
        epoch,
        data: Buffer.from(data).toString("base64"),
        checkpoint,
      } as TerminalVtMessage);
    const older = () =>
      page.evaluate(() => window.__terminalEvents.filter((event) => event.type === "older"));
    expect(await older()).toEqual([]);
    await page.locator(".xterm-screen").first().hover();
    for (let turn = 0; turn < 40; turn++) await page.mouse.wheel(0, -60);
    await expect.poll(older).toMatchObject([{ joinable: false }]);
  });

  test(`${renderer}: a reconnect neither asks for older lines nor undoes the reader's scroll`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, order: [], upsert: [], cursor: null });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    const size = { cols: 40, rows: 10 };
    const long = Array.from({ length: 60 }, (_, row) => `kept row ${row}`).join("\r\n");
    let sequence = 0;
    const send = (
      epoch: number,
      text: string,
      checkpoint: NonNullable<TerminalVtMessage["checkpoint"]>,
      jump = false,
    ) =>
      page.evaluate(
        async ({ message, jump }) => {
          const done = window.shellbellVt(message);
          if (jump) window.shellbellJumpToLive();
          await done;
        },
        {
          jump,
          message: {
            document,
            sequence: ++sequence,
            epoch,
            data: Buffer.from(text).toString("base64"),
            checkpoint,
          } as TerminalVtMessage,
        },
      );
    const older = () =>
      page.evaluate(() => window.__terminalEvents.filter((event) => event.type === "older").length);
    const following = () =>
      page.evaluate(
        () =>
          window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.following,
      );
    const none = { bytes: 0, rows: 0, dropped: false };
    await send(1, "", { kind: "restore", ...size, history: none });
    // Everything fits: there is nowhere to scroll, yet scrolling up still asks.
    await send(1, "short", { kind: "seed", complete: true });
    await page.locator(".xterm-screen").first().hover();
    await page.mouse.wheel(0, -60);
    await expect.poll(older).toBe(1);

    await send(2, "", { kind: "capture", ...size, stitch: "reconnect" });
    await send(2, long, { kind: "seed", complete: true });
    for (let turn = 0; turn < 40; turn++) await page.mouse.wheel(0, -60);
    await expect.poll(older).toBe(2);
    // A tap at the top, then a reconnect that puts the reader back there.
    await page.locator("#terminal").dispatchEvent("pointerdown", { pointerType: "mouse" });
    await send(3, "", { kind: "capture", ...size, stitch: "reconnect" });
    await send(3, long, { kind: "seed", complete: true });
    expect(await following()).toBe(false);
    expect(await older()).toBe(2);

    await send(4, "", { kind: "capture", ...size, stitch: "reconnect" }, true);
    await send(4, long, { kind: "seed", complete: true });
    await expect.poll(following).toBe(true);
  });

  test(`${renderer}: one long scroll to the first line of a grid taller than the window asks for older lines`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 500, height: 400 });
    await open(page, renderer === "dom");
    await frame(page, { vt: true, order: [], upsert: [], cursor: null });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    const size = { cols: 40, rows: 60 };
    const long = Array.from({ length: 90 }, (_, row) => `kept row ${row}`).join("\r\n");
    const none = { bytes: 0, rows: 0, dropped: false };
    const steps: [string, NonNullable<TerminalVtMessage["checkpoint"]>][] = [
      ["", { kind: "restore", ...size, history: none }],
      [long, { kind: "seed", complete: true }],
    ];
    for (const [index, [data, checkpoint]] of steps.entries())
      await page.evaluate((message) => window.shellbellVt(message), {
        document,
        sequence: index + 1,
        epoch: 1,
        data: Buffer.from(data).toString("base64"),
        checkpoint,
      } as TerminalVtMessage);
    const older = () =>
      page.evaluate(() => window.__terminalEvents.filter((event) => event.type === "older").length);
    const top = () => page.locator("#container").evaluate((element) => element.scrollTop);
    expect(await top()).toBeGreaterThan(100);
    await page.mouse.move(100, 200);
    // Never a pause long enough to count as a second scroll.
    for (let turn = 0; turn < 60; turn++) await page.mouse.wheel(0, -60);
    await expect.poll(top).toBe(0);
    await expect.poll(older).toBe(1);
    // Coasting on after a stop just short of the top is the same scroll.
    await page.locator("#container").evaluate((element) => {
      element.scrollTop = 10;
    });
    await page.waitForTimeout(250);
    await page.mouse.wheel(0, -9.5);
    await page.mouse.wheel(0, -9.5);
    await expect.poll(older).toBe(2);
    // Down again: the history first, then the rest of the grid, back to live.
    const following = () =>
      page.evaluate(
        () =>
          window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.following,
      );
    expect(await following()).toBe(false);
    await page.mouse.wheel(0, 60);
    expect(await top()).toBe(0);
    for (let turn = 0; turn < 60; turn++) await page.mouse.wheel(0, 60);
    await expect.poll(top).toBeGreaterThan(100);
    await expect.poll(following).toBe(true);
    expect(await older()).toBe(2);
  });

  test(`${renderer}: only scrolling up past the first line asks for older lines`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, order: [], upsert: [], cursor: null });
    const document = await page.evaluate(
      () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
    );
    let sequence = 0;
    const send = (text: string, checkpoint: NonNullable<TerminalVtMessage["checkpoint"]>) =>
      page.evaluate((message) => window.shellbellVt(message), {
        document,
        sequence: ++sequence,
        epoch: 1,
        data: Buffer.from(text).toString("base64"),
        checkpoint,
      } as TerminalVtMessage);
    const older = () =>
      page.evaluate(() => window.__terminalEvents.filter((event) => event.type === "older").length);
    const wheel = (init: { deltaX?: number; deltaY: number; ctrlKey?: boolean }) =>
      page
        .locator(".xterm-screen")
        .first()
        .evaluate(
          (element, init) =>
            element.dispatchEvent(
              new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init }),
            ),
          init,
        );
    const drag = (by: number) =>
      page
        .locator(".xterm-screen")
        .first()
        .evaluate((element, by) => {
          const box = element.getBoundingClientRect();
          const touch = (type: string, y: number) => {
            const event = new Event(type, { bubbles: true, cancelable: true });
            const point = { identifier: 1, clientX: box.x + 20, clientY: y };
            Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [point] });
            element.dispatchEvent(event);
          };
          touch("touchstart", box.y + 40);
          for (let step = 1; step <= 4; step++) touch("touchmove", box.y + 40 + (by * step) / 4);
          touch("touchend", 0);
        }, by);
    const none = { bytes: 0, rows: 0, dropped: false };
    await send("", { kind: "restore", cols: 40, rows: 10, history: none });
    await send("short", { kind: "seed", complete: true });

    await wheel({ deltaX: 60, deltaY: -1 });
    await wheel({ deltaY: -60, ctrlKey: true });
    await wheel({ deltaY: 60 });
    await drag(-30);
    expect(await older()).toBe(0);
    // Straight after scrolling down, without a pause.
    await wheel({ deltaY: -60 });
    expect(await older()).toBe(1);
    await drag(30);
    await expect.poll(older).toBe(2);
    // A full-screen program is always at its top.
    await send("\x1b[?1049h", { kind: "tail" });
    await drag(30);
    await page.waitForTimeout(100);
    expect(await older()).toBe(2);
  });

  test(`${renderer}: retained raw history stays searchable through reseed and reload`, async ({
    page,
  }) => {
    await open(page, renderer === "dom");
    await frame(page, { vt: true, order: [], upsert: [], cursor: null });
    const queue: TerminalVtMessage[] = [];
    const errors: string[] = [];
    const bridge = new TerminalVtBridge(
      (message) => queue.push(message),
      (_source, reason) => errors.push(reason),
    );
    let seen = 0;
    const ready = async () => {
      const document = await page.evaluate(
        () => window.__terminalEvents.find((event) => event.type === "ready")!.document,
      );
      seen = 0;
      bridge.ready(document);
    };
    const pump = async () => {
      let turns = 0;
      while (queue.length) {
        expect(++turns).toBeLessThan(50);
        const message = queue.shift()!;
        await page.evaluate((message) => window.shellbellVt(message), message);
        if (message.checkpoint?.kind === "capture" || message.checkpoint?.kind === "restore") {
          await command(page, { type: "select-all" });
          await command(page, { type: "copy", format: "text", request: "partial-checkpoint" });
          expect(
            await page.evaluate(
              () =>
                window.__terminalEvents
                  .filter((event) => event.request === "partial-checkpoint")
                  .at(-1)?.type,
            ),
          ).toBe("copy-busy");
        }
        const events = await page.evaluate((start) => window.__terminalEvents.slice(start), seen);
        seen += events.length;
        for (const event of events) {
          if (bridge.receiveHistory(event)) continue;
          if (event.type === "vt-ack" && typeof event.sequence === "number")
            bridge.acknowledge(event.document, event.sequence, event.epoch);
          if (event.type === "vt-error")
            bridge.reject(event.document, event.sequence, event.epoch, event.reason);
        }
      }
      expect(errors).toEqual([]);
    };
    await ready();
    const initial = new VtReplayLog(
      {
        kind: "vt-seed",
        generation: 1,
        cols: 40,
        rows: 4,
        capture: "aaaaaaaaaaaaaaaaaaaaaa",
        disposition: "initial",
        reason: "start",
        cursor: "real",
        alternate: "real",
      },
      new TextEncoder().encode("retained-target\r\nold1\r\nold2\r\nold3\r\nlive"),
    );
    bridge.present(initial);
    await pump();
    initial.append(
      0,
      new TextEncoder().encode(
        Array.from({ length: 1200 }, (_, i) => `\r\nstreamed row ${i}`).join(""),
      ),
    );
    bridge.present(initial);
    await pump();
    await command(page, {
      type: "search",
      text: "^streamed row 30$",
      direction: "next",
      caseSensitive: true,
      wholeWord: false,
      regex: true,
    });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.following,
        ),
      )
      .toBe(false);
    initial.dispose();
    const next = new VtReplayLog(
      {
        kind: "vt-seed",
        generation: 2,
        cols: 50,
        rows: 5,
        capture: "bbbbbbbbbbbbbbbbbbbbbb",
        disposition: "discontinuity",
        reason: "resize",
        cursor: "real",
        alternate: "real",
      },
      new TextEncoder().encode("new live screen"),
    );
    bridge.present(next);
    await pump();
    expect(next.history!.rows).toBeGreaterThan(1200);
    expect(
      await page.evaluate(
        () =>
          window.__terminalEvents.filter((event) => event.type === "viewport").at(-1)?.following,
      ),
    ).toBe(false);
    expect(
      await page.evaluate(
        () =>
          window.__terminalEvents.filter((event) => event.type.startsWith("search-")).at(-1)?.type,
      ),
    ).toBe("search-reset");
    const search = async () => {
      await command(page, {
        type: "search",
        text: "retained-target",
        direction: "next",
        caseSensitive: false,
        wholeWord: false,
        regex: false,
      });
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.__terminalEvents.filter((event) => event.type === "search-result").at(-1)
                ?.resultCount,
          ),
        )
        .toBe(1);
    };
    await search();
    next.didReport(next.appliedOffset);
    await open(page, renderer === "dom");
    await frame(page, { vt: true, order: [], upsert: [], cursor: null });
    await ready();
    await pump();
    expect(next.pendingApplied).toBeNull();
    await search();
    expect(
      await page.evaluate(() =>
        window.__terminalEvents.filter((event) => event.type === "input" || event.type === "paste"),
      ),
    ).toEqual([]);
  });
}
