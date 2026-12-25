import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { herdrScreen } from "../src/backends/herdr/convert.js";
import {
  HerdrScreenObserver,
  type ObservedScreenTarget,
} from "../src/backends/herdr/screen-observer.js";
import type { Screen } from "../src/backends/types.js";

const screen = (text: string) => herdrScreen({ text, rows: 1, cols: 20, scrollMax: 0 });
let observer: HerdrScreenObserver;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  observer?.stop();
  vi.useRealTimers();
});

describe("Herdr content observation", () => {
  it("preserves the screen baseline across a healthy subscription handover", async () => {
    let text = "before handover";
    const changed = vi.fn();
    observer = new HerdrScreenObserver({
      targets: () => [
        {
          id: "pane",
          identity: "same-native-pane",
          current: () => true,
          read: async () => screen(text),
        },
      ],
      changed,
      failed: vi.fn(),
    });
    observer.setWatched(["pane"]);
    observer.start();
    await vi.advanceTimersByTimeAsync(125);
    text = "after handover";
    observer.start();
    await vi.advanceTimersByTimeAsync(125);
    expect(changed).toHaveBeenCalledExactlyOnceWith("pane");
    observer.stop();
    text = "after connection loss";
    observer.start();
    await vi.advanceTimersByTimeAsync(125);
    expect(changed).toHaveBeenCalledOnce();
  });

  it("detects output and style changes while revisions are unavailable, with unchanged screens silent", async () => {
    let text = "first";
    const read = vi.fn(async () => screen(text));
    const changed = vi.fn();
    observer = new HerdrScreenObserver({
      targets: () => [{ id: "pane", identity: "same-native-pane", current: () => true, read }],
      changed,
      failed: vi.fn(),
    });
    observer.setWatched(["pane"]);
    observer.start();
    await vi.advanceTimersByTimeAsync(125);
    expect(changed).not.toHaveBeenCalled();
    text = "second";
    await vi.advanceTimersByTimeAsync(125);
    expect(changed).toHaveBeenCalledExactlyOnceWith("pane");
    await vi.advanceTimersByTimeAsync(125);
    expect(changed).toHaveBeenCalledOnce();
    text = "\x1b[31msecond\x1b[0m";
    await vi.advanceTimersByTimeAsync(125);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("keeps background observation for notifications and increases cadence for a watched pane", async () => {
    const read = vi.fn(async () => screen("content"));
    observer = new HerdrScreenObserver({
      targets: () => [{ id: "pane", identity: "same-native-pane", current: () => true, read }],
      changed: vi.fn(),
      failed: vi.fn(),
    });
    observer.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledOnce();
    observer.setWatched(["pane"]);
    await vi.advanceTimersByTimeAsync(125);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(250);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("bounds in-flight reads across reconnects and ignores results from the stopped observation", async () => {
    const gates: Array<(value: Screen) => void> = [];
    const read = vi.fn(() => new Promise<Screen>((resolve) => gates.push(resolve)));
    const changed = vi.fn();
    const targets: ObservedScreenTarget[] = Array.from({ length: 30 }, (_, id) => ({
      id: String(id),
      identity: `native-${id}`,
      current: () => true,
      read,
    }));
    observer = new HerdrScreenObserver({ targets: () => targets, changed, failed: vi.fn() });
    observer.start();
    await vi.advanceTimersByTimeAsync(125);
    expect(read).toHaveBeenCalledTimes(4);
    observer.start();
    await vi.advanceTimersByTimeAsync(250);
    expect(read).toHaveBeenCalledTimes(4);
    for (const resolve of gates.splice(0)) resolve(screen("obsolete content"));
    await vi.advanceTimersByTimeAsync(125);
    expect(read).toHaveBeenCalledTimes(8);
    expect(changed).not.toHaveBeenCalled();
    observer.stop();
    for (const resolve of gates.splice(0)) resolve(screen("after close"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(8);
    expect(changed).not.toHaveBeenCalled();
  });

  it("discards an obsolete native pane result and establishes a new baseline for its replacement", async () => {
    let resolve!: (value: Screen) => void;
    let current = true;
    let text = "replacement";
    let target: ObservedScreenTarget = {
      id: "pane",
      identity: "old-native",
      current: () => current,
      read: () =>
        new Promise<Screen>((done) => {
          resolve = done;
        }),
    };
    const changed = vi.fn();
    observer = new HerdrScreenObserver({ targets: () => [target], changed, failed: vi.fn() });
    observer.setWatched(["pane"]);
    observer.start();
    await vi.advanceTimersByTimeAsync(125);
    current = false;
    target = {
      id: "pane",
      identity: "new-native",
      current: () => true,
      read: async () => screen(text),
    };
    resolve(screen("obsolete"));
    await vi.advanceTimersByTimeAsync(125);
    expect(changed).not.toHaveBeenCalled();
    text = "fresh output";
    await vi.advanceTimersByTimeAsync(125);
    expect(changed).toHaveBeenCalledExactlyOnceWith("pane");
  });

  it("fires no timers when idle with no panes and sleeps until the earliest due pane", async () => {
    let panes: ObservedScreenTarget[] = [];
    const targets = vi.fn(() => panes);
    observer = new HerdrScreenObserver({ targets, changed: vi.fn(), failed: vi.fn() });
    const passes = vi.spyOn(observer as unknown as { pass: () => Promise<void> }, "pass");

    observer.start();
    expect(vi.getTimerCount()).toBe(0);
    const initialTargetChecks = targets.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(passes).not.toHaveBeenCalled();
    expect(targets).toHaveBeenCalledTimes(initialTargetChecks);

    // One unwatched pane: baseline read at 125 ms, then sleeps the full 1000 ms with no 125 ms ticks.
    const readA = vi.fn(async () => screen("a"));
    const readB = vi.fn(async () => screen("b"));
    panes = [{ id: "a", identity: "native-a", current: () => true, read: readA }];
    observer.start();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(125);
    expect(passes).toHaveBeenCalledTimes(1);
    expect(readA).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(passes).toHaveBeenCalledTimes(1);
    expect(readA).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(passes).toHaveBeenCalledTimes(2);
    expect(readA).toHaveBeenCalledTimes(2);

    // Staggered panes wake at the earliest due time: watch B at +400 ms, then unwatch it so
    // A is due 475 ms before B.
    panes = [
      { id: "a", identity: "native-a", current: () => true, read: readA },
      { id: "b", identity: "native-b", current: () => true, read: readB },
    ];
    await vi.advanceTimersByTimeAsync(400);
    observer.setWatched(["b"]);
    await vi.advanceTimersByTimeAsync(125);
    expect(readB).toHaveBeenCalledTimes(1);
    observer.setWatched([]);
    // Now A is due in 475 ms (1000 - 525), while B was watched at its read so B is due in 125 ms;
    // after B's unwatched read (+125 ms -> B due +1000 ms), A is earliest in 350 ms.
    const passesBefore = passes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(125);
    expect(readB).toHaveBeenCalledTimes(2);
    expect(passes).toHaveBeenCalledTimes(passesBefore + 1);
    await vi.advanceTimersByTimeAsync(349);
    expect(passes).toHaveBeenCalledTimes(passesBefore + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(passes).toHaveBeenCalledTimes(passesBefore + 2);
    expect(readA).toHaveBeenCalledTimes(3);

    // Once panes close, the next pass sees no targets and disarms completely.
    panes = [];
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(0);
    const settledPasses = passes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(passes).toHaveBeenCalledTimes(settledPasses);
  });
});
