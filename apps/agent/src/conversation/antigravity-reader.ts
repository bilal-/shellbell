import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { assembleAntigravity, type ParsedStep, parseAntigravityStep } from "./antigravity.js";
import { sameTranscriptReference } from "./reference.js";
import type { ConversationSnapshot, TranscriptPageAnchor } from "./transcript-document.js";
import type { TranscriptFileOptions, TranscriptIdentity } from "./transcript-file.js";
import type { TranscriptHistoryEntry } from "./transcript-history.js";

/** Newest steps read per change; older ones are summarised as not loaded. */
export const ANTIGRAVITY_STEPS = 2000;
/** A step row larger than this is shown as a notice instead of being read. */
const STEP_BYTES = 1024 * 1024;
/** Total payload kept for one conversation; older steps past it are shown as not loaded. */
export const ANTIGRAVITY_BYTES = 16 * 1024 * 1024;
/** Steps and payload one older page reads at most, newest first. */
export const ANTIGRAVITY_PAGE_STEPS = 128;
export const ANTIGRAVITY_PAGE_BYTES = 2 * 1024 * 1024;
const ENTRY = /^agy:(\d{1,15}):(\d{1,6})$/;

/**
 * Where an older page ends: the rows before entry `end` of step `start`. Every row is a step's
 * idx and position, so any row can start a page, and a page never depends on the newest window.
 */
export function antigravityAnchor(entryId: string): Readonly<TranscriptPageAnchor> | null {
  const match = ENTRY.exec(entryId);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  return Object.freeze({
    agent: "agy" as const,
    start,
    end,
    recordHash: "",
    entryId,
    entryHash: "",
    nodeId: null,
  });
}

export type AntigravityPage =
  | {
      readonly status: "page";
      readonly entries: readonly Readonly<TranscriptHistoryEntry>[];
      readonly history: "complete" | "unloaded";
      readonly more: boolean;
    }
  | { readonly status: "unavailable" }
  | Extract<AntigravityRead, { status: "stopped" }>;

interface CachedStep {
  readonly version: string;
  readonly parsed: ParsedStep;
}
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Database {
  prepare(sql: string): {
    all(...values: unknown[]): unknown[];
    get(...values: unknown[]): unknown;
  };
  close(): void;
}
type Open = (path: string) => Database;

let loading: Promise<Open | null> | null = null;
/** Node's SQLite ships unflagged from 22.13; older runtimes keep the Terminal view. */
function sqlite(): Promise<Open | null> {
  loading ??= (async () => {
    // The module warns that it is experimental on first load. That warning is for developers.
    const emit = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
      const text = typeof warning === "string" ? warning : warning.message;
      if (/SQLite/i.test(text)) return;
      return (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      return (path: string) => new DatabaseSync(path, { readOnly: true }) as unknown as Database;
    } catch {
      return null;
    } finally {
      process.emitWarning = emit;
    }
  })();
  return loading;
}

export type AntigravityRead =
  | { readonly status: "snapshot"; readonly snapshot: Readonly<ConversationSnapshot> }
  | {
      readonly status: "stopped";
      readonly reason: "unbound" | "unsafe" | "unsupported" | "changed" | "unreadable";
    };

/**
 * Reads one proven Antigravity conversation database, read-only. Unlike JSONL transcripts the
 * database changes in place, so each read renews the pane's native proof and the file's
 * identity, and re-reads the newest steps only when SQLite reports a change.
 */
export class AntigravityReader {
  private database: Database | null = null;
  private inode: { dev: number; ino: number } | null = null;
  private version: unknown = undefined;
  private latest: Readonly<ConversationSnapshot> | null = null;
  private cache = new Map<number, CachedStep>();
  private hash = "";
  private revision = 0;
  /** The database and its `-wal` file at the last read; a WAL commit may change only the latter. */
  private files: string | null = null;

  constructor(
    private readonly options: TranscriptFileOptions,
    private readonly identity: Readonly<TranscriptIdentity>,
  ) {}

  /** The native proof and file must still be the ones first opened. */
  private async proven(
    signal: AbortSignal,
  ): Promise<Extract<AntigravityRead, { status: "stopped" }> | null> {
    const now = await this.options.identity(signal);
    if (
      now?.agent !== "agy" ||
      now.path !== this.identity.path ||
      now.session !== this.identity.session ||
      now.owner !== this.identity.owner ||
      (now.reference !== this.identity.reference &&
        (!now.reference ||
          !this.identity.reference ||
          !sameTranscriptReference(now.reference, this.identity.reference) ||
          now.reference.owner !== this.identity.reference.owner))
    )
      return { status: "stopped", reason: "changed" };
    const stat = await lstat(this.identity.path);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      (process.getuid && stat.uid !== process.getuid())
    )
      return { status: "stopped", reason: "unsafe" };
    if (this.inode && (stat.dev !== this.inode.dev || stat.ino !== this.inode.ino))
      return { status: "stopped", reason: "changed" };
    this.inode = { dev: stat.dev, ino: stat.ino };
    return null;
  }

  private async open(): Promise<AntigravityRead | null> {
    const { path, session } = this.identity;
    if (!ID.test(session) || basename(path) !== `${session}.db`)
      return { status: "stopped", reason: "unsafe" };
    const roots = this.options.roots.agy ?? [];
    let allowed = false;
    for (const root of roots) {
      try {
        const real = await realpath(root);
        if (dirname(path) === real) allowed = true;
      } catch {
        /* absent optional root */
      }
    }
    if (!allowed || (await realpath(path)) !== path) return { status: "stopped", reason: "unsafe" };
    const open = await sqlite();
    if (!open) return { status: "stopped", reason: "unsupported" };
    this.database = open(path);
    return null;
  }

  async read(signal: AbortSignal): Promise<AntigravityRead> {
    try {
      if (!this.database) {
        // Prove before opening anything; after that, each read proves once, after reading.
        const proof = await this.proven(signal);
        if (proof) return proof;
        const opened = await this.open();
        if (opened) return opened;
      }
      const database = this.database!;
      // `data_version` changes only when another connection commits, so idle polls are cheap.
      const version = (database.prepare("PRAGMA data_version").get() as { data_version: number })
        .data_version;
      if (this.latest && version === this.version) {
        const files = await this.fileStamp();
        const proof = await this.proven(signal);
        if (proof) return proof;
        this.files = files;
        if (this.latest.change !== "unchanged")
          this.latest = Object.freeze({ ...this.latest, change: "unchanged" });
        return { status: "snapshot", snapshot: this.latest };
      }
      const files = await this.fileStamp();
      const { parsed, truncated, fingerprint } = this.steps(database);
      const after = await this.proven(signal);
      if (after) return after;
      const entries = assembleAntigravity(parsed);
      if (truncated)
        entries.unshift(
          Object.freeze({
            id: "history:unloaded",
            kind: "status",
            text: "Earlier conversation is not loaded.",
          }),
        );
      // Rows are a function of the steps' versions, so those, not the rows' text, are hashed.
      const hash = createHash("sha256").update(fingerprint).digest("base64url");
      const changed = hash !== this.hash;
      if (changed) this.revision++;
      this.hash = hash;
      this.version = version;
      this.files = files;
      const snapshot: Readonly<ConversationSnapshot> = Object.freeze({
        state: "ready",
        entries: Object.freeze(entries),
        history: truncated ? "unloaded" : "complete",
        change: changed ? "replace" : "unchanged",
        revision: this.revision,
        branch: Object.freeze({ kind: "rows" as const }),
      });
      this.latest = snapshot;
      return { status: "snapshot", snapshot };
    } catch {
      // SQLite errors can name paths or contents. Keep only a fixed reason.
      return { status: "stopped", reason: "unreadable" };
    }
  }

  /**
   * The rows before an anchor, read by idx: at most `ANTIGRAVITY_PAGE_STEPS` steps and
   * `ANTIGRAVITY_PAGE_BYTES` of payload, one step's bytes at a time, then proven like a read.
   * A tool run whose announcing reply is on the next page shows as a plain tool.
   */
  async older(
    anchor: Readonly<TranscriptPageAnchor>,
    signal: AbortSignal,
  ): Promise<AntigravityPage> {
    try {
      const database = this.database;
      if (!database || anchor.agent !== "agy") return { status: "unavailable" };
      const rows = database
        .prepare(
          `SELECT idx, step_type AS type, status, length(step_payload) AS size
           FROM steps WHERE idx <= ? ORDER BY idx DESC LIMIT ?`,
        )
        .all(anchor.start, ANTIGRAVITY_PAGE_STEPS + 1) as {
        idx: number;
        type: number;
        status: number;
        size: number | null;
      }[];
      const read = database.prepare(
        `SELECT CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload,
           length(step_payload) AS size
         FROM steps WHERE idx = ?`,
      );
      let more = rows.length > ANTIGRAVITY_PAGE_STEPS;
      let total = 0;
      const parsed: ParsedStep[] = [];
      for (const row of rows.slice(0, ANTIGRAVITY_PAGE_STEPS)) {
        const idx = Number(row.idx);
        const size = Number(row.size ?? 0);
        const large = size > STEP_BYTES;
        // Always at least one step, so a page past one large step still moves on.
        if (parsed.length && !large && total + size > ANTIGRAVITY_PAGE_BYTES) {
          more = true;
          break;
        }
        const fetched = large
          ? null
          : (read.get(STEP_BYTES, idx) as
              | { payload: Uint8Array | null; size: number | null }
              | undefined);
        const payload = fetched?.payload ?? null;
        total += payload?.byteLength ?? 0;
        parsed.push(
          parseAntigravityStep({
            idx,
            type: Number(row.type),
            status: Number(row.status),
            payload,
          }),
        );
      }
      const after = await this.proven(signal);
      if (after) return after;
      const entries = assembleAntigravity(parsed.reverse()).flatMap((entry) => {
        const at = antigravityAnchor(entry.id);
        if (!at) return [];
        // The anchor's own step contributes only the rows before the anchor's row.
        if (at.start > anchor.start || (at.start === anchor.start && at.end >= anchor.end))
          return [];
        return [Object.freeze({ entry, anchor: at })];
      });
      if (!entries.length && more) return { status: "unavailable" };
      return {
        status: "page",
        entries: Object.freeze(entries),
        history: more ? "unloaded" : "complete",
        more,
      };
    } catch {
      return { status: "stopped", reason: "unreadable" };
    }
  }

  /**
   * The newest steps, within a step count and a total size. Every payload in range is read and
   * hashed, so a step edited in place is always seen; only steps whose type, status or content
   * changed are decoded again, which is most of the cost.
   */
  private steps(database: Database): {
    parsed: ParsedStep[];
    truncated: boolean;
    fingerprint: string;
  } {
    // Sizes first, then each payload on its own, only while it fits the budget: never more
    // than one step's bytes in memory beyond what is kept.
    const rows = database
      .prepare(
        `SELECT idx, step_type AS type, status, length(step_payload) AS size
         FROM steps ORDER BY idx DESC LIMIT ?`,
      )
      .all(ANTIGRAVITY_STEPS + 1) as {
      idx: number;
      type: number;
      status: number;
      size: number | null;
    }[];
    // The size limit is applied again by the payload query itself: a row can grow between the
    // two queries, and its bytes must never be fetched past what is left of the budget.
    const read = database.prepare(
      `SELECT CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload,
         length(step_payload) AS size
       FROM steps WHERE idx = ?`,
    );
    let truncated = rows.length > ANTIGRAVITY_STEPS;
    let total = 0;
    const kept = new Map<number, CachedStep>();
    const parsed: ParsedStep[] = [];
    const versions: string[] = [];
    for (const row of rows.slice(0, ANTIGRAVITY_STEPS)) {
      const idx = Number(row.idx);
      const size = Number(row.size ?? 0);
      const large = size > STEP_BYTES;
      if (!large && total + size > ANTIGRAVITY_BYTES) {
        truncated = true;
        break;
      }
      const fetched = large
        ? null
        : (read.get(Math.min(STEP_BYTES, ANTIGRAVITY_BYTES - total), idx) as
            | { payload: Uint8Array | null; size: number | null }
            | undefined);
      if (fetched && fetched.payload === null && Number(fetched.size ?? 0) > 0) {
        // Grew past what is left since sizes were read: stop here, as if over budget.
        truncated = true;
        break;
      }
      const payload = fetched?.payload ?? null;
      // Count the bytes actually fetched, which may differ from the size read earlier.
      total += payload?.byteLength ?? 0;
      const content = payload
        ? createHash("sha256").update(payload).digest("base64url")
        : `large:${size}`;
      const version = `${row.type}:${row.status}:${content}`;
      let cached = this.cache.get(idx);
      if (cached?.version !== version) {
        const step = {
          idx,
          type: Number(row.type),
          status: Number(row.status),
          payload,
        };
        cached = { version, parsed: parseAntigravityStep(step) };
      }
      kept.set(idx, cached);
      parsed.push(cached.parsed);
      versions.push(`${idx}:${version}`);
    }
    this.cache = kept;
    return {
      parsed: parsed.reverse(),
      truncated,
      fingerprint: `${truncated}|${versions.join(",")}`,
    };
  }

  /**
   * The cheap check while idle, with no ownership proof: SQLite reports no commit by another
   * connection, and neither the database nor its `-wal` file changed on disk since the last read.
   */
  async unchanged(): Promise<boolean> {
    try {
      if (!this.database || !this.latest || this.files === null) return false;
      const version = (
        this.database.prepare("PRAGMA data_version").get() as { data_version: number }
      ).data_version;
      return version === this.version && (await this.fileStamp()) === this.files;
    } catch {
      return false;
    }
  }

  /** Identity, size and timestamps of the database and its `-wal` file, if any. */
  private async fileStamp(): Promise<string> {
    const stamp = async (path: string) => {
      try {
        const s = await lstat(path, { bigint: true });
        return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "none";
        throw error;
      }
    };
    return `${await stamp(this.identity.path)}|${await stamp(`${this.identity.path}-wal`)}`;
  }

  /** Whether the database has changed since the last read; null if proof failed. */
  async changed(signal: AbortSignal): Promise<boolean | null> {
    try {
      if ((await this.proven(signal)) || !this.database) return null;
      const version = (
        this.database.prepare("PRAGMA data_version").get() as {
          data_version: number;
        }
      ).data_version;
      return version !== this.version;
    } catch {
      return null;
    }
  }

  close(): void {
    try {
      this.database?.close();
    } catch {
      /* already closed */
    }
    this.database = null;
    this.latest = null;
    this.cache.clear();
  }
}
