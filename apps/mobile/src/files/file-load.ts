import {
  FILE_LIMITS,
  type FileError,
  type FileMessageOf,
  fileServedBytes,
} from "@shellbell/protocol";

type FileReply = FileMessageOf<"file.data"> | FileMessageOf<"file.error">;
export type ReadPiece = (
  request: Omit<FileMessageOf<"file.read">, "type" | "reqId">,
) => Promise<FileReply>;

export type LoadedFile =
  | {
      readonly kind: "text";
      readonly path: string;
      readonly size: number;
      readonly text: string;
      /** The file is longer than what the computer sends; this is its start. */
      readonly truncated: boolean;
    }
  | {
      readonly kind: "image";
      readonly path: string;
      readonly size: number;
      /** A `data:` address the image view loads, never a remote one. */
      readonly uri: string;
    }
  | {
      readonly kind: "pdf";
      readonly path: string;
      readonly size: number;
      /** The whole file, handed to the PDF page piece by piece. */
      readonly bytes: Uint8Array;
    };

/** Why the viewer shows a message instead of the file: the computer's reason, or no answer. */
export type FileLoadError = FileError | "offline";
export type FileLoad =
  | { readonly ok: true; readonly file: LoadedFile }
  | { readonly ok: false; readonly error: FileLoadError };

/** The viewer's plain words for each reason. */
export function fileErrorText(error: FileLoadError, name: string): string {
  switch (error) {
    case "missing":
      return `This file isn’t on ${name}. It may have moved, or the path may be wrong.`;
    case "directory":
      return "This is a folder. Shellbell shows files, not folders.";
    case "not-file":
      return "This isn’t a regular file, so Shellbell can’t show it.";
    case "denied":
      return `${name} didn’t allow Shellbell to read this file.`;
    case "too-large":
      return "This file is too big to show here. Pictures up to 10 MB and PDFs up to 20 MB open in Shellbell.";
    case "binary":
      return "Shellbell can only show text files, PDFs and pictures (PNG, JPEG, GIF and WebP).";
    case "changed":
      return "The file changed while it was loading. Try again.";
    case "no-folder":
      return "Shellbell doesn’t know which folder this session is in, so it can’t find this file.";
    case "busy":
      return `${name} is busy reading other files. Try again in a moment.`;
    case "failed":
      return `${name} couldn’t read this file. Try again.`;
    case "offline":
      return `No answer from ${name}. Check the connection and try again.`;
  }
}

/**
 * For a load the connection ended while the computer still can't be reached: nothing to press,
 * since the viewer loads the file by itself when the computer is back.
 */
export function fileWaitingText(name: string): string {
  return `Lost the connection to ${name}. This file will load when it’s back.`;
}

/** Whether trying again can help. */
export function canRetry(error: FileLoadError): boolean {
  return error === "changed" || error === "busy" || error === "failed" || error === "offline";
}

/** Bytes turned to characters at once: as many as a call may safely take as arguments. */
const RUN = 8192;
/** Bytes encoded at once: a multiple of three, so each part's base64 stands alone. */
const PART = 3 * 64 * RUN;

/**
 * Standard base64, for a `data:` address or a page that takes a file in pieces. The engine's own
 * encoder does the work, on a string of one character a byte: several times faster than
 * encoding here, which matters on the one thread everything else waits for. In parts, so a
 * 10 MB picture never has a second copy of itself as characters.
 */
export function base64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let from = 0; from < bytes.length; from += PART) {
    const end = Math.min(bytes.length, from + PART);
    const runs: string[] = [];
    for (let at = from; at < end; at += RUN)
      runs.push(
        String.fromCharCode.apply(
          null,
          bytes.subarray(at, Math.min(end, at + RUN)) as unknown as number[],
        ),
      );
    parts.push(btoa(runs.join("")));
  }
  return parts.join("");
}

/**
 * What has come of a file whose load didn't finish, held by the viewer between tries: the next
 * one asks only for the pieces still missing, if the file is the same version as before.
 */
export interface FileResume {
  part?: {
    readonly version: string;
    readonly kind: string;
    readonly size: number;
    readonly bytes: Uint8Array;
    /** Where each piece that came starts. */
    readonly got: Set<number>;
  };
}

/**
 * Loads a file piece by piece, keeping `FILE_LIMITS.inFlight` requests out at once. Every piece
 * must come from the same version of the file and fill exactly the range asked for; anything
 * else means it changed under the transfer. A file that changed once, such as a short log just
 * written to, is loaded again from the start before the viewer says so. `cancelled` stops asking
 * for more. `progress` hears how much has come, for a file of more than one piece. `resume`
 * keeps what came when the connection failed, and is carried on from when given again.
 */
export async function loadFile(
  read: ReadPiece,
  sessionId: string,
  path: string,
  cancelled: () => boolean = () => false,
  progress?: (loaded: number, total: number) => void,
  resume: FileResume = {},
): Promise<FileLoad> {
  let load = await loadOnce(read, sessionId, path, cancelled, progress, resume);
  if (!load.ok && load.error === "changed" && !cancelled())
    load = await loadOnce(read, sessionId, path, cancelled, progress, resume);
  // Kept only for a try that the connection ended: a whole file is the viewer's, and one that
  // changed or can't be shown has nothing worth carrying on from. Never for text: a long text
  // file's version says only which file it is, so pieces from before and after a rewrite could
  // be joined; and text is a megabyte at most, soon read again.
  if (
    load.ok ||
    (load.error !== "offline" && load.error !== "busy") ||
    resume.part?.kind === "text"
  )
    resume.part = undefined;
  return load;
}

/** The most the computer sends of a file of each kind. */
const MOST_BYTES = {
  text: FILE_LIMITS.textBytes,
  image: FILE_LIMITS.imageBytes,
  pdf: FILE_LIMITS.pdfBytes,
} as const;

async function loadOnce(
  read: ReadPiece,
  sessionId: string,
  path: string,
  cancelled: () => boolean,
  progress: ((loaded: number, total: number) => void) | undefined,
  resume: FileResume,
): Promise<FileLoad> {
  const piece = FILE_LIMITS.chunkBytes;
  // Reads from a viewer just closed may still hold the computer's slots; wait them out. Null
  // once cancelled.
  const readPiece = async (request: Parameters<ReadPiece>[0]): Promise<FileReply | null> => {
    let reply = await read(request);
    for (let tries = 0; reply.type === "file.error" && reply.error === "busy" && tries < 3; ) {
      tries++;
      await new Promise((done) => setTimeout(done, 200 * tries));
      if (cancelled()) return null;
      reply = await read(request);
    }
    return reply;
  };
  let first: FileReply | null;
  try {
    first = await readPiece({ sessionId, path, offset: 0, length: piece });
  } catch {
    return { ok: false, error: "offline" };
  }
  // Closed, or on to another file, while this was asked for: nothing of it is kept or told.
  if (!first || cancelled()) return { ok: false, error: "offline" };
  if (first.type === "file.error") return { ok: false, error: first.error };
  const served = fileServedBytes(first.kind, first.size);
  // Room is made for the size the computer states: never for more than it may send.
  if (served > MOST_BYTES[first.kind]) return { ok: false, error: "too-large" };
  if (first.offset !== 0 || first.bytes.byteLength !== Math.min(piece, served))
    return { ok: false, error: "changed" };
  const before = resume.part;
  const same =
    before?.version === first.version && before.kind === first.kind && before.size === first.size;
  const bytes = same ? before.bytes : new Uint8Array(served);
  const got = same ? before.got : new Set<number>();
  resume.part = { version: first.version, kind: first.kind, size: first.size, bytes, got };
  bytes.set(first.bytes);
  got.add(0);
  let loaded = 0;
  for (const offset of got) loaded += Math.min(piece, served - offset);
  if (served > piece) progress?.(loaded, served);
  const offsets: number[] = [];
  for (let offset = piece; offset < served; offset += piece)
    if (!got.has(offset)) offsets.push(offset);
  let failure: FileLoadError | null = null;
  const worker = async () => {
    for (;;) {
      const offset = offsets.shift();
      if (offset === undefined || failure || cancelled()) return;
      const length = Math.min(piece, served - offset);
      let reply: FileReply | null;
      try {
        reply = await readPiece({ sessionId, path, offset, length, version: first.version });
        if (!reply) return;
      } catch {
        failure ??= "offline";
        return;
      }
      if (reply.type === "file.error") failure ??= reply.error;
      else if (
        reply.version !== first.version ||
        reply.offset !== offset ||
        reply.bytes.byteLength !== length
      )
        failure ??= "changed";
      else {
        bytes.set(reply.bytes, offset);
        got.add(offset);
        loaded += length;
        // Not for a try that has already failed: the count would go on up, then fall back.
        if (!failure && !cancelled()) progress?.(loaded, served);
      }
    }
  };
  await Promise.all(Array.from({ length: FILE_LIMITS.viewerInFlight }, worker));
  if (failure) return { ok: false, error: failure };
  if (cancelled()) return { ok: false, error: "offline" };
  if (first.kind === "image")
    return {
      ok: true,
      file: {
        kind: "image",
        path: first.path,
        size: first.size,
        uri: `data:${first.mime};base64,${base64(bytes)}`,
      },
    };
  if (first.kind === "pdf")
    return { ok: true, file: { kind: "pdf", path: first.path, size: first.size, bytes } };
  return {
    ok: true,
    file: {
      kind: "text",
      path: first.path,
      size: first.size,
      // A cut at the limit can split a character; the decoder marks it rather than failing.
      text: new TextDecoder().decode(bytes),
      truncated: first.size > served,
    },
  };
}

/** A size as people read it: `512 bytes`, `14 KB`, `3.2 MB`. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

/** Lines of a text file, without the empty one after a final newline. */
export function fileLines(text: string): string[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

/** One row of the viewer: a line, or the next part of a line too long for one row. */
export interface DisplayRow {
  /** The line's number, on its first row only. */
  readonly line: number | null;
  readonly text: string;
}

/** The longest row, in characters: a minified file's one huge line splits across rows. */
export const ROW_CHARS = 2000;

/** The viewer's rows, and the row each line starts on (for jumping to a line). */
export function displayRows(
  lines: readonly string[],
  max = ROW_CHARS,
): { rows: DisplayRow[]; startOf: (line: number) => number } {
  const rows: DisplayRow[] = [];
  const starts: number[] = [];
  lines.forEach((text, index) => {
    starts.push(rows.length);
    if (text.length <= max) rows.push({ line: index + 1, text });
    else
      for (let from = 0; from < text.length; from += max)
        rows.push({ line: from === 0 ? index + 1 : null, text: text.slice(from, from + max) });
  });
  return {
    rows,
    startOf: (line) => starts[Math.min(Math.max(line, 1), starts.length) - 1] ?? 0,
  };
}

/** Prose files read better wrapped; code keeps its columns and scrolls sideways. */
export function wrapsByDefault(path: string): boolean {
  return /\.(?:md|markdown|txt|text|log|rst|adoc|org)$/i.test(path) || !/\.[^/]+$/.test(path);
}
