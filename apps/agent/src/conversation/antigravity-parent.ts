import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { antigravitySubagentChild } from "./antigravity.js";
import { antigravityDatabase } from "./antigravity-reader.js";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Recently written conversations searched for a subagent's parent, newest first. */
const RECENT = 32;
/** Subagents of subagents: how many parents up a lookup follows at most. */
const DEPTH = 4;
const CACHED = 512;
/** How long "no parent" stands: a parent may record its subagent's id just after it starts. */
const NO_PARENT_MS = 30_000;

/**
 * Finds the top-level conversation an Antigravity subagent's conversation belongs to.
 *
 * Antigravity's Herdr integration names whichever conversation's hook ran last, which is often a
 * subagent's. A subagent's conversation is created by an `invoke_subagent` step in its parent,
 * whose result names it, so the parent is the conversation that has such a step for it. A child's
 * parent never changes, so found parents are kept; "none" is kept only briefly.
 */
export class AntigravityParents {
  private readonly parents = new Map<string, string>();
  private readonly orphans = new Map<string, number>();

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The top-level conversation `id` belongs to, or null when it is itself top level or none is
   * found. `likely` are searched first, such as the conversation the pane last showed.
   */
  async topLevel(id: string, likely: readonly string[] = []): Promise<string | null> {
    let current = id.toLowerCase();
    if (!ID.test(current)) return null;
    const seen = new Set([current]);
    for (let depth = 0; depth < DEPTH; depth++) {
      const parent = await this.parent(current, likely);
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      current = parent;
    }
    return current === id.toLowerCase() ? null : current;
  }

  private async parent(child: string, likely: readonly string[]): Promise<string | null> {
    const known = this.parents.get(child);
    if (known) return known;
    const orphan = this.orphans.get(child);
    if (orphan !== undefined && this.now() - orphan < NO_PARENT_MS) return null;
    const open = await antigravityDatabase();
    if (!open) return null;
    const candidates = [
      ...new Set([...likely.map((value) => value.toLowerCase()), ...(await this.recent())]),
    ].filter((candidate) => candidate !== child && ID.test(candidate));
    const needle = Buffer.from(child, "utf8");
    for (const [index, candidate] of candidates.entries()) {
      // Each search is synchronous: let the service's other work run between databases.
      if (index) await new Promise<void>((resolve) => setImmediate(resolve));
      const path = join(this.dir, `${candidate}.db`);
      try {
        const stat = await lstat(path);
        if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) continue;
      } catch {
        continue;
      }
      let database: Awaited<ReturnType<typeof open>> | null = null;
      try {
        database = open(path);
        // Only steps whose bytes contain the child's id are decoded.
        const rows = database
          .prepare(
            "SELECT step_payload AS payload FROM steps WHERE step_type = 132 AND instr(step_payload, ?) > 0 LIMIT 16",
          )
          .all(needle) as { payload: Uint8Array | null }[];
        if (
          rows.some(
            ({ payload }) => payload && antigravitySubagentChild(new Uint8Array(payload)) === child,
          )
        ) {
          this.remember(child, candidate);
          return candidate;
        }
      } catch {
        // A database being written or of another shape says nothing about this child.
      } finally {
        database?.close();
      }
    }
    this.orphans.set(child, this.now());
    if (this.orphans.size > CACHED) this.orphans.delete(this.orphans.keys().next().value!);
    return null;
  }

  private remember(child: string, parent: string): void {
    this.parents.set(child, parent);
    this.orphans.delete(child);
    if (this.parents.size > CACHED) this.parents.delete(this.parents.keys().next().value!);
  }

  /** The most recently written conversations: a running subagent's parent is one of them. */
  private async recent(): Promise<string[]> {
    let names: string[];
    try {
      names = (await readdir(this.dir)).filter((name) => name.endsWith(".db"));
    } catch {
      return [];
    }
    const dated: { id: string; at: number }[] = [];
    for (const name of names.slice(0, 16_384)) {
      const id = name.slice(0, -".db".length).toLowerCase();
      if (!ID.test(id)) continue;
      try {
        // A WAL database is written to its `-wal` file first.
        const [db, wal] = await Promise.all([
          lstat(join(this.dir, name)),
          lstat(join(this.dir, `${name}-wal`)).catch(() => null),
        ]);
        dated.push({ id, at: Math.max(db.mtimeMs, wal?.mtimeMs ?? 0) });
      } catch {
        /* removed meanwhile */
      }
    }
    return dated
      .sort((a, b) => b.at - a.at)
      .slice(0, RECENT)
      .map(({ id }) => id);
  }
}
