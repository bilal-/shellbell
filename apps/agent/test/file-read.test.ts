import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILE_LIMITS, type FileMessageOf } from "@shellbell/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileReads, ReadSlots, readFilePiece, resolveFilePath } from "../src/file-read.js";

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "shellbell-file-read-")));
});
afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

function request(
  path: string,
  extra: Partial<FileMessageOf<"file.read">> = {},
): FileMessageOf<"file.read"> {
  return {
    type: "file.read",
    reqId: "r1",
    sessionId: "s1",
    path,
    offset: 0,
    length: FILE_LIMITS.chunkBytes,
    ...extra,
  };
}

const read = (path: string, extra: Partial<FileMessageOf<"file.read">> = {}, cwd?: string) =>
  readFilePiece(request(path, extra), { cwd, home: dir });

describe("resolveFilePath", () => {
  it("resolves absolute, home and relative paths", () => {
    expect(resolveFilePath("/etc/hosts", { home: "/h" })).toBe("/etc/hosts");
    expect(resolveFilePath("~/a/b.ts", { home: "/h" })).toBe("/h/a/b.ts");
    expect(resolveFilePath("~", { home: "/h" })).toBe("/h");
    expect(resolveFilePath("src/../x.ts", { home: "/h", cwd: "/p" })).toBe("/p/x.ts");
    expect(resolveFilePath("x.ts", { home: "/h", cwd: "file:///p%20q/" })).toBe("/p q/x.ts");
  });
  it("can't place a relative path without the session's folder", () => {
    expect(resolveFilePath("src/x.ts", { home: "/h" })).toBeNull();
    expect(resolveFilePath("src/x.ts", { home: "/h", cwd: "relative" })).toBeNull();
    expect(resolveFilePath("~other/x", { home: "/h", cwd: "/p" })).toBe("/p/~other/x");
  });
});

describe("readFilePiece", () => {
  it("reads a text file relative to the session's folder", async () => {
    writeFileSync(join(dir, "a.ts"), "hello\nworld\n");
    const reply = await read("a.ts", {}, dir);
    expect(reply).toMatchObject({
      type: "file.data",
      reqId: "r1",
      path: join(dir, "a.ts"),
      kind: "text",
      size: 12,
      offset: 0,
    });
    expect(reply.type === "file.data" && new TextDecoder().decode(reply.bytes)).toBe(
      "hello\nworld\n",
    );
  });

  it("reads home paths, and pieces at an offset under the same version", async () => {
    writeFileSync(join(dir, "b.txt"), "0123456789");
    const first = await read("~/b.txt", { length: 4 });
    expect(first.type).toBe("file.data");
    if (first.type !== "file.data") return;
    const second = await read("~/b.txt", { offset: 4, length: 4, version: first.version });
    expect(second.type === "file.data" && new TextDecoder().decode(second.bytes)).toBe("4567");
    // An offset at or past the end is an empty piece, not an error.
    const end = await read("~/b.txt", { offset: 10, length: 4, version: first.version });
    expect(end.type === "file.data" && end.bytes.byteLength).toBe(0);
  });

  it("says the file changed when its version did", async () => {
    writeFileSync(join(dir, "c.txt"), "one");
    expect(await read("~/c.txt", { offset: 0, length: 4, version: "nope" })).toEqual({
      type: "file.error",
      reqId: "r1",
      error: "changed",
    });
  });

  it("sends a long text file's first part only", async () => {
    writeFileSync(join(dir, "big.log"), Buffer.alloc(FILE_LIMITS.textBytes + 10, 97));
    const first = await read("~/big.log");
    expect(first).toMatchObject({ kind: "text", size: FILE_LIMITS.textBytes + 10 });
    if (first.type !== "file.data") return;
    const past = await read("~/big.log", {
      offset: FILE_LIMITS.textBytes - 4,
      length: 64,
      version: first.version,
    });
    expect(past.type === "file.data" && past.bytes.byteLength).toBe(4);
  });

  it("reads a picture by its extension and signature", async () => {
    writeFileSync(join(dir, "shot.png"), PNG);
    expect(await read("~/shot.png")).toMatchObject({
      type: "file.data",
      kind: "image",
      mime: "image/png",
      size: PNG.byteLength,
    });
  });

  it("refuses a picture whose bytes aren't one", async () => {
    writeFileSync(join(dir, "fake.png"), "just text");
    expect(await read("~/fake.png")).toMatchObject({ error: "binary" });
  });

  it("refuses a picture over the limit before reading it", async () => {
    const path = join(dir, "huge.jpg");
    writeFileSync(path, "");
    // A sparse file: big on paper, nothing to write.
    const { truncateSync } = await import("node:fs");
    truncateSync(path, FILE_LIMITS.imageBytes + 1);
    expect(await read("~/huge.jpg")).toMatchObject({ error: "too-large" });
  });

  it("refuses binary files", async () => {
    writeFileSync(join(dir, "a.out"), Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2]));
    expect(await read("~/a.out")).toMatchObject({ error: "binary" });
  });

  it("refuses a symlink to a device, after following it", async () => {
    symlinkSync("/dev/zero", join(dir, "zero.txt"));
    expect(await read("~/zero.txt")).toMatchObject({ error: "not-file" });
    expect(await read("/dev/null")).toMatchObject({ error: "not-file" });
  });

  it("refuses a symlink loop as not a file", async () => {
    symlinkSync(join(dir, "loop-b"), join(dir, "loop-a"));
    symlinkSync(join(dir, "loop-a"), join(dir, "loop-b"));
    expect(await read("~/loop-a")).toMatchObject({ error: "not-file" });
  });

  it("follows a symlink to a regular file", async () => {
    writeFileSync(join(dir, "real.md"), "# hi");
    symlinkSync(join(dir, "real.md"), join(dir, "link.md"));
    expect(await read("~/link.md")).toMatchObject({ kind: "text", path: join(dir, "real.md") });
  });

  it("names missing files, folders and unreadable files", async () => {
    expect(await read("~/nope.ts")).toMatchObject({ error: "missing" });
    expect(await read("~/nope/deeper.ts")).toMatchObject({ error: "missing" });
    mkdirSync(join(dir, "sub"));
    expect(await read("~/sub")).toMatchObject({ error: "directory" });
    expect(await read("src/x.ts")).toMatchObject({ error: "no-folder" });
    if (process.getuid?.() !== 0) {
      writeFileSync(join(dir, "secret.txt"), "x");
      chmodSync(join(dir, "secret.txt"), 0o000);
      expect(await read("~/secret.txt")).toMatchObject({ error: "denied" });
    }
  });

  it("never blocks on a named pipe", async () => {
    const { execFileSync } = await import("node:child_process");
    execFileSync("mkfifo", [join(dir, "pipe")]);
    expect(await read("~/pipe")).toMatchObject({ error: "not-file" });
  });
});

describe("FileReads", () => {
  it("answers busy past the per-phone limit, and frees slots as reads end", async () => {
    writeFileSync(join(dir, "a.txt"), "a");
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const reads = new FileReads({ home: dir, before: () => gate });
    const pending = Array.from({ length: FILE_LIMITS.inFlight }, (_, i) =>
      reads.read(request("~/a.txt", { reqId: `r${i}` }), undefined),
    );
    expect(await reads.read(request("~/a.txt", { reqId: "over" }), undefined)).toEqual({
      type: "file.error",
      reqId: "over",
      error: "busy",
    });
    release();
    for (const reply of await Promise.all(pending)) expect(reply.type).toBe("file.data");
    expect((await reads.read(request("~/a.txt"), undefined)).type).toBe("file.data");
  });

  it("serves at most three reads at once across every phone, leaving a file thread free", async () => {
    writeFileSync(join(dir, "a.txt"), "a");
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    // Reads stuck, as on a dead network share: two phones' worth.
    const slots = new ReadSlots();
    const one = new FileReads({ home: dir, before: () => gate, slots });
    const two = new FileReads({ home: dir, before: () => gate, slots });
    const pending = [
      one.read(request("~/a.txt", { reqId: "a" }), undefined),
      one.read(request("~/a.txt", { reqId: "b" }), undefined),
      two.read(request("~/a.txt", { reqId: "c" }), undefined),
    ];
    for (const reads of [one, two])
      expect(await reads.read(request("~/a.txt", { reqId: "over" }), undefined)).toMatchObject({
        error: "busy",
      });
    release();
    for (const reply of await Promise.all(pending)) expect(reply.type).toBe("file.data");
    expect((await two.read(request("~/a.txt"), undefined)).type).toBe("file.data");
  });
});
