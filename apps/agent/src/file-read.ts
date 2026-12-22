import { constants, type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import {
  FILE_LIMITS,
  type FileError,
  type FileKind,
  type FileMessageOf,
  fileServedBytes,
} from "@shellbell/protocol";

type FileReply = FileMessageOf<"file.data"> | FileMessageOf<"file.error">;
type ImageType = NonNullable<FileMessageOf<"file.data">["mime"]>;

/** Pictures the phone shows, by extension; anything else is text if it has no NUL bytes. */
const IMAGE_TYPES: Readonly<Record<string, ImageType>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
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

/**
 * Reads one piece of a file for the phone's viewer. Read-only, regular files only, checked on
 * the opened file after every symlink is resolved, so a link to a device or pipe is refused and
 * a swap after the check can't change what is read. Pictures over their limit are refused
 * before any byte is read; text is sent up to its limit. Neither paths nor content are logged.
 */
export async function readFilePiece(
  request: FileMessageOf<"file.read">,
  where: { home: string; cwd?: string | undefined },
): Promise<FileReply> {
  const fail = (error: FileError): FileReply => ({
    type: "file.error",
    reqId: request.reqId,
    error,
  });
  const target = resolveFilePath(request.path, where);
  if (target === null) return fail("no-folder");
  let file: FileHandle | null = null;
  try {
    const real = await realpath(target);
    if (real.length > FILE_LIMITS.pathChars) return fail("failed");
    // Checked before opening, so a device's driver is never opened at all; checked again on the
    // open file below, in case the path changed in between.
    const before = await lstat(real);
    if (before.isDirectory()) return fail("directory");
    if (!before.isFile()) return fail("not-file");
    // Non-blocking, so opening a pipe doesn't wait for a writer; no-follow, so a link swapped in
    // after `realpath` is refused rather than followed.
    file = await open(
      real,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY | constants.O_NOFOLLOW,
    );
    const stat = await file.stat({ bigint: true });
    if (stat.isDirectory()) return fail("directory");
    if (!stat.isFile()) return fail("not-file");
    if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) return fail("not-file");
    const size = Number(stat.size);
    const version = `${stat.dev}-${stat.ino}-${stat.size}-${stat.mtimeNs}`;
    if (request.version !== undefined && request.version !== version) return fail("changed");
    const mime = IMAGE_TYPES[extname(real).toLowerCase()];
    const kind: FileKind = mime ? "image" : "text";
    if (kind === "image" && size > FILE_LIMITS.imageBytes) return fail("too-large");
    const head = await readAt(file, 0, Math.min(SNIFF_BYTES, size));
    if (mime ? !isSignature(mime, head) : head.includes(0)) return fail("binary");
    const end = fileServedBytes(kind, size);
    const from = Math.min(request.offset, end);
    const bytes = await readAt(file, from, Math.min(request.length, end - from));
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
 * waits on the disk, and one stuck on a dead network share or a cloud file still downloading may
 * hold it for long: fewer than four leaves the service a thread for its own file work.
 */
const READS_AT_ONCE = 3;

/** The computer's read slots, shared by every phone's `FileReads`. */
export class ReadSlots {
  private used = 0;

  take(): boolean {
    if (this.used >= READS_AT_ONCE) return false;
    this.used += 1;
    return true;
  }

  give(): void {
    this.used -= 1;
  }
}

/**
 * One phone's file reads: at most `FILE_LIMITS.inFlight` at once, and no more than the computer's
 * shared `slots` allow; the rest are answered busy.
 */
export class FileReads {
  private running = 0;

  constructor(
    private readonly options: {
      home?: string;
      /** Tests hold reads open here. */
      before?: () => Promise<void>;
      slots?: ReadSlots;
    } = {},
  ) {}

  async read(request: FileMessageOf<"file.read">, cwd: string | undefined): Promise<FileReply> {
    if (this.running >= FILE_LIMITS.inFlight || this.options.slots?.take() === false)
      return { type: "file.error", reqId: request.reqId, error: "busy" };
    this.running += 1;
    try {
      await this.options.before?.();
      return await readFilePiece(request, { home: this.options.home ?? homedir(), cwd });
    } finally {
      this.running -= 1;
      this.options.slots?.give();
    }
  }
}
