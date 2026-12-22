import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

/**
 * Codex 0.166 and later run every session inside one shared background process, so the hook
 * Shellbell adds (`agent-hook.ts`) runs there, with no terminal, and can't say which pane shows
 * which session. Each Codex window still names its session in its own title, by default its
 * activity, the session's name and its project: `⠋ Fix the login | shellbell`.
 *
 * A pane whose foreground process is Codex shows a session only when its title names exactly
 * one of Codex's named sessions whose project, and folder when the pane reports one, agree.
 * Anything less certain stays a terminal: a session not named yet, a title the owner set up
 * differently, or two sessions with one name in one project.
 *
 * A side chat is saved as a session of its own with its main session's name and folder, but it
 * opens inside the main session's window, so when both match, the title names the main one.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Codex's default title parts and their limits (`codex-rs/tui/src/chatwidget/status_surfaces.rs`). */
const NAME_CHARS = 48;
const PROJECT_CHARS = 24;
const SPINNER = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /;
/**
 * Codex's status lead, blinking between `[ ! ]` and `[ . ]`, or a spinner frame in the brackets.
 * Action Required is the only label Codex 0.173 writes there, so any other bracketed lead,
 * `[ ! ] Recheck | `, is the owner's name.
 */
const ACTION_REQUIRED = /^\[ [!.⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \] Action Required \| /;
/** The same status alone, when no name or project follows it. */
const STATUS_ONLY = /^\[ [!.⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \] Action Required$/;
const INDEX_BYTES = 4 * 1024 * 1024;
const META_BYTES = 1024 * 1024;
const MISSING_MS = 10_000;
const THREADS = 1024;
/** How Codex 0.172 marks a side chat's session in its first record. */
const SIDE_CHAT = "tui_side_chat";

interface SessionMeta {
  readonly cwd: string;
  /** A side chat's main session, whose window it opens inside. */
  readonly sideOf?: string;
}

/**
 * A Codex title without its activity marks: the dot listening for speech adds, a spinner frame,
 * and a status such as `[ ! ] Action Required | `. Empty when the title is only marks.
 */
export function codexTitleText(title: string, keepStatus = false): string {
  let rest = title.trim();
  if (rest.startsWith("● ")) rest = rest.slice(2);
  else if (rest === "●") return "";
  rest = rest.replace(SPINNER, "");
  if (keepStatus) return rest;
  rest = rest.replace(ACTION_REQUIRED, "");
  return STATUS_ONLY.test(rest) ? "" : rest;
}

/**
 * A title's session name and project, without Codex's activity marks, or null. `keepStatus`
 * reads a leading `[ ! ] Action Required | ` as part of the name, as the owner could have typed.
 */
export function codexTitleParts(
  title: string,
  keepStatus = false,
): { name: string; project: string } | null {
  const rest = codexTitleText(title, keepStatus);
  if (!rest) return null;
  const at = rest.lastIndexOf(" | ");
  if (at <= 0) return null;
  const name = rest.slice(0, at);
  const project = rest.slice(at + 3);
  return project && !project.includes(" | ") ? { name, project } : null;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Codex's own shortening: at most `max` characters, the last three `...` when cut. */
function shortened(value: string, max: number): string {
  const parts = [...segmenter.segment(value)].map((part) => part.segment);
  return parts.length <= max ? value : `${parts.slice(0, max - 3).join("")}...`;
}

/** The names Codex can show as a folder's project: the folder or a Git checkout holding it. */
function projectNames(cwd: string, exists: (path: string) => boolean): Set<string> {
  const names = new Set([shortened(basename(cwd), PROJECT_CHARS)]);
  for (let dir = cwd; dir !== dirname(dir); dir = dirname(dir))
    if (exists(join(dir, ".git"))) names.add(shortened(basename(dir), PROJECT_CHARS));
  return names;
}

/** The first line of a file, read in bounded pieces, or null past `META_BYTES`. */
function firstLine(path: string): string | null {
  const fd = openSync(path, "r");
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < META_BYTES) {
      const chunk = Buffer.alloc(64 * 1024);
      const read = readSync(fd, chunk, 0, chunk.length, total);
      if (read === 0) break;
      const end = chunk.subarray(0, read).indexOf(10);
      chunks.push(chunk.subarray(0, end < 0 ? read : end));
      total += read;
      if (end >= 0) return Buffer.concat(chunks).toString("utf8");
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

function localDay(time: number): string {
  const date = new Date(time);
  const pad = (n: number) => String(n).padStart(2, "0");
  return join(String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate()));
}

export interface CodexThreadsOptions {
  readonly now?: () => number;
  readonly exists?: (path: string) => boolean;
}

export class CodexThreads {
  private stamp = "";
  /** Each named session's current name, from Codex's `session_index.jsonl`. */
  private names = new Map<string, string>();
  /** Each session's folder, which never changes; null while its record can't be found. */
  private folders = new Map<string, { meta: SessionMeta | null; at: number }>();
  private readonly now: () => number;
  private readonly exists: (path: string) => boolean;

  constructor(
    private readonly home: string,
    options: CodexThreadsOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.exists = options.exists ?? existsSync;
  }

  /**
   * The one session a Codex window with this title shows, or null. `cwd` is the folder the
   * pane reports for its foreground process, when it reports one.
   */
  find(title: string | undefined, cwd?: string): string | null {
    const parts = title ? codexTitleParts(title) : null;
    if (!title || !parts) return null;
    try {
      const names = this.load();
      if (!names) return null;
      const found = this.named(names, parts, cwd);
      // A session the owner named `[ ! ] Action Required | Fix crash` has the same title as a
      // `Fix crash` window waiting for them; when the whole title could name one, neither is sure.
      const literal = codexTitleParts(title, true);
      if (literal && literal.name !== parts.name && this.named(names, literal, cwd) !== null)
        return null;
      return found ?? null;
    } catch {
      // Codex's files can be mid-write or unreadable; that proves nothing.
      return null;
    }
  }

  /**
   * The one session with this name and project, null when none, or undefined when it can't be
   * told: several have it, or one with the name has a folder that can't be read yet.
   */
  private named(
    names: Map<string, string>,
    parts: { name: string; project: string },
    cwd: string | undefined,
  ): string | null | undefined {
    const found = new Map<string, SessionMeta>();
    for (const [id, name] of names) {
      if (shortened(name, NAME_CHARS) !== parts.name) continue;
      const meta = this.meta(id);
      if (!meta) return undefined;
      if (cwd !== undefined && !sameFolder(meta.cwd, cwd)) continue;
      if (!projectNames(meta.cwd, this.exists).has(parts.project)) continue;
      found.set(id, meta);
    }
    for (const [id, meta] of found) if (meta.sideOf && found.has(meta.sideOf)) found.delete(id);
    if (found.size === 0) return null;
    return found.size === 1 ? [...found.keys()][0] : undefined;
  }

  /**
   * The folder a Codex session started in, from the first record of its file, or null while that
   * can't be read. `session` is its ID, or the path of its file. A session's folder never changes.
   */
  folder(session: { kind: "id" | "path"; value: string }): string | null {
    if (session.kind === "id") {
      const id = session.value.toLowerCase();
      return UUID.test(id) ? (this.meta(id)?.cwd ?? null) : null;
    }
    try {
      const stat = lstatSync(session.value);
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) return null;
      const line = firstLine(session.value);
      return line ? (parseMeta(line)?.cwd ?? null) : null;
    } catch {
      return null;
    }
  }

  /**
   * Every named session, or null when the index can't be read whole: a session left out could
   * share a name with one kept. Checked on every call, since a new name may arrive at any time;
   * the file is read again only when it changed.
   */
  private load(): Map<string, string> | null {
    const path = join(this.home, "session_index.jsonl");
    let size: number;
    let stamp: string;
    try {
      const stat = statSync(path);
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) return null;
      if (stat.size > INDEX_BYTES) return null;
      size = stat.size;
      stamp = `${stat.mtimeMs}:${size}`;
      if (stamp === this.stamp) return this.names;
    } catch {
      this.stamp = "";
      return null;
    }
    const fd = openSync(path, "r");
    let text: string;
    try {
      const buffer = Buffer.alloc(size);
      text = buffer.subarray(0, readSync(fd, buffer, 0, size, 0)).toString("utf8");
    } finally {
      closeSync(fd);
    }
    const lines = text.split("\n");
    const names = new Map<string, string>();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
        if (typeof entry.id !== "string" || !UUID.test(entry.id)) continue;
        const id = entry.id.toLowerCase();
        // A rename appends a line; the last one is the session's name now.
        names.delete(id);
        if (typeof entry.thread_name === "string" && entry.thread_name.trim())
          names.set(id, entry.thread_name);
      } catch {
        // A line still being written isn't an entry yet.
      }
    }
    this.names = names;
    // The size read before reading: a line appended meanwhile changes it, so it's read next time.
    this.stamp = stamp;
    return names;
  }

  /** A session's folder and kind from the first record of its file, found by the day its ID names. */
  private meta(id: string): SessionMeta | null {
    const known = this.folders.get(id);
    if (known && (known.meta !== null || this.now() - known.at < MISSING_MS)) return known.meta;
    let meta: SessionMeta | null;
    try {
      meta = this.readMeta(id);
    } catch {
      // Mid-write or unreadable: tried again after `MISSING_MS`, like a file not there yet.
      meta = null;
    }
    if (this.folders.size >= THREADS) this.folders.clear();
    this.folders.set(id, { meta, at: this.now() });
    return meta;
  }

  private readMeta(id: string): SessionMeta | null {
    // Codex's IDs are UUIDv7: the first twelve hex digits are when the session started, and
    // Codex files it under that local day. A day either side allows for a clock change.
    if (id[14] !== "7") return null;
    const started = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
    const sessions = join(this.home, "sessions");
    for (const offset of [0, -1, 1]) {
      const dir = join(sessions, localDay(started + offset * 24 * 60 * 60 * 1000));
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      const name = names.find((n) => n.startsWith("rollout-") && n.endsWith(`-${id}.jsonl`));
      if (!name) continue;
      const line = firstLine(join(dir, name));
      return line ? parseMeta(line, id) : null;
    }
    return null;
  }
}

/** A session file's first record: its folder and kind, or null when it isn't one (or not `id`'s). */
function parseMeta(line: string, id?: string): SessionMeta | null {
  const meta = JSON.parse(line) as {
    type?: unknown;
    payload?: { id?: unknown; cwd?: unknown; thread_source?: unknown; forked_from_id?: unknown };
  };
  const cwd = meta.payload?.cwd;
  if (meta.type !== "session_meta" || (id !== undefined && meta.payload?.id !== id)) return null;
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return null;
  const parent = meta.payload?.forked_from_id;
  const side = meta.payload?.thread_source === SIDE_CHAT && typeof parent === "string";
  return side ? { cwd, sideOf: parent.toLowerCase() } : { cwd };
}

/** Two folders are one: the same path, or the same folder once links are resolved. */
export function sameFolder(a: string, b: string): boolean {
  const trim = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
  if (trim(a) === trim(b)) return true;
  try {
    // The native call also gives a case-insensitive volume's own spelling of each name.
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return false;
  }
}

let shared: CodexThreads | undefined;
export function codexThreads(): CodexThreads {
  shared ??= new CodexThreads(process.env.CODEX_HOME || join(homedir(), ".codex"));
  return shared;
}
