import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILE_LIMITS, type FileMessageOf } from "@shellbell/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type FileIo,
  FileReads,
  ReadSlots,
  readFilePiece,
  resolveFilePath,
} from "../src/file-read.js";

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

  it("keeps a text file's version while it grows past what is shown", async () => {
    const path = join(dir, "growing.log");
    writeFileSync(path, Buffer.alloc(FILE_LIMITS.textBytes + 10, 97));
    const first = await read("~/growing.log");
    if (first.type !== "file.data") throw new Error("no data");
    appendFileSync(path, "more\n");
    const later = await read("~/growing.log", { offset: 32_768, version: first.version });
    expect(later).toMatchObject({ type: "file.data", size: FILE_LIMITS.textBytes + 15 });
  });

  it("still says a long text file changed when it is cut or replaced", async () => {
    const path = join(dir, "rotated.log");
    writeFileSync(path, Buffer.alloc(FILE_LIMITS.textBytes + 10, 97));
    const first = await read("~/rotated.log");
    if (first.type !== "file.data") throw new Error("no data");
    const again = { offset: 32_768, version: first.version };
    truncateSync(path, 100);
    expect(await read("~/rotated.log", again)).toMatchObject({ error: "changed" });
    // Replaced by a new file of the same size, as a log rotation or an editor's save does.
    rmSync(path);
    writeFileSync(join(dir, "other.log"), Buffer.alloc(FILE_LIMITS.textBytes + 10, 98));
    renameSync(join(dir, "other.log"), path);
    expect(await read("~/rotated.log", again)).toMatchObject({ error: "changed" });
  });

  it("says a short text file changed when it grows, as all of it is shown", async () => {
    const path = join(dir, "short.log");
    writeFileSync(path, "one\n");
    const first = await read("~/short.log");
    if (first.type !== "file.data") throw new Error("no data");
    appendFileSync(path, "two\n");
    expect(await read("~/short.log", { version: first.version })).toMatchObject({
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

  it("reads a PDF whole, by its extension and how it starts", async () => {
    // Binary from its second line on, as PDFs are: NUL bytes don't make it unreadable.
    const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n%"), Buffer.from([0xe2, 0, 0xcf, 0xd3])]);
    writeFileSync(join(dir, "Report.PDF"), pdf);
    const reply = await read("~/Report.PDF");
    expect(reply).toMatchObject({ type: "file.data", kind: "pdf", size: pdf.byteLength });
    expect(reply.type === "file.data" && reply.mime).toBeUndefined();
    expect(reply.type === "file.data" && Buffer.from(reply.bytes).equals(pdf)).toBe(true);
    // Past the text limit it is still sent to its end.
    const long = join(dir, "long.pdf");
    writeFileSync(long, Buffer.concat([pdf, Buffer.alloc(FILE_LIMITS.textBytes, 1)]));
    const tail = await read("~/long.pdf", { offset: FILE_LIMITS.textBytes, length: 64 });
    expect(tail.type === "file.data" && tail.bytes.byteLength).toBe(pdf.byteLength);
  });

  it("refuses a .pdf that isn't one, and one over the limit before reading it", async () => {
    writeFileSync(join(dir, "notes.pdf"), "just text");
    expect(await read("~/notes.pdf")).toMatchObject({ error: "binary" });
    const path = join(dir, "huge.pdf");
    writeFileSync(path, "%PDF-1.7\n");
    const { truncateSync } = await import("node:fs");
    truncateSync(path, FILE_LIMITS.pdfBytes + 1);
    expect(await read("~/huge.pdf")).toMatchObject({ error: "too-large" });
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

  it("never shows Shellbell's own folders, however the path reaches them", async () => {
    const state = join(dir, ".shellbell");
    const helpers = join(dir, ".shellbell-agents");
    mkdirSync(join(state, "keys"), { recursive: true });
    mkdirSync(helpers);
    writeFileSync(join(state, "identity.json"), "{}");
    writeFileSync(join(state, "keys", "pairings.json"), "{}");
    writeFileSync(join(helpers, "claude-session-hook.sh"), "#!/bin/sh");
    const project = join(dir, "project");
    mkdirSync(project);
    // A tracked file that is really a link into the state folder, and one to the folder itself.
    symlinkSync(join(state, "identity.json"), join(project, "arch.md"));
    symlinkSync(state, join(project, "docs"));
    writeFileSync(join(dir, ".shellbell-notes.md"), "# mine");
    writeFileSync(join(project, "README.md"), "# hi");
    const refused = [state, helpers];
    const readAs = (path: string, cwd = project) =>
      readFilePiece(request(path), { cwd, home: dir }, { refused });
    for (const path of [
      "~/.shellbell/identity.json",
      `${state}/keys/../identity.json`,
      "~/.shellbell/keys/pairings.json",
      "~/.shellbell-agents/claude-session-hook.sh",
      "arch.md",
      "docs/identity.json",
      "../.shellbell/identity.json",
    ])
      expect(await readAs(path)).toMatchObject({ type: "file.error", error: "denied" });
    if (process.platform === "darwin")
      expect(await readAs("~/.SHELLBELL/identity.json")).toMatchObject({ error: "denied" });
    // Everything else reads as before, including a name that only starts like the state folder.
    expect(await readAs("README.md")).toMatchObject({ type: "file.data", kind: "text" });
    expect(await readAs("~/.shellbell-notes.md")).toMatchObject({ type: "file.data" });
  });

  it("refuses Shellbell's folder through FileReads too", async () => {
    const state = join(dir, ".shellbell");
    mkdirSync(state);
    writeFileSync(join(state, "identity.json"), "{}");
    writeFileSync(join(dir, "notes.md"), "# hi");
    const reads = new FileReads({ home: dir, refused: [state] });
    expect(await reads.read(request("~/.shellbell/identity.json"), undefined)).toMatchObject({
      error: "denied",
    });
    expect(await reads.read(request("~/notes.md"), undefined)).toMatchObject({ type: "file.data" });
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

  /** File calls whose `open` waits until released, as on a dead network share. */
  function stallingOpen() {
    const opened: Awaited<ReturnType<FileIo["open"]>>[] = [];
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const io: FileIo = {
      realpath: (path) => realpath(path),
      lstat,
      open: async (path, flags) => {
        await gate;
        const file = await open(path, flags);
        opened.push(file);
        return file;
      },
    };
    return { io, opened, release };
  }

  it("answers failed at its deadline, frees the slot, and closes the file the late read opens", async () => {
    writeFileSync(join(dir, "slow.txt"), "slow");
    writeFileSync(join(dir, "fast.txt"), "fast");
    const { io, opened, release } = stallingOpen();
    const slots = new ReadSlots();
    const stalled = new FileReads({ home: dir, slots, io, deadlineMs: 20 });
    expect(await stalled.read(request("~/slow.txt", { reqId: "slow" }), undefined)).toEqual({
      type: "file.error",
      reqId: "slow",
      error: "failed",
    });
    // The slot is back: another phone reads a different file.
    const other = new FileReads({ home: dir, slots });
    for (let i = 0; i < 3; i++)
      expect((await other.read(request("~/fast.txt"), undefined)).type).toBe("file.data");
    // Trying the stuck file again is refused at once, so stuck reads don't pile up.
    expect(await other.read(request("~/slow.txt"), undefined)).toMatchObject({ error: "failed" });
    expect(slots.stuck.size).toBe(1);
    // The disk answers late: the file it opened is closed, and the path can be read again.
    release();
    await new Promise((done) => setTimeout(done, 20));
    expect(opened).toHaveLength(1);
    expect(opened[0]!.fd).toBe(-1);
    expect(slots.stuck.size).toBe(0);
    expect((await other.read(request("~/slow.txt"), undefined)).type).toBe("file.data");
  });

  it("counts each stuck read against the slots, even when they share a path", async () => {
    writeFileSync(join(dir, "slow.txt"), "slow");
    writeFileSync(join(dir, "d.txt"), "d");
    const { io, release } = stallingOpen();
    const slots = new ReadSlots();
    const stalled = new FileReads({ home: dir, slots, io, deadlineMs: 10 });
    // One viewer asks for three pieces of the same file at once, and all three get stuck.
    const pieces = await Promise.all(
      [0, 1, 2].map((i) => stalled.read(request("~/slow.txt", { reqId: `p${i}` }), undefined)),
    );
    for (const piece of pieces) expect(piece).toMatchObject({ error: "failed" });
    expect(slots.stuck.size).toBe(1);
    const other = new FileReads({ home: dir, slots });
    expect(await other.read(request("~/d.txt"), undefined)).toMatchObject({ error: "busy" });
    release();
    await new Promise((done) => setTimeout(done, 20));
    expect((await other.read(request("~/d.txt"), undefined)).type).toBe("file.data");
  });

  it("refuses every read while stuck reads hold as many paths as there are slots", async () => {
    for (const name of ["a", "b", "c", "d"]) writeFileSync(join(dir, `${name}.txt`), name);
    const { io, release } = stallingOpen();
    const slots = new ReadSlots();
    const stalled = new FileReads({ home: dir, slots, io, deadlineMs: 10 });
    for (const name of ["a", "b", "c"])
      expect(await stalled.read(request(`~/${name}.txt`), undefined)).toMatchObject({
        error: "failed",
      });
    const other = new FileReads({ home: dir, slots });
    expect(await other.read(request("~/d.txt"), undefined)).toMatchObject({ error: "busy" });
    release();
    await new Promise((done) => setTimeout(done, 20));
    expect((await other.read(request("~/d.txt"), undefined)).type).toBe("file.data");
  });
});
