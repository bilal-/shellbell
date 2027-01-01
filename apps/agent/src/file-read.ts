import * as fs from "node:fs/promises";
import { constants, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve, sep } from "node:path";
import {
  FILE_LIMITS,
  type FileError,
  type FileKind,
  type FileMessageOf,
  fileServedBytes,
} from "@shellbell/protocol";

type FileReply = FileMessageOf<"file.data"> | FileMessageOf<"file.error">;
type ImageType = NonNullable<FileMessageOf<"file.data">["mime"]>;

/** Pictures the phone shows, by extension; a `.pdf` is a PDF; anything else is text if it has
 * no NUL bytes. */
const IMAGE_TYPES: Readonly<Record<string, ImageType>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
/** How a PDF starts. Readers allow junk before it; one that needs that isn't shown. */
const PDF_SIGNATURE = "%PDF-";
/** How much of a file's start decides whether it is text, as `file` and Git do. */
const SNIFF_BYTES = 8_192;

function isSignature(type: ImageType, head: Uint8Array): boolean {
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  switch (type) {
    case "image/png":
      return head[0] === 0x89 && ascii(1, 4) === "PNG";
    case "image/jpeg":
      return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case "image/gif":
      return ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a";
    case "image/webp":
      return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
  }
}

/** A session's folder as a path; Codex reports it as a `file://` URL. */
function folderOf(cwd: string | undefined): string | null {
  if (!cwd) return null;
  let folder = cwd;
  const url = /^file:\/\/(?:localhost)?(\/.*)$/.exec(cwd);
  if (url) {
    try {
      folder = decodeURIComponent(url[1]!);
    } catch {
      return null;
    }
  }
  return isAbsolute(folder) ? folder : null;
}

/**
 * Where a path the agent wrote points: absolute as is, `~` and `~/…` under the home folder, and
 * anything else under the session's folder. Null when that folder isn't known.
 */
export function resolveFilePath(
  path: string,
  where: { home: string; cwd?: string | undefined },
): string | null {
  if (path === "~") return resolve(where.home);
  if (path.startsWith("~/")) return resolve(join(where.home, path.slice(2)));
  if (isAbsolute(path)) return resolve(path);
  const folder = folderOf(where.cwd);
  return folder === null ? null : resolve(folder, path);
}

function errorOf(err: unknown): FileError {
  switch ((err as NodeJS.ErrnoException | null)?.code) {
    case "ENOENT":
    case "ENOTDIR":
    case "ENAMETOOLONG":
      return "missing";
    case "EACCES":
    case "EPERM":
      return "denied";
    case "EISDIR":
      return "directory";
    // A symlink loop, or one swapped in after `realpath` and refused by O_NOFOLLOW.
    case "ELOOP":
    case "EMLINK":
    // A socket can't be opened as a file; some devices refuse too.
    case "ENXIO":
    case "ENODEV":
    case "EOPNOTSUPP":
      return "not-file";
    default:
      return "failed";
  }
}

async function readAt(file: FileHandle, position: number, length: number): Promise<Uint8Array> {
  const buffer = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(buffer, filled, length - filled, position + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/** The file calls a read makes; tests swap in ones that stall, as a dead network share does. */
export interface FileIo {
  realpath: (path: string) => Promise<string>;
  lstat: typeof fs.lstat;
  open: (path: string, flags: number) => Promise<FileHandle>;
}

const NODE_IO: FileIo = { realpath: fs.realpath, lstat: fs.lstat, open: fs.open };

/** A real path as compared against a private folder: macOS folders ignore case by default. */
const comparable = (path: string) => (process.platform === "darwin" ? path.toLowerCase() : path);

/**
 * Whether `real`, a path with every link resolved, is one of `folders` or inside one. Each folder
 * is resolved the same way when it exists, so a link into one, or another spelling of it, can't
 * slip past.
 */
async function inPrivateFolder(
  real: string,
  folders: readonly string[],
  io: FileIo,
): Promise<boolean> {
  const path = comparable(real);
  for (const folder of folders) {
    const resolved = await io.realpath(folder).catch(() => resolve(folder));
    for (const candidate of new Set([comparable(resolved), comparable(resolve(folder))]))
      if (
        path === candidate ||
        path.startsWith(candidate.endsWith(sep) ? candidate : candidate + sep)
      )
        return true;
  }
  return false;
}

/**
 * Reads one piece of a file for the phone's viewer. Read-only, regular files only, checked on
 * the opened file after every symlink is resolved, so a link to a device or pipe is refused and
 * a swap after the check can't change what is read. Pictures over their limit are refused
 * before any byte is read; text is sent up to its limit. Neither paths nor content are logged.
 * Once `signal` aborts, the read stops at its next step and closes the file.
 *
 * The viewer reads what the owner's account can, as the phone's own shell already can, except
 * Shellbell's own `refused` folders (its keys, pairings and agent hook scripts): those are
 * refused by their real path, so neither a link nor a file link's misleading label shows them.
 */
export async function readFilePiece(
  request: FileMessageOf<"file.read">,
  where: { home: string; cwd?: string | undefined },
  options: { signal?: AbortSignal; io?: FileIo; refused?: readonly string[] } = {},
): Promise<FileReply> {
  const io = options.io ?? NODE_IO;
  // Each step of a read whose answer is no longer wanted stops here; `finally` closes the file.
  const step = async <T>(work: Promise<T>): Promise<T> => {
    const value = await work;
    options.signal?.throwIfAborted();
    return value;
  };
  const fail = (error: FileError): FileReply => ({
    type: "file.error",
    reqId: request.reqId,
    error,
  });
  const target = resolveFilePath(request.path, where);
  if (target === null) return fail("no-folder");
  let file: FileHandle | null = null;
  try {
    const real = await step(io.realpath(target));
    if (real.length > FILE_LIMITS.pathChars) return fail("failed");
    if (options.refused?.length && (await step(inPrivateFolder(real, options.refused, io))))
      return fail("denied");
    // Checked before opening, so a device's driver is never opened at all; checked again on the
    // open file below, in case the path changed in between.
    const before = await step(io.lstat(real));
    if (before.isDirectory()) return fail("directory");
    if (!before.isFile()) return fail("not-file");
    // Non-blocking, so opening a pipe doesn't wait for a writer; no-follow, so a link swapped in
    // after `realpath` is refused rather than followed.
    file = await io.open(
      real,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY | constants.O_NOFOLLOW,
    );
    options.signal?.throwIfAborted();
    const stat = await step(file.stat({ bigint: true }));
    if (stat.isDirectory()) return fail("directory");
    if (!stat.isFile()) return fail("not-file");
    if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) return fail("not-file");
    const size = Number(stat.size);
    const extension = extname(real).toLowerCase();
    const mime = IMAGE_TYPES[extension];
    const kind: FileKind = mime ? "image" : extension === ".pdf" ? "pdf" : "text";
    // Which file this is and, while all of it is shown, its size and last change: a piece from
    // any other version would mix two files. A text file at or past the shown limit is its
    // identity alone, so a log still growing past what the phone shows loads in pieces; a
    // replacement (another inode) or a cut below the limit still reads as changed.
    const version =
      kind === "text" && size >= FILE_LIMITS.textBytes
        ? `${stat.dev}-${stat.ino}-${FILE_LIMITS.textBytes}+`
        : `${stat.dev}-${stat.ino}-${stat.size}-${stat.mtimeNs}`;
    if (request.version !== undefined && request.version !== version) return fail("changed");
    if (kind === "image" && size > FILE_LIMITS.imageBytes) return fail("too-large");
    if (kind === "pdf" && size > FILE_LIMITS.pdfBytes) return fail("too-large");
    const head = await step(readAt(file, 0, Math.min(SNIFF_BYTES, size)));
    const known =
      kind === "pdf"
        ? String.fromCharCode(...head.subarray(0, PDF_SIGNATURE.length)) === PDF_SIGNATURE
        : mime
          ? isSignature(mime, head)
          : !head.includes(0);
    if (!known) return fail("binary");
    const end = fileServedBytes(kind, size);
    const from = Math.min(request.offset, end);
    const bytes = await step(readAt(file, from, Math.min(request.length, end - from)));
    if (kind === "text" && bytes.includes(0)) return fail("binary");
    return {
      type: "file.data",
      reqId: request.reqId,
      path: real,
      kind,
      ...(mime && { mime }),
      size,
      version,
      offset: from,
      bytes,
    };
  } catch (err) {
    return fail(errorOf(err));
  } finally {
    await file?.close().catch(() => {});
  }
}

/**
 * Reads served at once across every phone. Each holds one of Node's four file threads while it
 * waits on the disk: fewer than four leaves the service a thread for its own file work.
 */
const READS_AT_ONCE = 3;

/**
 * How long a read may wait on the disk before the phone is told it failed: under the phone's own
 * 20 s wait, so the phone hears why. A file on a dead network share, or a cloud file still
 * downloading, can hold `open` or `read` far longer.
 */
export const READ_DEADLINE_MS = 15_000;

/** Reads past their deadline still holding a file thread, whatever their paths. */
function stuckReads(stuck: ReadonlyMap<string, number>): number {
  let total = 0;
  for (const count of stuck.values()) total += count;
  return total;
}

/**
 * The computer's read slots, shared by every phone's `FileReads`, and the reads that ran past
 * their deadline. Those give their slot back, since the phone has its answer, but Node can't
 * cancel them: each still holds a file thread until the disk answers.
 */
export class ReadSlots {
  private used = 0;
  /** Each path with reads past their deadline, and how many. */
  readonly stuck = new Map<string, number>();

  take(): boolean {
    if (this.used + stuckReads(this.stuck) >= READS_AT_ONCE) return false;
    this.used += 1;
    return true;
  }

  give(): void {
    this.used -= 1;
  }
}

/**
 * One phone's file reads: at most `FILE_LIMITS.inFlight` at once, and no more than the computer's
 * shared `slots` allow; the rest are answered busy. A read past its deadline is answered failed,
 * and while it is still stuck, a new read of the same path is refused rather than sent to wait
 * behind it on another thread. A stuck read still holds a thread, so it counts against the
 * shared slots until the disk answers.
 */
export class FileReads {
  private running = 0;
  private readonly stuck: Map<string, number>;

  constructor(
    private readonly options: {
      home?: string;
      /** Tests hold reads open here. */
      before?: () => Promise<void>;
      slots?: ReadSlots;
      deadlineMs?: number;
      io?: FileIo;
      /** Shellbell's own folders, never read for a phone (see `readFilePiece`). */
      refused?: readonly string[];
    } = {},
  ) {
    this.stuck = options.slots?.stuck ?? new Map();
  }

  async read(request: FileMessageOf<"file.read">, cwd: string | undefined): Promise<FileReply> {
    const fail = (error: FileError): FileReply => ({
      type: "file.error",
      reqId: request.reqId,
      error,
    });
    const where = { home: this.options.home ?? homedir(), cwd };
    const path = resolveFilePath(request.path, where);
    if (path !== null && this.stuck.has(path)) return fail("failed");
    if (stuckReads(this.stuck) >= READS_AT_ONCE) return fail("busy");
    if (this.running >= FILE_LIMITS.inFlight || this.options.slots?.take() === false)
      return fail("busy");
    this.running += 1;
    const abort = new AbortController();
    const work = (async () => {
      await this.options.before?.();
      return readFilePiece(request, where, {
        signal: abort.signal,
        io: this.options.io,
        refused: this.options.refused,
      });
    })();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<null>((expire) => {
      timer = setTimeout(() => expire(null), this.options.deadlineMs ?? READ_DEADLINE_MS);
    });
    try {
      const reply = await Promise.race([work, deadline]);
      if (reply) return reply;
      // Too late: the phone gets its answer now, and the read stops at its next step, closing
      // its file; its result is never sent.
      abort.abort();
      if (path !== null) {
        this.stuck.set(path, (this.stuck.get(path) ?? 0) + 1);
        const unstuck = () => {
          const left = (this.stuck.get(path) ?? 1) - 1;
          if (left > 0) this.stuck.set(path, left);
          else this.stuck.delete(path);
        };
        work.then(unstuck, unstuck);
      }
      return fail("failed");
    } finally {
      clearTimeout(timer);
      this.running -= 1;
      this.options.slots?.give();
    }
  }
}
