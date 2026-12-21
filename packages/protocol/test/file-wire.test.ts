import { describe, expect, it } from "vitest";
import {
  decodeCbor,
  encodeCbor,
  FILE_LIMITS,
  fileServedBytes,
  MAX_TERMINAL_MESSAGE_BYTES,
  parseInner,
} from "../src/index.js";

const sid = "s".repeat(8);
const read = {
  type: "file.read",
  reqId: "r1",
  sessionId: sid,
  path: "src/foo.ts",
  offset: 0,
  length: FILE_LIMITS.chunkBytes,
} as const;
const data = {
  type: "file.data",
  reqId: "r1",
  path: "/Users/me/project/src/foo.ts",
  kind: "text",
  size: 3,
  version: "1-3-9",
  offset: 0,
  bytes: new Uint8Array([97, 98, 99]),
} as const;

describe("file wire", () => {
  it("round-trips every message through the inner schema", () => {
    for (const message of [
      read,
      { ...read, version: "1-3-9", offset: 32_768 },
      data,
      { ...data, kind: "image", mime: "image/png" },
      { type: "file.error", reqId: "r1", error: "directory" },
    ])
      expect(parseInner(decodeCbor(encodeCbor(message)))).toEqual(message);
  });

  it("refuses oversized or malformed requests", () => {
    expect(() => parseInner({ ...read, length: FILE_LIMITS.chunkBytes + 1 })).toThrow();
    expect(() => parseInner({ ...read, length: 0 })).toThrow();
    expect(() => parseInner({ ...read, offset: -1 })).toThrow();
    expect(() => parseInner({ ...read, path: "" })).toThrow();
    expect(() => parseInner({ ...read, path: "a".repeat(FILE_LIMITS.pathChars + 1) })).toThrow();
    expect(() => parseInner({ ...read, extra: true })).toThrow();
  });

  it("refuses malformed replies", () => {
    expect(() =>
      parseInner({ ...data, bytes: new Uint8Array(FILE_LIMITS.chunkBytes + 1) }),
    ).toThrow();
    // A picture always says its type, and text never does.
    expect(() => parseInner({ ...data, kind: "image" })).toThrow();
    expect(() => parseInner({ ...data, mime: "image/png" })).toThrow();
    expect(() => parseInner({ ...data, kind: "image", mime: "image/svg+xml" })).toThrow();
    expect(() => parseInner({ type: "file.error", reqId: "r1", error: "nope" })).toThrow();
  });

  it("a full piece fits in one direct-route message", () => {
    const full = {
      ...data,
      path: `/${"a".repeat(FILE_LIMITS.pathChars - 1)}`,
      version: "v".repeat(128),
      bytes: new Uint8Array(FILE_LIMITS.chunkBytes),
    };
    expect(encodeCbor(parseInner(full)).byteLength).toBeLessThan(MAX_TERMINAL_MESSAGE_BYTES - 512);
  });

  it("serves at most the text limit, and whole pictures", () => {
    expect(fileServedBytes("text", 10)).toBe(10);
    expect(fileServedBytes("text", FILE_LIMITS.textBytes * 3)).toBe(FILE_LIMITS.textBytes);
    expect(fileServedBytes("image", 5_000_000)).toBe(5_000_000);
  });
});
