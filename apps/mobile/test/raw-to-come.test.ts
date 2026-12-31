import { expect, it } from "vitest";
import type { TerminalOutput } from "../src/net/mobile-screen-stream";
import { rawToCome } from "../src/screen/raw-to-come";

const asked = { wanted: true, shown: false, retrying: false };
const live = (output?: TerminalOutput) => ({ status: "live" as const, output });

it("has nothing to wait for when raw output wasn't asked for, or something has come", () => {
  expect(rawToCome({ ...asked, wanted: false, stream: undefined })).toBe(false);
  expect(rawToCome({ ...asked, shown: true, stream: live({ state: "catching-up" }) })).toBe(false);
});

it("waits while the output is opening, catching up or live", () => {
  expect(rawToCome({ ...asked, stream: undefined })).toBe(true);
  expect(rawToCome({ ...asked, stream: { status: "loading" } })).toBe(true);
  expect(rawToCome({ ...asked, stream: live({ state: "catching-up" }) })).toBe(true);
  expect(rawToCome({ ...asked, stream: live({ state: "live" }) })).toBe(true);
});

it.each(["applying", "source"] as const)(
  "waits through a pause that ends by itself: %s",
  (reason) => {
    expect(rawToCome({ ...asked, stream: live({ state: "paused", reason }) })).toBe(true);
  },
);

it.each([
  "route",
  "stalled",
  "invalid-transfer",
  "screen-too-large",
  "unsupported",
  "session-gone",
  "renderer",
  undefined,
] as const)("stops waiting when output is paused until the owner acts: %s", (reason) => {
  const stream = { status: "closed" as const, output: { state: "paused" as const, reason } };
  expect(rawToCome({ ...asked, stream })).toBe(false);
  // Asked for again, after a stall or as snapshots, it is to come once more.
  expect(rawToCome({ ...asked, retrying: true, stream })).toBe(true);
});

it("stops waiting when the output has ended", () => {
  expect(rawToCome({ ...asked, stream: live({ state: "ended" }) })).toBe(false);
});

it("goes by the stream's own state with a computer that doesn't say how output stands", () => {
  expect(rawToCome({ ...asked, stream: { status: "closed" } })).toBe(false);
  expect(rawToCome({ ...asked, retrying: true, stream: { status: "closed" } })).toBe(true);
});
