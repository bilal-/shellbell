import { z } from "zod";
import { Bytes } from "./envelope.js";
import { SidSchema } from "./session-id.js";

/**
 * Read-only file viewing from Chat: the phone asks for one piece of a file the agent named, and
 * the computer answers with that piece or a reason it can't. Each request stands alone, so the
 * phone paces the transfer by how many it keeps in flight, and the computer keeps no state.
 * The paired phone already has a shell on this computer; this grants nothing new, only a
 * read-only view that never lists folders and never follows a path to a device or pipe.
 */
export const FILE_LIMITS = {
  /** A path as the agent wrote it, before the computer resolves it. */
  pathChars: 4_096,
  /** Bytes in one `file.data`, well inside one direct-route message. */
  chunkBytes: 32_768,
  /** The most of a text file the computer sends; a longer one shows its start. */
  textBytes: 1_048_576,
  /** The largest picture the computer sends at all. */
  imageBytes: 10_485_760,
  /** The largest PDF the computer sends at all: it is drawn on the phone, and needs all of it. */
  pdfBytes: 20_971_520,
  /** Reads the computer serves at once per phone; more are answered `busy`. */
  inFlight: 8,
  /**
   * Pieces one viewer keeps in flight: under `inFlight`, so a second viewer or a retry while
   * earlier reads finish doesn't meet `busy`, and few enough to leave the computer's file
   * threads free for its own work.
   */
  viewerInFlight: 3,
} as const;

/** What the computer made of a file: text to show, a picture of the given type, or a PDF. */
export const FileKindSchema = z.enum(["text", "image", "pdf"]);
export type FileKind = z.infer<typeof FileKindSchema>;

export const FILE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export const FileImageTypeSchema = z.enum(FILE_IMAGE_TYPES);

/**
 * Why a file can't be shown, each with its own plain words on the phone:
 * `missing` no such file; `directory` a folder; `not-file` a device, pipe or socket;
 * `denied` the computer refused to read it; `too-large` a picture or PDF over its limit;
 * `binary` not text, nor a picture or PDF the phone shows; `changed` it changed between pieces;
 * `no-folder` a relative path in a session whose folder isn't known; `busy` too many reads at
 * once; `failed` anything else.
 */
export const FileErrorSchema = z.enum([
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
]);
export type FileError = z.infer<typeof FileErrorSchema>;

const reqId = z.string().min(1).max(64);
const size = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const FileMessageSchema = z.discriminatedUnion("type", [
  /**
   * phone -> computer. `path` is absolute, `~/…`, or relative to the session's folder. `version`
   * names the file the earlier pieces came from; a different file then answers `changed`.
   */
  z.strictObject({
    type: z.literal("file.read"),
    reqId,
    sessionId: SidSchema,
    path: z.string().min(1).max(FILE_LIMITS.pathChars),
    offset: size,
    length: z.number().int().min(1).max(FILE_LIMITS.chunkBytes),
    version: z.string().min(1).max(128).optional(),
  }),
  /** computer -> phone: one piece, with what the whole file is. */
  z
    .strictObject({
      type: z.literal("file.data"),
      reqId,
      /** The file's resolved path, for the viewer's heading. */
      path: z.string().min(1).max(FILE_LIMITS.pathChars),
      kind: FileKindSchema,
      mime: FileImageTypeSchema.optional(),
      /** The file's whole size; the computer sends at most the limit for its kind. */
      size,
      /**
       * Changes whenever the part of the file that is sent does, so pieces from two versions
       * never mix. Text at or past its limit keeps its version while it grows.
       */
      version: z.string().min(1).max(128),
      offset: size,
      bytes: Bytes().refine((value) => value.byteLength <= FILE_LIMITS.chunkBytes),
    })
    .refine((data) => (data.kind === "image") === (data.mime !== undefined), "image needs a type"),
  z.strictObject({ type: z.literal("file.error"), reqId, error: FileErrorSchema }),
]);
export type FileMessage = z.infer<typeof FileMessageSchema>;
export type FileMessageOf<T extends FileMessage["type"]> = Extract<FileMessage, { type: T }>;

/** How many bytes of a file of this kind and size the computer sends. */
export function fileServedBytes(kind: FileKind, fileSize: number): number {
  return kind === "text" ? Math.min(fileSize, FILE_LIMITS.textBytes) : fileSize;
}
