import { FILE_LIMITS, type FileMessageOf } from "@shellbell/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  canRetry,
  type FileResume,
  fileErrorText,
  fileLines,
  formatSize,
  loadFile,
  type ReadPiece,
} from "../src/files/file-load";

const PIECE = FILE_LIMITS.chunkBytes;

/** A computer holding one file, answering pieces as the real one does. */
function computer(
  content: Uint8Array,
  options: {
    kind?: "text" | "image" | "pdf";
    change?: number;
    error?: FileMessageOf<"file.error">["error"];
  } = {},
) {
  const asked: number[] = [];
  let inFlight = 0;
  let most = 0;
  const kind = options.kind ?? "text";
  const read: ReadPiece = async (request) => {
    asked.push(request.offset);
    inFlight += 1;
    most = Math.max(most, inFlight);
    await new Promise((done) => setTimeout(done, 1));
    inFlight -= 1;
    if (options.error) return { type: "file.error", reqId: "r", error: options.error };
    const version = options.change !== undefined && request.offset >= options.change ? "v2" : "v1";
    if (request.version !== undefined && request.version !== version)
      return { type: "file.error", reqId: "r", error: "changed" };
    const served =
      kind === "text" ? Math.min(content.length, FILE_LIMITS.textBytes) : content.length;
    const from = Math.min(request.offset, served);
    return {
      type: "file.data",
      reqId: "r",
      path: "/p/a",
      kind,
      ...(kind === "image" && { mime: "image/png" as const }),
      size: content.length,
      version,
      offset: from,
      bytes: content.subarray(from, Math.min(served, from + request.length)),
    };
  };
  return { read, asked, most: () => most };
}

describe("loadFile", () => {
  it("loads a small text file in one piece", async () => {
    const { read, asked } = computer(new TextEncoder().encode("one\ntwo\n"));
    expect(await loadFile(read, "s", "a.ts")).toEqual({
      ok: true,
      file: { kind: "text", path: "/p/a", size: 8, text: "one\ntwo\n", truncated: false },
    });
    expect(asked).toEqual([0]);
  });

  it("loads a long file in pieces, a few at a time, and stops at the text limit", async () => {
    const content = new Uint8Array(FILE_LIMITS.textBytes + 5000).fill(97);
    const { read, asked, most } = computer(content);
    const result = await loadFile(read, "s", "big.log");
    expect(result.ok && result.file.kind === "text" && result.file.truncated).toBe(true);
    expect(result.ok && result.file.kind === "text" && result.file.text.length).toBe(
      FILE_LIMITS.textBytes,
    );
    expect(asked).toHaveLength(FILE_LIMITS.textBytes / PIECE);
    expect(most()).toBeLessThanOrEqual(FILE_LIMITS.viewerInFlight);
    expect(most()).toBeGreaterThan(1);
  });

  it("makes a picture a data address", async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const { read } = computer(png, { kind: "image" });
    const result = await loadFile(read, "s", "a.png");
    expect(result.ok && result.file.kind === "image" && result.file.uri).toBe(
      "data:image/png;base64,iVBORwECAw==",
    );
  });

  it("loads a PDF whole, past the text limit, saying how far it has come", async () => {
    const content = new Uint8Array(FILE_LIMITS.textBytes + 5000).map((_, i) => i % 251);
    const { read } = computer(content, { kind: "pdf" });
    const heard: number[] = [];
    const result = await loadFile(
      read,
      "s",
      "a.pdf",
      () => false,
      (loaded, total) => {
        expect(total).toBe(content.length);
        heard.push(loaded);
      },
    );
    expect(result.ok && result.file.kind).toBe("pdf");
    if (!result.ok || result.file.kind !== "pdf") return;
    expect(result.file.bytes).toEqual(content);
    // Each piece counted once, in whatever order they came, up to all of it.
    expect(heard).toHaveLength(Math.ceil(content.length / PIECE));
    expect([...heard].sort((a, b) => a - b)).toEqual(heard);
    expect(heard.at(-1)).toBe(content.length);
  });

  it.each([
    ["pdf", FILE_LIMITS.pdfBytes],
    ["image", FILE_LIMITS.imageBytes],
  ] as const)("makes no room for a %s said to be larger than one may be", async (kind, limit) => {
    // A first piece that is in order, of a file said to be far larger than the computer sends.
    for (const size of [limit + 1, 2 ** 40]) {
      const read: ReadPiece = async () => ({
        type: "file.data",
        reqId: "r",
        path: "/w/a",
        kind,
        ...(kind === "image" ? { mime: "image/png" as const } : {}),
        size,
        version: "v1",
        offset: 0,
        bytes: new Uint8Array(PIECE),
      });
      expect(await loadFile(read, "s", "a")).toEqual({ ok: false, error: "too-large" });
    }
  });

  it("tells nothing of a file whose first piece comes after the viewer moved on", async () => {
    const { read } = computer(new Uint8Array(PIECE * 3).fill(37), { kind: "pdf" });
    const heard: number[] = [];
    let stop = false;
    const loading = loadFile(
      read,
      "s",
      "a.pdf",
      () => stop,
      (loaded) => heard.push(loaded),
    );
    stop = true;
    expect(await loading).toEqual({ ok: false, error: "offline" });
    expect(heard).toEqual([]);
  });

  it("carries on from the pieces it has when the connection ended a load", async () => {
    const content = new Uint8Array(PIECE * 20 + 7).map((_, i) => i % 251);
    const { read, asked } = computer(content, { kind: "pdf" });
    const hold: FileResume = {};
    // The connection goes after a dozen pieces have been asked for.
    const failing: ReadPiece = async (request) => {
      if (asked.length >= 12) throw new Error("gone");
      return read(request);
    };
    expect(await loadFile(failing, "s", "a.pdf", () => false, undefined, hold)).toEqual({
      ok: false,
      error: "offline",
    });
    const had = new Set(asked);
    expect(had.size).toBeGreaterThan(6);
    asked.length = 0;
    const heard: number[] = [];
    const result = await loadFile(
      read,
      "s",
      "a.pdf",
      () => false,
      (loaded) => heard.push(loaded),
      hold,
    );
    expect(result.ok && result.file.kind === "pdf" && result.file.bytes).toEqual(content);
    // The first piece again, to learn that the file is the one it was; then only what is missing.
    expect(asked[0]).toBe(0);
    expect(asked.slice(1).filter((offset) => had.has(offset))).toEqual([]);
    expect(asked).toHaveLength(21 - had.size + 1);
    // Its count starts from what it had.
    expect(heard[0]).toBe(had.size * PIECE);
    expect(heard.at(-1)).toBe(content.length);
    // The whole file is the viewer's now: nothing of it is held for another try.
    expect(hold.part).toBeUndefined();
  });

  it("starts over when the file is another version than the pieces it has", async () => {
    const content = new Uint8Array(PIECE * 6).fill(1);
    const first = computer(content, { kind: "pdf" });
    const hold: FileResume = {};
    await loadFile(
      async (request) => {
        if (first.asked.length >= 3) throw new Error("gone");
        return first.read(request);
      },
      "s",
      "a.pdf",
      () => false,
      undefined,
      hold,
    );
    expect(hold.part?.got.size).toBeGreaterThan(1);
    // Written again meanwhile: every piece is of the new version (`change: 0`).
    const fresh = new Uint8Array(PIECE * 6).fill(2);
    const second = computer(fresh, { kind: "pdf", change: 0 });
    const result = await loadFile(second.read, "s", "a.pdf", () => false, undefined, hold);
    expect(result.ok && result.file.kind === "pdf" && result.file.bytes).toEqual(fresh);
    expect(second.asked).toHaveLength(6);
  });

  it("reads a text file from the start again, whatever came before", async () => {
    // A long text file's version says only which file it is: pieces kept could be of an older
    // writing of it.
    const content = new Uint8Array(FILE_LIMITS.textBytes + 100).fill(97);
    const { read, asked } = computer(content);
    const hold: FileResume = {};
    await loadFile(
      async (request) => {
        if (asked.length >= 12) throw new Error("gone");
        return read(request);
      },
      "s",
      "a.log",
      () => false,
      undefined,
      hold,
    );
    expect(hold.part).toBeUndefined();
    asked.length = 0;
    const result = await loadFile(read, "s", "a.log", () => false, undefined, hold);
    expect(result.ok).toBe(true);
    expect(asked).toHaveLength(FILE_LIMITS.textBytes / PIECE);
  });

  it("counts no further once a load has failed", async () => {
    const content = new Uint8Array(PIECE * 12).fill(3);
    const { read, asked } = computer(content, { kind: "pdf" });
    const heard: number[] = [];
    let failedAt: number | null = null;
    const load = await loadFile(
      async (request) => {
        if (asked.length === 5) {
          failedAt ??= heard.length;
          throw new Error("gone");
        }
        return read(request);
      },
      "s",
      "a.pdf",
      () => false,
      (loaded) => heard.push(loaded),
    );
    expect(load).toEqual({ ok: false, error: "offline" });
    // Pieces already on their way still come; none of them is told of.
    expect(heard).toHaveLength(failedAt!);
  });

  it("says nothing of progress for a file that comes in one piece", async () => {
    const { read } = computer(new TextEncoder().encode("one\n"));
    const heard: number[] = [];
    await loadFile(
      read,
      "s",
      "a.ts",
      () => false,
      (loaded) => heard.push(loaded),
    );
    expect(heard).toEqual([]);
  });

  it("says the file changed when a later piece comes from another version", async () => {
    const { read, asked } = computer(new Uint8Array(PIECE * 3).fill(97), { change: PIECE * 2 });
    expect(await loadFile(read, "s", "a.txt")).toEqual({ ok: false, error: "changed" });
    // It tried once more from the start before saying so.
    expect(asked.filter((offset) => offset === 0)).toHaveLength(2);
  });

  it("loads again from the start when the file changed once, as a log just written to", async () => {
    const before = computer(new Uint8Array(PIECE * 3).fill(97), { change: PIECE });
    const after = computer(new Uint8Array(PIECE * 3 + 5).fill(98));
    let changed = false;
    const read: ReadPiece = async (request) => {
      if (changed) return after.read(request);
      const reply = await before.read(request);
      if (reply.type === "file.error") changed = true;
      return reply;
    };
    const load = await loadFile(read, "s", "a.txt");
    expect(load).toMatchObject({ ok: true, file: { kind: "text", size: PIECE * 3 + 5 } });
    expect(load.ok && load.file.kind === "text" && load.file.text).toBe("b".repeat(PIECE * 3 + 5));
  });

  it("doesn't load again once cancelled", async () => {
    const { read, asked } = computer(new Uint8Array(PIECE * 3).fill(97), { change: PIECE });
    let cancelled = false;
    const load = loadFile(
      async (request) => {
        const reply = await read(request);
        if (reply.type === "file.error") cancelled = true;
        return reply;
      },
      "s",
      "a.txt",
      () => cancelled,
    );
    expect(await load).toEqual({ ok: false, error: "changed" });
    expect(asked.filter((offset) => offset === 0)).toHaveLength(1);
  });

  it("passes on the computer's reason, and no answer as offline", async () => {
    expect(
      await loadFile(computer(new Uint8Array(1), { error: "directory" }).read, "s", "x"),
    ).toEqual({
      ok: false,
      error: "directory",
    });
    expect(
      await loadFile(
        async () => {
          throw new Error("gone");
        },
        "s",
        "x",
      ),
    ).toEqual({ ok: false, error: "offline" });
  });

  it("stops asking once cancelled", async () => {
    const { read, asked } = computer(new Uint8Array(PIECE * 40).fill(97));
    let stop = false;
    const loading = loadFile(read, "s", "a.txt", () => stop);
    stop = true;
    await loading;
    expect(asked.length).toBeLessThan(40);
  });
});

describe("viewer words", () => {
  it("tells a busy computer from one that couldn't read the file", () => {
    expect(fileErrorText("busy", "Mac")).toBe(
      "Mac is busy reading other files. Try again in a moment.",
    );
    expect(fileErrorText("failed", "Mac")).toBe("Mac couldn’t read this file. Try again.");
  });

  it("has plain words for every reason, and retries only what can change", () => {
    for (const error of [
      "missing",
      "directory",
      "not-file",
      "denied",
      "too-large",
      "binary",
      "changed",
      "no-folder",
      "busy",
      "failed",
      "offline",
    ] as const) {
      expect(fileErrorText(error, "Mac")).toMatch(/\.$/);
      expect(fileErrorText(error, "Mac")).not.toMatch(/ENOENT|EACCES|undefined/);
    }
    expect(canRetry("missing")).toBe(false);
    expect(canRetry("offline")).toBe(true);
  });

  it("formats sizes and splits lines", () => {
    expect(formatSize(1)).toBe("1 byte");
    expect(formatSize(900)).toBe("900 bytes");
    expect(formatSize(14 * 1024)).toBe("14 KB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3 MB");
    expect(formatSize(3.25 * 1024 * 1024)).toBe("3.3 MB");
    expect(fileLines("a\r\nb\n")).toEqual(["a", "b"]);
    expect(fileLines("")).toEqual([""]);
  });
});

describe("display rows", () => {
  it("splits very long lines and finds where each line starts", async () => {
    const { displayRows, wrapsByDefault } = await import("../src/files/file-load");
    const { rows, startOf } = displayRows(["a", "x".repeat(5), "b"], 2);
    expect(rows).toEqual([
      { line: 1, text: "a" },
      { line: 2, text: "xx" },
      { line: null, text: "xx" },
      { line: null, text: "x" },
      { line: 3, text: "b" },
    ]);
    expect([startOf(1), startOf(2), startOf(3), startOf(99), startOf(0)]).toEqual([0, 1, 4, 4, 0]);
    expect(wrapsByDefault("/p/README.md")).toBe(true);
    expect(wrapsByDefault("/p/Makefile")).toBe(true);
    expect(wrapsByDefault("/p/src/a.ts")).toBe(false);
  });
});

describe("base64", () => {
  it("has the engine encode, a part at a time, for a file of any length", async () => {
    const { base64 } = await import("../src/files/file-load");
    const encoder = vi.spyOn(globalThis, "btoa");
    try {
      // Either side of the part boundary, and with one or two bytes left over at the end.
      for (const length of [0, 1, 2, 3, 8191, 8192, 8193, 1_572_863, 1_572_864, 1_572_866]) {
        const bytes = new Uint8Array(length);
        for (let i = 0; i < length; i++) bytes[i] = (i * 151 + (i >> 8)) & 255;
        encoder.mockClear();
        expect(base64(bytes) === Buffer.from(bytes).toString("base64"), `${length} bytes`).toBe(
          true,
        );
        expect(encoder, `${length} bytes`).toHaveBeenCalledTimes(Math.ceil(length / 1_572_864));
      }
    } finally {
      encoder.mockRestore();
    }
  });
  it("matches the platform's encoding at every length and across pieces", async () => {
    const { base64 } = await import("../src/files/file-load");
    for (const length of [0, 1, 2, 3, 4, 5, 3 * 8192 - 1, 3 * 8192, 3 * 8192 + 1, 100_000]) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + 11) & 255);
      expect(base64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    }
  });

  it("retries a piece the computer was too busy for", async () => {
    const content = new Uint8Array(PIECE * 2).fill(97);
    const { read } = computer(content);
    let busy = 1;
    const flaky: ReadPiece = async (request) => {
      if (request.offset > 0 && busy-- > 0)
        return { type: "file.error", reqId: "r", error: "busy" };
      return read(request);
    };
    const result = await loadFile(flaky, "s", "a.txt");
    expect(result.ok).toBe(true);
  });

  it("retries the first piece too, as a viewer just closed may still hold the slots", async () => {
    const content = new Uint8Array(PIECE * 2).fill(97);
    const { read } = computer(content);
    let busy = 2;
    const flaky: ReadPiece = async (request) => {
      if (busy-- > 0) return { type: "file.error", reqId: "r", error: "busy" };
      return read(request);
    };
    expect((await loadFile(flaky, "s", "a.txt")).ok).toBe(true);
    // Still busy after three tries: said so.
    const always: ReadPiece = async () => ({ type: "file.error", reqId: "r", error: "busy" });
    expect(await loadFile(always, "s", "a.txt")).toEqual({ ok: false, error: "busy" });
  });
});
