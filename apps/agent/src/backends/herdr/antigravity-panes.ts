import { homedir } from "node:os";
import { join } from "node:path";
import { canonicalAgent } from "../../agents.js";
import { AntigravityParents } from "../../conversation/antigravity-parent.js";
import { antigravityHeld, type ProcessBindingOptions } from "../../conversation/process-binding.js";
import type { AgentTranscriptReference } from "../../conversation/reference.js";

/**
 * How long a reported Antigravity conversation no parent claims stays unresolved before it counts
 * as a new top-level one, when no presence lock says. Antigravity records a subagent's id in its
 * parent once the subagent has started, which may come just after the subagent's own hook.
 */
const ANTIGRAVITY_UNLINKED_MS = 30_000;

/** What an Antigravity pane's process proves about its conversation; see `AntigravityPanes.prove`. */
export type AntigravityProof =
  | { status: "unchanged" | "unavailable" }
  | {
      status: "resolved";
      session: string;
      owner: string;
      /** The lock this proof found, remembered only once the proof stands. */
      held?: { process: string; session: string };
      /** Herdr's report is unresolved: the pane's conversation is kept and proved again. */
      unsettled?: boolean;
    };

/** Which conversation the Antigravity in each pane is on, and what earlier proofs found. */
export class AntigravityPanes {
  /** Per pane, a reported conversation no parent has claimed, and since when. */
  private readonly unlinked = new Map<string, { value: string; since: number }>();
  /** Antigravity proofs in the order they started, and per pane the newest that has stood. */
  private proofs = 0;
  private readonly stood = new Map<string, number>();

  /** The conversation each pane's `agy` process last held a presence lock for. */
  private readonly held = new Map<string, { process: string; session: string }>();
  private parents: AntigravityParents | null = null;

  constructor(
    private readonly opts: {
      /** Antigravity's own folder; under the home folder by default. */
      readonly dir?: string;
      readonly platform?: NodeJS.Platform;
      /** See `ANTIGRAVITY_UNLINKED_MS`. */
      readonly unlinkedMs?: number;
    },
  ) {}

  /** A proof's place in the order they start. */
  begin(): number {
    return ++this.proofs;
  }

  /**
   * Whether the proof begun at `order` is still current, and if so what it found is remembered. A
   * slower, older one must not bring back a conversation a newer proof has moved on from.
   */
  accept(paneId: string, order: number, proof: AntigravityProof): boolean {
    if ((this.stood.get(paneId) ?? 0) > order) return false;
    this.stood.set(paneId, order);
    if (proof.status === "resolved" && proof.held) this.held.set(paneId, proof.held);
    return true;
  }

  /** Forgets every pane `exists` no longer knows. */
  prune(exists: (paneId: string) => boolean): void {
    for (const known of [this.held, this.unlinked, this.stood])
      for (const paneId of known.keys()) if (!exists(paneId)) known.delete(paneId);
  }

  /**
   * Antigravity's Herdr integration names the conversation whose hook ran last, which is often a
   * subagent's or a background task's own conversation. The pane's agent holds one presence
   * lock, for the conversation on screen: that one is followed. While the same process holds no
   * lock for a moment, or more than one, the conversation it last proved stands. With no lock at
   * all, such as an older Antigravity, a subagent's conversation leads to its top-level parent.
   *
   * Only evidence of another top-level conversation moves the pane off the one `bound`: a report
   * nothing resolves keeps it, `unsettled`, and is proved again. One no parent claims becomes the
   * pane's after `ANTIGRAVITY_UNLINKED_MS`. `held` is the lock to remember once the proof stands.
   */
  async prove(
    paneId: string,
    reference: AgentTranscriptReference,
    bound: string | null,
    foreground: () => Promise<readonly { pid: number; name?: string }[]>,
    signal: AbortSignal,
    run: NonNullable<ProcessBindingOptions["run"]>,
  ): Promise<AntigravityProof> {
    try {
      const listed = await foreground();
      if (listed.length > 256 || listed.some(({ pid }) => !Number.isSafeInteger(pid) || pid < 1))
        return { status: "unavailable" };
      // Only the agent's own process holds the lock; its helpers needn't be listed one by one.
      const named = listed.filter(
        ({ name }) => typeof name === "string" && canonicalAgent(name) === "agy",
      );
      const pids = [...new Set((named.length ? named : listed).map(({ pid }) => pid))];
      const dir = this.opts.dir ?? join(homedir(), ".gemini", "antigravity-cli");
      const held = await antigravityHeld(
        pids,
        dir,
        signal,
        run,
        this.opts.platform ?? process.platform,
      );
      const value = reference.value.toLowerCase();
      const holder = pids.join(",");
      const last = this.held.get(paneId);
      const same = last?.process === holder;
      const resolved = (
        session: string,
        extra?: { held?: { process: string; session: string }; unsettled?: boolean },
      ): AntigravityProof => {
        // Anything but waiting for a parent to claim the report ends that wait.
        if (!extra?.unsettled) this.unlinked.delete(paneId);
        return session === value && !extra
          ? { status: "unchanged" }
          : { status: "resolved", session, owner: `agy-presence:${session}`, ...extra };
      };
      /**
       * Nothing says which conversation is the agent's: the one shown stands until something does,
       * proved again shortly when time may tell.
       */
      const unresolved = (retry = true): AntigravityProof =>
        !bound
          ? { status: "unavailable" }
          : bound === value || !retry
            ? resolved(bound)
            : resolved(bound, { unsettled: true });
      if (held.size === 1) {
        const session = [...held][0]!;
        return resolved(session, { held: { process: holder, session } });
      }
      if (same && (held.size === 0 || held.has(last.session))) return resolved(last.session);
      if (held.size > 1) {
        if (bound && held.has(bound)) return resolved(bound);
        return held.has(value) ? resolved(value) : unresolved();
      }
      this.parents ??= new AntigravityParents(join(dir, "conversations"));
      const lineage = await this.parents.topLevel(
        value,
        [last?.session, bound].filter((id): id is string => !!id),
      );
      if (lineage.kind === "parent") return resolved(lineage.id);
      // A parent chain doesn't change: proving it again wouldn't tell more.
      if (lineage.kind === "unknown") return unresolved(false);
      // No parent has recorded it, yet: a subagent only just started, or a new top-level one.
      if (!bound || bound === value) return resolved(value);
      const pending = this.unlinked.get(paneId);
      const since = pending?.value === value ? pending.since : Date.now();
      if (Date.now() - since < (this.opts.unlinkedMs ?? ANTIGRAVITY_UNLINKED_MS)) {
        this.unlinked.set(paneId, { value, since });
        return unresolved();
      }
      return resolved(value);
    } catch {
      return { status: "unavailable" };
    }
  }
}
