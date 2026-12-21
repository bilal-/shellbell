import {
  FILE_LIMITS,
  type FileError,
  type FileMessageOf,
  fileServedBytes,
  toBase64Url,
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
      return "This picture is too big to show here. Pictures up to 10 MB open in Shellbell.";
    case "binary":
      return "Shellbell can only show text files and pictures (PNG, JPEG, GIF and WebP).";
    case "changed":
      return "The file changed while it was loading. Try again.";
    case "no-folder":
      return "Shellbell doesn’t know which folder this session is in, so it can’t find this file.";
    case "busy":
    case "failed":
      return `${name} couldn’t read this file. Try again.`;
    case "offline":
      return `No answer from ${name}. Check the connection and try again.`;
  }
}

/** Whether trying again can help. */
export function canRetry(error: FileLoadError): boolean {
  return error === "changed" || error === "busy" || error === "failed" || error === "offline";
}

function base64(bytes: Uint8Array): string {
  const url = toBase64Url(bytes).replace(/-/g, "+").replace(/_/g, "/");
  return url + "=".repeat((4 - (url.length % 4)) % 4);
}

/**
 * Loads a file piece by piece, keeping `FILE_LIMITS.inFlight` requests out at once. Every piece
 * must come from the same version of the file and fill exactly the range asked for; anything
 * else means it changed under the transfer. `cancelled` stops asking for more.
 */
export async function loadFile(
  read: ReadPiece,
  sessionId: string,
  path: string,
  cancelled: () => boolean = () => false,
): Promise<FileLoad> {
  const piece = FILE_LIMITS.chunkBytes;
  let first: FileReply;
  try {
    first = await read({ sessionId, path, offset: 0, length: piece });
  } catch {
    return { ok: false, error: "offline" };
  }
  if (first.type === "file.error") return { ok: false, error: first.error };
  const served = fileServedBytes(first.kind, first.size);
  if (first.offset !== 0 || first.bytes.byteLength !== Math.min(piece, served))
    return { ok: false, error: "changed" };
  const bytes = new Uint8Array(served);
  bytes.set(first.bytes);
  const offsets: number[] = [];
  for (let offset = piece; offset < served; offset += piece) offsets.push(offset);
  let failure: FileLoadError | null = null;
  const worker = async () => {
    for (;;) {
      const offset = offsets.shift();
      if (offset === undefined || failure || cancelled()) return;
      const length = Math.min(piece, served - offset);
      let reply: FileReply;
      try {
        reply = await read({ sessionId, path, offset, length, version: first.version });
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
      else bytes.set(reply.bytes, offset);
    }
  };
  await Promise.all(Array.from({ length: FILE_LIMITS.inFlight }, worker));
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
