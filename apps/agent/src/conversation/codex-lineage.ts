import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { TRANSCRIPT_LINE_BYTES } from "./transcript-jsonl.js";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ID = new RegExp(`^${UUID}$`, "i");
const FILE = new RegExp(
  `^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${UUID})(?:_(${UUID}))?\\.jsonl$`,
  "i",
);
const DAY_MS = 24 * 60 * 60 * 1000;
/** Each time the owner goes back to an earlier message adds one file; a chat with more is not read. */
const MAX_FILES = 64;

/**
 * The thread a Codex file belongs to, and the file's own ID. They differ once the owner went back
 * to an earlier message: Codex then starts another file for the same thread.
 */
export function codexRollout(name: string): { thread: string; rollout: string } | null {
  const match = FILE.exec(name);
  if (!match) return null;
  const thread = match[1]!.toLowerCase();
  return { thread, rollout: match[2]?.toLowerCase() ?? thread };
}

/** When a Codex ID was made: its IDs are UUIDv7, whose first twelve hex digits say so. */
function madeAt(id: string): number | null {
  return ID.test(id) && id[14] === "7"
    ? Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16)
    : null;
}

/**
 * The folders, by local day, a Codex file with this ID can be in, likeliest first. A day either
 * side allows for a clock change.
 */
export function codexDays(id: string): string[] {
  const made = madeAt(id);
  return made === null ? [] : [0, -1, 1].map((days) => localDay(made + days * DAY_MS));
}
function localDay(time: number): string {
  const date = new Date(time);
  const pad = (n: number) => String(n).padStart(2, "0");
  return join(String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate()));
}

/**
 * Changes when Codex starts a file, which it puts in today's folder. Going back to an earlier
 * message leaves the thread's old file as it was, so nothing about that file says so.
 */
export async function newestFiles(root: string): Promise<string> {
  const today = localDay(Date.now());
  const stat = await lstat(join(root, today)).catch(() => null);
  return `${today} ${stat?.mtimeMs ?? ""}`;
}

/** Of one thread's files, the one Codex made last and so writes to; null when that isn't proven. */
export function newestRollout(paths: readonly string[], name: (path: string) => string) {
  const files = paths.map((path) => ({ path, id: codexRollout(name(path))?.rollout ?? "" }));
  if (files.some(({ id }) => madeAt(id) === null)) return null;
  // The rest of a UUIDv7 orders IDs made in the same millisecond.
  files.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return files[0]!.id === files[1]?.id ? null : files[0]!.path;
}

/** The beginning of an earlier file, which a later one goes on from. Codex never rewrites it. */
export interface CodexSpan {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
  readonly bytes: number;
}
export type CodexLineage =
  /** The file holds its whole conversation. */
  | { readonly status: "whole" }
  /** Its first line isn't written yet. */
  | { readonly status: "unwritten" }
  /** It goes on from files that aren't here or can't be read. */
  | { readonly status: "missing" }
  /** `head` is the length of its first line; the conversation so far is in `spans`, oldest first. */
  | { readonly status: "joined"; readonly head: number; readonly spans: readonly CodexSpan[] };

interface Header {
  readonly length: number;
  readonly id: string;
  readonly base: { readonly rollout: string; readonly bytes: number } | null;
}
async function readHeader(file: FileHandle): Promise<Header | "unwritten" | null> {
  const bytes = Buffer.alloc(TRANSCRIPT_LINE_BYTES + 1);
  try {
    let read = 0;
    let end = -1;
    while (end < 0 && read < bytes.length) {
      const { bytesRead } = await file.read(bytes, read, bytes.length - read, read);
      if (!bytesRead) return "unwritten";
      end = bytes.subarray(0, read + bytesRead).indexOf(10, read);
      read += bytesRead;
    }
    if (end < 0) return null;
    const value = JSON.parse(bytes.toString("utf8", 0, end)) as {
      type?: unknown;
      payload?: {
        id?: unknown;
        history_base?: unknown;
        history_mode?: unknown;
        subagent_history_start_ordinal?: unknown;
      };
    };
    const id = value?.payload?.id;
    if (value?.type !== "session_meta" || typeof id !== "string") return null;
    // A way of keeping history this reader doesn't know: where its rows begin and end is a guess.
    const mode = value.payload!.history_mode;
    if (mode !== undefined && mode !== "legacy" && mode !== "paginated") return null;
    if (value.payload!.subagent_history_start_ordinal != null) return null;
    const length = end + 1;
    const base = value.payload!.history_base as
      | { thread_id?: unknown; end_byte_offset?: unknown }
      | null
      | undefined;
    if (base == null) return { length, id: id.toLowerCase(), base: null };
    // Codex kept the field's name from when a thread had one file: this is a file's ID.
    const { thread_id: rollout, end_byte_offset: until } = base;
    if (typeof rollout !== "string" || !ID.test(rollout)) return null;
    if (!Number.isSafeInteger(until) || (until as number) < 1) return null;
    return {
      length,
      id: id.toLowerCase(),
      base: { rollout: rollout.toLowerCase(), bytes: until as number },
    };
  } finally {
    bytes.fill(0);
  }
}

function regular(stat: Stats): boolean {
  return (
    stat.isFile() &&
    Number.isSafeInteger(stat.size) &&
    (process.getuid === undefined || stat.uid === process.getuid())
  );
}
async function openSpan(path: string): Promise<{ file: FileHandle; stat: Stats }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!regular(stat)) throw new Error("unsafe");
    return { file, stat };
  } catch (error) {
    await file.close().catch(() => {});
    throw error;
  }
}

/** The one file with this ID under Codex's sessions folder, never through a link. */
async function findRollout(root: string, beside: string, rollout: string): Promise<string | null> {
  const found: string[] = [];
  const folders = [...codexDays(rollout).map((day) => join(root, day)), beside, root];
  for (const folder of new Set(folders)) {
    const names = await readdir(folder).catch(() => []);
    for (const name of names)
      if (codexRollout(name)?.rollout === rollout) found.push(join(folder, name));
  }
  if (found.length !== 1 || (await realpath(found[0]!)) !== found[0]) return null;
  return (await lstat(found[0]!)).isFile() ? found[0]! : null;
}

/**
 * What an open Codex file goes on from. Going back to an earlier message, or forking, starts a
 * file that holds only what follows and names where in which file the rest is.
 */
export async function codexLineage(
  root: string,
  path: string,
  file: FileHandle,
): Promise<CodexLineage> {
  // A first line that can't be read is refused by the reader, as in any other file.
  const own = await readHeader(file).catch(() => null);
  if (own === "unwritten") return { status: "unwritten" };
  if (!own?.base) return { status: "whole" };
  const spans: CodexSpan[] = [];
  const seen = new Set<string>();
  try {
    for (let base: Header["base"] = own.base; base; ) {
      if (seen.has(base.rollout) || seen.size >= MAX_FILES) return { status: "missing" };
      seen.add(base.rollout);
      const earlier = await findRollout(root, dirname(path), base.rollout);
      if (!earlier) return { status: "missing" };
      const { file: opened, stat } = await openSpan(earlier);
      try {
        const header = await readHeader(opened);
        if (!header || header === "unwritten" || stat.size < base.bytes)
          return { status: "missing" };
        if (header.id !== codexRollout(basename(earlier))?.thread) return { status: "missing" };
        // It ends with a whole record, or the next file's first one would join its last line.
        const last = Buffer.alloc(1);
        await opened.read(last, 0, 1, base.bytes - 1);
        if (last[0] !== 10) return { status: "missing" };
        spans.unshift({ path: earlier, dev: stat.dev, ino: stat.ino, bytes: base.bytes });
        base = header.base;
      } finally {
        await opened.close();
      }
    }
  } catch {
    // Errors here can name private paths.
    return { status: "missing" };
  }
  return { status: "joined", head: own.length, spans };
}

/** Bytes of an earlier file, or null when it is no longer the file that was found. */
export async function readSpan(
  span: CodexSpan,
  offset: number,
  length: number,
): Promise<Buffer | null> {
  const { file, stat } = await openSpan(span.path);
  try {
    if (stat.dev !== span.dev || stat.ino !== span.ino || stat.size < span.bytes) return null;
    const bytes = Buffer.alloc(Math.min(length, span.bytes - offset));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
    if (bytesRead === bytes.length) return bytes;
    bytes.fill(0);
    return null;
  } finally {
    await file.close();
  }
}
