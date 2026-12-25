import {
  type FSWatcher,
  readdirSync,
  readFileSync,
  type Stats,
  statSync,
  unlinkSync,
  watch,
} from "node:fs";
import { join } from "node:path";

const stamp = (stat: Stats) => `${stat.mtimeMs}:${stat.size}:${stat.ino}`;

/** How often a watched folder is read anyway, in case the system dropped a change event. */
const WATCHED_READ_MS = 15_000;

/** The most files read in one pass. */
const FILES = 1024;

export interface HookFolderFollow {
  /** The folder must be read again; the reader then follows it again. */
  changed(): void;
  /** Whether to watch the folder for changes between polls. */
  watch: boolean;
  /** How often to look without a watcher. 0 turns the timer off. */
  pollMs: number;
  /**
   * Whether a process the records name has exited, which changes no file. Checked every
   * `pollMs`, watched or not. Left out when there are no records.
   */
  exited?(): boolean;
}

/**
 * A folder of small state files an agent's hook writes, one per session or conversation, read
 * again only when a file changes. Only this user's own files of the expected name and size are
 * read; a folder that isn't there, or isn't this user's, holds nothing.
 */
export class HookStateFolder<T> {
  private cache = new Map<string, { stamp: string; record: T | null }>();
  private watcher: FSWatcher | null = null;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private poll: ReturnType<typeof setTimeout> | null = null;
  private following: HookFolderFollow | null = null;
  private readAt = 0;

  constructor(
    readonly dir: string,
    private readonly name: RegExp,
    private readonly parse: (name: string, text: string, time: number) => T | null,
    /** The largest file the hook writes: a bigger one isn't read. */
    private readonly bytes: number,
  ) {}

  /** Every record in the folder now, by file name. */
  read(): Map<string, T> {
    const out = new Map<string, T>();
    let names: string[];
    try {
      const stat = statSync(this.dir);
      if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) return out;
      names = readdirSync(this.dir).filter((name) => this.name.test(name));
    } catch {
      // Removed, such as by `shellbell agents remove`: a watch on it sees no new folder.
      this.unwatch();
      this.cache.clear();
      return out;
    }
    const cache = new Map<string, { stamp: string; record: T | null }>();
    for (const name of names.slice(0, FILES)) {
      const path = join(this.dir, name);
      try {
        const stat = statSync(path);
        if (!stat.isFile() || stat.size > this.bytes) continue;
        if (process.getuid && stat.uid !== process.getuid()) continue;
        const now = stamp(stat);
        const known = this.cache.get(name);
        const record =
          known?.stamp === now
            ? known.record
            : this.parse(name, readFileSync(path, "utf8"), stat.mtimeMs);
        cache.set(name, { stamp: now, record });
        if (record) out.set(name, record);
      } catch {
        // A file removed or replaced while reading is simply not a record.
      }
    }
    this.cache = cache;
    return out;
  }

  /**
   * Deletes a file the hook left behind, such as one of a process that has exited, unless the
   * hook wrote it again since it was read.
   */
  remove(name: string): void {
    const known = this.cache.get(name);
    this.cache.delete(name);
    try {
      const path = join(this.dir, name);
      const stat = statSync(path);
      if (known && known.stamp !== stamp(stat)) return;
      unlinkSync(path);
    } catch {
      // Already gone.
    }
  }

  /** Calls `changed` when the folder should be read again. Called after each read. */
  follow(following: HookFolderFollow): void {
    this.following = following;
    this.readAt = Date.now();
    if (following.watch) this.watch();
    this.arm();
  }

  private arm(): void {
    if (this.poll) clearTimeout(this.poll);
    this.poll = null;
    const following = this.following;
    if (!following || following.pollMs <= 0) return;
    const { changed, exited, pollMs } = following;
    const wait = Math.max(pollMs, WATCHED_READ_MS);
    this.poll = setTimeout(
      () => {
        if (!this.watcher || Date.now() - this.readAt >= wait || exited?.()) changed();
        else this.arm();
      },
      this.watcher && !exited ? wait : pollMs,
    );
    this.poll.unref?.();
  }

  /** One read for each burst of changes in the folder, while it exists. */
  private watch(): void {
    if (this.watcher) return;
    try {
      const watcher = watch(this.dir, { persistent: false }, () => {
        if (this.pending) return;
        this.pending = setTimeout(() => {
          this.pending = null;
          this.following?.changed();
        }, 25);
        this.pending.unref?.();
      });
      this.watcher = watcher;
      watcher.on("error", () => {
        if (this.watcher !== watcher) return;
        this.unwatch();
        this.arm();
      });
    } catch {
      // No folder yet: the hook isn't set up. The next poll looks again.
      this.watcher = null;
    }
  }

  private unwatch(): void {
    if (this.pending) clearTimeout(this.pending);
    this.pending = null;
    this.watcher?.close();
    this.watcher = null;
  }

  close(): void {
    this.unwatch();
    if (this.poll) clearTimeout(this.poll);
    this.poll = null;
    this.following = null;
  }
}
