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

/**
 * Where a conversation sits: `own` when no conversation records it as its subagent (it is top
 * level, or its parent hasn't recorded it yet), `parent` for the top-level conversation it belongs
 * to, `unknown` when its chain of parents is too deep to follow or loops.
 */
export type AntigravityLineage =
  | { readonly kind: "own" }
  | { readonly kind: "parent"; readonly id: string }
  | { readonly kind: "unknown" };

/**
 * Finds the top-level conversation an Antigravity subagent's conversation belongs to.
 *
 * Antigravity's Herdr integration names whichever conversation's hook ran last, which is often a
 * subagent's. A subagent's conversation is created by an `invoke_subagent` step in its parent,
 * whose result names it, so the parent is the conversation that has such a step for it. A child's
 * parent never changes, so found parents are kept. "None" is kept only until a searched
 * conversation is written again: the parent may record its subagent just after it starts.
 */
export class AntigravityParents {
  private readonly parents = new Map<string, string>();
  /** Children no conversation recorded, with what the searched conversations looked like. */
  private readonly orphans = new Map<string, string>();

  constructor(private readonly dir: string) {}

  /**
   * Where `id` sits among its parents. `likely` are searched first, such as the conversation the
   * pane last showed. A chain deeper than `DEPTH`, or one that loops, is `unknown`: an ancestor
   * part way up may itself be a subagent.
   */
  async topLevel(id: string, likely: readonly string[] = []): Promise<AntigravityLineage> {
    let current = id.toLowerCase();
    if (!ID.test(current)) return { kind: "own" };
    const seen = new Set([current]);
    for (let depth = 0; depth <= DEPTH; depth++) {
      const parent = await this.parent(current, likely);
      if (!parent)
        return current === id.toLowerCase() ? { kind: "own" } : { kind: "parent", id: current };
      if (seen.has(parent) || depth === DEPTH) return { kind: "unknown" };
      seen.add(parent);
      current = parent;
    }
    return { kind: "unknown" };
  }

  private async parent(child: string, likely: readonly string[]): Promise<string | null> {
    const known = this.parents.get(child);
    if (known) return known;
    const open = await antigravityDatabase();
    if (!open) return null;
    const dated = await this.dated(likely);
    const candidates = dated.filter(({ id }) => id !== child).map(({ id }) => id);
    // Unchanged since the last search found nothing: no conversation has recorded it since.
    const seen = JSON.stringify(dated);
    if (this.orphans.get(child) === seen) return null;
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
    this.orphans.delete(child);
    this.orphans.set(child, seen);
    if (this.orphans.size > CACHED) this.orphans.delete(this.orphans.keys().next().value!);
    return null;
  }

  private remember(child: string, parent: string): void {
    this.parents.set(child, parent);
    this.orphans.delete(child);
    if (this.parents.size > CACHED) this.parents.delete(this.parents.keys().next().value!);
  }

  /**
   * The conversations to search, `likely` first, then the most recently written: a running
   * subagent's parent is one of them. Each with when it was last written.
   */
  private async dated(likely: readonly string[]): Promise<{ id: string; at: number }[]> {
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
    const first = new Set(likely.map((value) => value.toLowerCase()));
    const recent = dated
      .filter(({ id }) => !first.has(id))
      .sort((a, b) => b.at - a.at)
      .slice(0, RECENT);
    return [...dated.filter(({ id }) => first.has(id)), ...recent];
  }
}
