import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  CONVERSATION_LIMITS,
  type ConversationBatch,
  ConversationBatchSchema,
  type ConversationMessage,
  ConversationMessageSchema,
  type ConversationWireEntry,
  encodeCbor,
  StreamIdSchema,
} from "@shellbell/protocol";
import { type AgentTranscriptReference, sameTranscriptReference } from "./reference.js";
import type {
  ConversationBranch,
  ConversationHistory,
  ConversationSnapshot,
  TranscriptPageAnchor,
} from "./transcript-document.js";
import { type ConversationEntry, transcriptText } from "./transcript-entries.js";
import type { TranscriptFollower, TranscriptPoll } from "./transcript-follower.js";

type Row = { local: string; id: string; hash: string };

/**
 * Steps and their results, which Chat shows as one line until opened, and the other rows that
 * can be large: plans and notices with details, such as a slash command's whole output.
 */
const WORK_KINDS = new Set<ConversationWireEntry["kind"]>([
  "tool-call",
  "tool-result",
  "group",
  "plan",
  "status",
]);
/**
 * A step larger than this goes on the first page as its first line only, so a few large steps
 * (a sub-agent's whole prompt, a long command) can't fill the page and leave the screen empty
 * above them. Its full text follows at once as a patch, as for any changed row.
 */
const FIRST_PAGE_STEP_BYTES = Math.floor(CONVERSATION_LIMITS.batchBytes / 8);
const FIRST_PAGE_STEP_TEXT = 512;

/** A large step as it goes on the first page: its text cut short, without its detail. */
function shortStep(row: Projected): Projected {
  if (!WORK_KINDS.has(row.entry.kind)) return row;
  const encoded = encodeCbor(row.entry);
  const size = encoded.byteLength;
  encoded.fill(0);
  if (size <= FIRST_PAGE_STEP_BYTES) return row;
  const { detail: _detail, ...rest } = row.entry;
  const entry = Object.freeze({
    ...rest,
    text: transcriptText(row.entry.text, FIRST_PAGE_STEP_TEXT).text,
    truncated: true,
  });
  const bytes = encodeCbor(entry);
  const hash = createHash("sha256").update(bytes).digest("base64url");
  bytes.fill(0);
  return { ...row, entry, hash };
}
/** Claude branch nodes remembered across older pages: several per row the phone can keep. */
export const HISTORY_ANCESTORS = 131_072;
/** While idle, how often the follower's cheap change check runs without an early wake. */
export const CONVERSATION_IDLE_CHECK_MS = 1000;
/** First retry after missing identity proof; doubles up to `CONVERSATION_RETRY_MS`. */
const FIRST_RETRY_MS = 250;
export const CONVERSATION_RETRY_MS = 5000;
type Projected = Row & {
  entry: Readonly<ConversationWireEntry>;
  anchor?: Readonly<TranscriptPageAnchor> | null;
};
type Cursor = { id: string; local: string; anchor: Readonly<TranscriptPageAnchor> | null };
type History = Extract<ConversationMessage, { type: "conversation.history.get" }>;
type Clear = Extract<ConversationMessage, { type: "conversation.clear" }>;
type Pending = {
  batch: ConversationBatch;
  proposed: Row[];
  branch: Readonly<ConversationBranch>;
  cursor: Cursor | null | undefined;
  sent: boolean;
  deadline: number;
  ancestors?: readonly Readonly<{ id: string; start: number }>[];
};
export interface AgentConversationOptions {
  /**
   * Keys the pairing of calls, results and jobs. The same one for each subscription lets a phone
   * that reconnects recognise the rows it kept.
   */
  pairingKey?: Uint8Array;
  subscriptionId: string;
  sessionId: string;
  now(): number;
  newId(): string;
  /** Includes route, focused session and owner consent; rechecked after every await. */
  enabled(): boolean;
  /** Shared follower pool/locator are owned by the coordinator, never by a retry. */
  follow(): TranscriptFollower | null;
  send(message: ConversationMessage): boolean;
  wake(): void;
  /** Work became due before the coordinator's next turn, such as on a file change event. */
  due?(): void;
  /** `SessionInfo.chat.id` for the conversation this stream's rows were proved from. */
  chat?: {
    /** Adopts the rows' conversation as the session's chat if the status hasn't found it yet. */
    adopt(): string | undefined;
    /** The id only if the session's chat status already names it; changes nothing. */
    known(): string | undefined;
  };
}

/** One direct-route subscription. All native IDs and branch evidence stay computer-side.
 * The coordinator serializes work fairly; the background lane only calls synchronous offer(). */
export class AgentConversationStream {
  private readonly options: AgentConversationOptions;
  private closed = false;
  private ended = false;
  private follower: TranscriptFollower | null = null;
  private operation = false;
  private epoch = {};
  private due = 0;
  /** A catching-up reader has already said it is checking. */
  private checkingShown = false;
  private generation: string | null = null;
  private revision = 0;
  private appliedHistory: NonNullable<ConversationBatch["history"]> = "complete";
  private applied: Row[] = [];
  private branch: Readonly<ConversationBranch> | null = null;
  private projection: Projected[] = [];
  private projectionClipped = false;
  private snapshot: Readonly<ConversationSnapshot> | null = null;
  private snapshotCurrent = false;
  /** Newer lines were waiting in the file when the last older page was read. */
  private tailWaits = false;
  private discontinuity = 0;
  private pending: Pending | null = null;
  private cursor: Cursor | null = null;
  private history: History | null = null;
  private lastHistory: string | null = null;
  private lastHistoryResult: Extract<
    ConversationMessage,
    { type: "conversation.history.end" }
  > | null = null;
  private clear: { message: Clear; sent: boolean; deadline: number } | null = null;
  private afterClear: Clear["reason"] | null = null;
  private controls: ConversationMessage[] = [];
  private authorizedUntil = 0;
  private caughtUp = false;
  /** The queued messages last put in a ready status for this generation. */
  private queuedSent: string | null = null;
  /** Retries since missing proof, for the backoff to `CONVERSATION_RETRY_MS`. */
  private retries = 0;
  /** Waiting for proof that may come back at any moment, such as during a Herdr resync. */
  private retrying = false;
  /**
   * After a clear for a changed source, until this time, the next conversation frame is the new
   * generation's first page: interim Checking or Unavailable statuses wait. The phone keeps the
   * old rows dimmed meanwhile and swaps them for that page at once.
   */
  private replacingUntil = 0;
  private heldStatus: ConversationMessage | null = null;
  private lastSourceAt: number;
  /**
   * The source may have changed and is being proved again, with the phone's rows kept: the same
   * conversation carries on in this generation, and only a different one clears them.
   */
  private reproving: { reference: AgentTranscriptReference; since: number } | null = null;
  /** The conversation this generation's rows were read from. */
  private shown: AgentTranscriptReference | null = null;
  private unlinkedHistory = false;
  private readonly historicalBranch = new Map<string, number>();
  private readonly pairingKey: Uint8Array;

  constructor(options: AgentConversationOptions) {
    if (!StreamIdSchema.safeParse(options.subscriptionId).success)
      throw new TypeError("Invalid conversation subscription");
    this.options = { ...options };
    this.pairingKey = options.pairingKey ?? randomBytes(32);
    this.lastSourceAt = options.now();
    this.status("checking");
  }

  get sessionId(): string {
    return this.options.sessionId;
  }
  get subscriptionId(): string {
    return this.options.subscriptionId;
  }
  get needsWork(): boolean {
    return (
      !this.closed &&
      !this.ended &&
      !this.operation &&
      !this.clear &&
      this.options.enabled() &&
      this.options.now() >= this.due
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.discard();
    this.clear = null;
    this.controls = [];
  }

  invalidate(reason: Clear["reason"]): void {
    if (this.closed) return;
    this.ended ||= reason === "ended";
    if (this.ended) reason = "ended";
    // Only a source change is replaced; consent off and a session ending say so at once.
    if (reason === "changed" || reason === "skipped") {
      if (this.generation)
        this.replacingUntil = this.options.now() + CONVERSATION_LIMITS.progressMs;
    } else {
      this.replacingUntil = 0;
      this.heldStatus = null;
    }
    this.discard();
    this.controls = [];
    // A clear already in flight remains the barrier. Its reason can only be changed before send.
    if (!this.clear?.sent)
      this.clear = {
        message: {
          type: "conversation.clear",
          subscriptionId: this.subscriptionId,
          clearId: this.id(),
          reason,
        },
        sent: false,
        deadline: 0,
      };
    else if (this.clear.message.reason !== reason) this.afterClear = reason;
    this.options.wake();
  }

  /**
   * The terminal says the source may have changed, such as a new native identity generation. A
   * phone showing this conversation keeps its rows, without a Checking state, while a fresh
   * reader proves it again, however long proof is missing; only a different conversation clears them.
   */
  reprove(): void {
    if (this.closed || this.ended) return;
    const shown = this.reproving?.reference ?? this.shown;
    if (!this.generation || !shown || this.clear) {
      this.invalidate("changed");
      return;
    }
    this.reproving = {
      reference: Object.freeze({ agent: shown.agent, kind: shown.kind, value: shown.value }),
      since: this.reproving?.since ?? this.options.now(),
    };
    this.epoch = {};
    this.follower?.close();
    this.follower = null;
    this.snapshotCurrent = false;
    this.authorizedUntil = 0;
    if (this.pending && !this.pending.sent) this.pending = null;
    this.due = this.options.now();
    this.options.due?.();
    this.options.wake();
  }

  receive(message: ConversationMessage, envelopeBytes: number): void {
    if (this.closed || message.subscriptionId !== this.subscriptionId) return;
    if (
      !Number.isSafeInteger(envelopeBytes) ||
      envelopeBytes < 1 ||
      envelopeBytes > CONVERSATION_LIMITS.envelopeBytes ||
      !ConversationMessageSchema.safeParse(message).success
    ) {
      this.invalidate("unavailable");
      return;
    }
    if (message.type === "conversation.cancel") {
      this.close();
      return;
    }
    if (message.type === "conversation.cleared") {
      if (this.clear?.sent && message.clearId === this.clear.message.clearId) {
        this.clear = null;
        const after = this.afterClear;
        this.afterClear = null;
        if (after) {
          this.invalidate(after);
          return;
        }
        this.due = this.options.now();
        // The phone has dimmed the old rows; the new page's wait starts now.
        if (this.replacingUntil)
          this.replacingUntil = this.options.now() + CONVERSATION_LIMITS.progressMs;
        if (!this.options.enabled() && !this.ended) this.status("disabled");
      }
      return;
    }
    if (message.type === "conversation.refresh") {
      if (this.clear) {
        this.clear.deadline = 0;
        this.options.wake();
      } else if (!this.ended) this.invalidate(this.options.enabled() ? "changed" : "disabled");
      return;
    }
    if (!this.options.enabled() || this.clear) return;
    if (message.type === "conversation.applied") {
      this.appliedBatch(message);
      return;
    }
    if (message.type === "conversation.history.get") {
      if (message.generation !== this.generation) return;
      if (this.history?.requestId === message.requestId) return;
      if (this.history) {
        this.endHistory(message, "busy");
        return;
      }
      if (
        message.requestId === this.lastHistory &&
        this.lastHistoryResult?.requestId === message.requestId
      ) {
        this.queueControl(this.lastHistoryResult);
        return;
      }
      if (message.requestId === this.lastHistory || message.cursor !== this.cursor?.id) {
        this.endHistory(message, "changed");
        return;
      }
      this.history = { ...message };
      this.due = this.options.now();
    }
  }

  /** At most one follower operation. A stopped/retired await never restores held records. */
  async work(): Promise<void> {
    if (!this.needsWork) return;
    this.operation = true;
    const epoch = this.epoch;
    const current = () =>
      !this.closed && this.epoch === epoch && this.options.enabled() && !this.clear;
    try {
      if (!this.follower) {
        this.follower = this.options.follow();
        const follower = this.follower;
        follower?.onChange?.(() => {
          if (this.closed || this.follower !== follower) return;
          this.due = Math.min(this.due, this.options.now());
          this.options.due?.();
        });
      }
      if (!this.follower) {
        if (!this.generation) this.status("checking", "busy");
        this.due = this.options.now() + 1000;
        return;
      }
      const follower = this.follower;
      if (this.pending?.sent && this.options.now() < this.pending.deadline) {
        this.due = this.pending.deadline;
        return;
      }
      // A batch the wire hasn't taken yet, newer rows or an older page, still goes under the last
      // proof while it lasts; proving it again each pass would only add native reads while the
      // wire is full. The wire sends it on its own meanwhile; the next pass is due once the proof
      // runs out.
      if (this.pending && !this.pending.sent && this.options.now() <= this.authorizedUntil) {
        this.due = this.authorizedUntil + 1;
        this.options.wake();
        return;
      }
      if (
        this.snapshotCurrent &&
        this.snapshot &&
        this.history &&
        !this.pending &&
        this.cursor?.anchor &&
        follower.older &&
        this.pagesFromFile()
      ) {
        const result = await follower.older(this.cursor.anchor);
        if (!current() || this.follower !== follower) return;
        this.due = this.options.now() + 200;
        if (result.status === "stopped") this.stopped(result.reason);
        else if (result.status === "refresh") this.snapshotCurrent = false;
        else if (result.status === "busy") this.waitingForSource();
        else if (result.status === "reading") {
          // A page past large records takes many reads; the phone gives up after progressMs.
          this.waitingForSource();
          this.due = this.options.now();
        } else if (result.status === "unavailable") this.finishHistory("unavailable");
        else if (result.status === "page") {
          const ancestors = result.branch?.kind === "claude" ? result.branch.nodes : [];
          const knownBranches = [
            this.historicalBranch,
            new Map(
              this.branch?.kind === "claude"
                ? this.branch.nodes.map((node) => [node.id, node.start])
                : [],
            ),
            new Map(
              this.snapshot.branch?.kind === "claude"
                ? this.snapshot.branch.nodes.map((node) => [node.id, node.start])
                : [],
            ),
          ];
          if (
            ancestors.some((node) =>
              knownBranches.some(
                (known) => known.has(node.id) && known.get(node.id) !== node.start,
              ),
            )
          ) {
            this.invalidate("changed");
            return;
          }
          if (
            new Set([...this.historicalBranch.keys(), ...ancestors.map((node) => node.id)]).size >
            HISTORY_ANCESTORS
          ) {
            this.finishHistory("unavailable");
            return;
          }
          this.unlinkedHistory ||= result.history === "unlinked";
          this.tailWaits = result.behind === true;
          this.lastSourceAt = this.options.now();
          this.authorizedUntil = this.options.now() + 200;
          // An older page says nothing about the newest end, so the last proof's word stands;
          // nothing re-proves it once the page is applied to an unchanged transcript.
          if (!result.entries.length)
            this.finishHistory(
              result.history === "complete" && !this.unlinkedHistory ? "complete" : "unavailable",
            );
          else {
            const known = new Map(
              [...this.applied, ...this.projection].map((row) => [row.local, row.id]),
            );
            const rows = result.entries.map(({ entry: source, anchor }) => {
              const id = known.get(source.id) ?? this.id();
              const entry = this.wire(source, id);
              const bytes = encodeCbor(entry);
              const hash = createHash("sha256").update(bytes).digest("base64url");
              bytes.fill(0);
              return { local: source.id, id, hash, entry, anchor };
            });
            const request = this.history;
            const first = this.applied[0]!;
            const page = this.page(rows, "prepend", first.id, request.requestId, undefined, true);
            if (!page.length) this.finishHistory("unavailable");
            else
              this.queue(
                "prepend",
                page,
                this.applied,
                first.id,
                request.requestId,
                undefined,
                [],
                {
                  history: this.unlinkedHistory ? "unlinked" : result.history,
                  more: page.length < rows.length || (result.more ?? result.history !== "complete"),
                  ancestors,
                },
              );
          }
          this.options.wake();
        }
        return;
      }
      if (
        this.snapshotCurrent &&
        this.snapshot &&
        (this.pending || this.history || this.hasUpdate())
      ) {
        const proof = await follower.confirm(this.snapshot.revision);
        if (!current() || this.follower !== follower) return;
        if (proof.status === "confirmed") {
          this.lastSourceAt = this.options.now();
          this.caughtUp = proof.caughtUp;
          this.authorizedUntil = this.options.now() + 200;
          this.prepare();
          this.due = this.options.now();
          this.options.wake();
          return;
        }
        if (proof.status === "stopped") {
          this.stopped(proof.reason);
          return;
        }
        if (proof.status === "busy") {
          this.waitingForSource();
          return;
        }
        // Parsing a newer read invalidates a projection without changing source ownership.
        // Refresh from the applied baseline; never clear rows just because history was requested.
        if (this.pending?.sent) this.invalidate("changed");
        else {
          this.pending = null;
          this.snapshotCurrent = false;
          this.due = this.options.now() + 200;
        }
        return;
      }
      if (
        this.snapshotCurrent &&
        this.snapshot &&
        !this.pending &&
        !this.history &&
        follower.idle
      ) {
        // Nothing to deliver: a cheap change check, with no proof and no read. Only a change
        // leads to the poll below, whose full validation also authorizes delivering its result.
        const idle = await follower.idle();
        if (!current() || this.follower !== follower) return;
        if (idle) {
          this.lastSourceAt = this.options.now();
          this.due = this.options.now() + CONVERSATION_IDLE_CHECK_MS;
          return;
        }
      }
      const result = await follower.poll();
      if (!current() || this.follower !== follower) return;
      this.accept(result);
    } catch {
      if (current()) this.invalidate("unavailable");
    } finally {
      this.operation = false;
    }
  }

  /** Called only by the route-owned background scheduler. Returns one actual admission. */
  offer(): boolean {
    if (this.closed) return false;
    const now = this.options.now();
    if (this.clear) {
      const pending = this.clear;
      if (pending.sent && now < pending.deadline) return false;
      const sent = this.send(pending.message);
      if (this.clear === pending && sent) {
        pending.sent = true;
        pending.deadline = now + CONVERSATION_LIMITS.progressMs;
      }
      return sent;
    }
    const pending = this.pending;
    const offerable = () =>
      !!pending &&
      this.options.enabled() &&
      now <= this.authorizedUntil &&
      !(pending.sent && now < pending.deadline);
    // A batch goes before the ready status that follows it, so a new generation's first frame
    // after its clear is its first page.
    const readyOnly = this.controls.every(
      (value) => value.type === "conversation.status" && value.state === "ready",
    );
    if (this.controls.length && !(readyOnly && pending && !pending.sent && offerable())) {
      const message =
        this.controls.find((value) => value.type === "conversation.history.end") ??
        this.controls[0]!;
      if (
        message.type === "conversation.status" &&
        message.state === "ready" &&
        (!this.options.enabled() || now > this.authorizedUntil)
      )
        return false;
      const sent = this.send(message);
      if (sent) this.controls = this.controls.filter((value) => value !== message);
      return sent;
    }
    if (!pending || !offerable()) return false;
    const sent = this.send(pending.batch);
    if (this.pending === pending && sent) {
      pending.sent = true;
      pending.deadline = now + CONVERSATION_LIMITS.progressMs;
      this.due = pending.deadline;
    }
    return sent;
  }

  /**
   * Native proofs the backend withheld can be asked for again, such as once a Herdr re-subscribe
   * has settled: a stream waiting to retry missing proof tries now instead of at its backoff.
   */
  retry(): void {
    if (this.closed || this.ended || !this.retrying) return;
    this.due = Math.min(this.due, this.options.now());
    this.options.due?.();
  }

  /** Clear/control retries do not require file work or consent. */
  tick(): void {
    if (this.closed) return;
    if (this.replacingUntil && this.options.now() >= this.replacingUntil) this.endReplacing();
    if (!this.options.enabled() && (this.follower || this.generation || this.pending))
      this.invalidate("disabled");
    if (this.clear && this.options.now() >= this.clear.deadline) this.options.wake();
    else if (this.controls.length) this.options.wake();
  }

  private accept(result: TranscriptPoll): void {
    this.due = this.options.now() + 200;
    if (result.status === "busy") {
      this.waitingForSource();
      return;
    }
    if (result.status === "stopped") {
      this.stopped(result.reason);
      return;
    }
    const reproved = !!this.reproving;
    if (this.reproving) {
      // A fresh reader counts its own discontinuities, and must be proved to read the same
      // conversation before anything it reads is delivered.
      const now = this.follower?.reference;
      if (!now || !sameTranscriptReference(now, this.reproving.reference)) {
        this.reproving = null;
        this.invalidate("changed");
        return;
      }
      if (result.status === "catching-up") {
        if (result.pending) {
          // Still reading: a window past screenshots takes many reads, each with its own proof.
          this.reproving.since = this.options.now();
          this.due = this.options.now();
        } else if (this.options.now() - this.reproving.since >= CONVERSATION_LIMITS.progressMs) {
          this.reproving = null;
          this.invalidate("changed");
        }
        return;
      }
      this.reproving = null;
    } else if (result.discontinuity !== this.discontinuity && this.generation) {
      this.invalidate("skipped");
      return;
    }
    this.discontinuity = result.discontinuity;
    if (result.status === "catching-up") {
      this.snapshotCurrent = false;
      // Once per reader: an 8 MiB catch-up is over a hundred immediate reads.
      if (!this.generation) {
        if (!this.checkingShown) this.status("checking");
        this.checkingShown = true;
      } else this.waitingForSource();
      // With unread bytes, read on at the next fair turn. Without, such as a first line still
      // being written, keep the usual pause rather than re-reading the file in a tight loop.
      if (result.pending) this.due = this.options.now();
      return;
    }
    this.lastSourceAt = this.options.now();
    const snapshot = result.snapshot;
    if (snapshot.state !== "ready" || !snapshot.branch) {
      if (this.generation) this.invalidate("unavailable");
      else {
        this.status("unavailable", snapshot.state === "unsupported" ? "unsupported" : "unbound");
        this.due = this.options.now() + CONVERSATION_RETRY_MS;
      }
      return;
    }
    // Before the phone has confirmed its first page, that page's branch is the one to hold to.
    const held = this.branch ?? this.pending?.branch;
    if (held?.kind === "claude") {
      const previous = held.nodes.at(-1);
      if (
        snapshot.branch.kind !== "claude" ||
        !previous ||
        ![...snapshot.branch.nodes, ...(snapshot.branch.parallel ?? [])].some(
          (node) => node.id === previous.id && node.start === previous.start,
        )
      ) {
        const evicted =
          snapshot.branch.kind === "claude" &&
          previous &&
          snapshot.history !== "complete" &&
          (snapshot.branch.nodes[0]?.start ?? 0) > previous.start;
        this.invalidate(evicted ? "skipped" : "changed");
        return;
      }
      const prior = new Map(held.nodes.map((node) => [node.id, node.start] as const));
      if (
        snapshot.branch.nodes.some(
          (node) =>
            (prior.has(node.id) && prior.get(node.id) !== node.start) ||
            (this.historicalBranch.has(node.id) &&
              this.historicalBranch.get(node.id) !== node.start),
        )
      ) {
        this.invalidate("changed");
        return;
      }
    }
    // A document reuses its immutable entries on idle polls. Keep their wire IDs
    // and encodings while refreshing branch/revision evidence and authorization.
    if (snapshot.entries !== this.snapshot?.entries) {
      const known = new Map(
        [...this.applied, ...this.projection].map((row) => [row.local, row.id]),
      );
      const rows: Projected[] = [];
      let bytes = 0;
      this.projectionClipped = false;
      for (let index = snapshot.entries.length - 1; index >= 0; index--) {
        const source = snapshot.entries[index]!;
        if (source.id.startsWith("history:")) continue;
        const id = known.get(source.id) ?? this.id();
        const entry = this.wire(source, id);
        const encoded = encodeCbor(entry);
        bytes += encoded.byteLength;
        const hash = createHash("sha256").update(encoded).digest("base64url");
        encoded.fill(0);
        if (
          // Reserve one atomic page from the same total plaintext queue budget.
          bytes > CONVERSATION_LIMITS.queuedBytes - CONVERSATION_LIMITS.batchBytes ||
          rows.length >= CONVERSATION_LIMITS.retainedEntries
        ) {
          this.projectionClipped = true;
          break;
        }
        rows.push({ local: source.id, id, hash, entry });
      }
      rows.reverse();
      // Clipping can leave a row older pages can't start from at the top. Start at the first
      // row they can, so the rows before it come back as an older page instead of being lost.
      const anchor = this.follower?.anchor;
      if (this.projectionClipped && anchor) {
        const first = rows.findIndex(
          (row) => anchor.call(this.follower, snapshot.revision, row.local) !== null,
        );
        if (first > 0) rows.splice(0, first);
      }
      this.projection = rows;
    }
    this.snapshot = this.projectionClipped ? { ...snapshot, history: "truncated" } : snapshot;
    this.snapshotCurrent = true;
    // Older pages start from an anchor only the reader that gave it accepts: the fresh reader
    // anchors the phone's oldest row again, or takes over the old anchor when the phone has
    // paged back past what it holds. Failing both, the phone asks for no older page from it.
    if (reproved && this.cursor) this.cursor = this.cursorAgain(snapshot.revision, this.cursor);
    // A page still on its way brings its own place to go on from.
    if (reproved && this.pending?.cursor)
      this.pending.cursor = this.cursorAgain(snapshot.revision, this.pending.cursor);
    this.caughtUp = result.caughtUp;
    if (!this.generation) this.generation = this.id();
    const reference = this.follower?.reference;
    this.shown = reference
      ? Object.freeze({ agent: reference.agent, kind: reference.kind, value: reference.value })
      : null;
    this.retries = 0;
    this.retrying = false;
    if (this.hasUpdate() || this.history) {
      // The poll that produced this snapshot validated ownership in full, and nothing has
      // awaited since: deliver it in this pass instead of proving it again.
      this.authorizedUntil = this.options.now() + 200;
      this.prepare();
      this.due = this.options.now();
      this.options.wake();
    } else {
      this.authorizedUntil = 0;
      // Mid-burst, what was just read may show nothing new, such as an image: read straight on.
      this.due = this.options.now() + (result.caughtUp ? CONVERSATION_IDLE_CHECK_MS : 0);
    }
  }

  private waitingForSource(): void {
    this.due = this.options.now() + 200;
    // A phone already showing this conversation keeps showing it while the source is busy: the
    // rows stay current until the next read, so there is nothing to check.
    if (this.generation !== null) return;
    if (this.options.now() - this.lastSourceAt >= CONVERSATION_LIMITS.progressMs)
      this.status("checking", "busy");
  }

  private hasUpdate(): boolean {
    if (!this.generation || this.revision === 0) return true;
    if (
      this.controls.some((value) => value.type === "conversation.status" && value.state === "ready")
    )
      return true;
    if (this.queuedKey() !== this.queuedSent) return true;
    return this.update() !== null;
  }

  /**
   * What the phone was last told beside the rows: the queue, the rows' chat and whether it is
   * caught up. Asked on every turn, idle ones included, so it only reads the chat status. A
   * change to any of them is sent even when no row changes, so "Catching up" can't stick after
   * a read that found nothing new to show.
   */
  private queuedKey(chat = this.options.chat?.known()): string {
    return JSON.stringify([this.snapshot?.queued ?? [], chat ?? null, this.caughtUp]);
  }

  /** A ready status, with the messages seen queued in this generation's latest snapshot. */
  private readyStatus(): ConversationMessage {
    const chat = this.options.chat?.adopt();
    this.queuedSent = this.queuedKey(chat);
    const base = {
      type: "conversation.status" as const,
      subscriptionId: this.subscriptionId,
      state: "ready" as const,
      caughtUp: this.caughtUp,
    };
    const queued = (this.snapshot?.queued ?? []).map((item) => ({ ...item }));
    return {
      ...base,
      ...(queued.length ? { queued } : {}),
      ...(chat !== undefined && { chat }),
    };
  }

  /** Preserve loaded older rows outside the current source window; replace only a proven suffix. */
  private update(): {
    at: number;
    rows: Projected[];
    after: number;
    reset?: "skipped" | "changed";
  } | null {
    if (!this.applied.length)
      return this.projection.length ? { at: 0, rows: this.projection, after: 0 } : null;
    const positions = new Map(this.applied.map((row, index) => [row.local, index]));
    let start = this.projection.findIndex((row) => positions.has(row.local));
    if (start < 0) return { at: -1, rows: [], after: 0, reset: "skipped" };
    let at = positions.get(this.projection[start]!.local)!;
    // A complete applied prefix can gain notices/groups or lose superseded entries.
    // An unloaded prefix remains demand-paged; it must not be inserted as live output.
    if (this.appliedHistory === "complete") {
      if (this.snapshot?.history === "complete" && (start > 0 || at > 0))
        return { at: 0, rows: this.projection.slice(0, start), after: at };
      if (start > 0) return { at, rows: this.projection.slice(0, start), after: at };
    }
    while (
      start < this.projection.length &&
      at < this.applied.length &&
      this.projection[start]!.local === this.applied[at]!.local &&
      this.projection[start]!.hash === this.applied[at]!.hash
    ) {
      start++;
      at++;
    }
    if (start === this.projection.length)
      return at === this.applied.length ? null : { at, rows: [], after: this.applied.length };
    const first = this.projection[start]!;
    if (this.applied[at]?.local === first.local) return { at, rows: [first], after: at + 1 };
    const later = positions.get(first.local);
    if (later !== undefined)
      return later > at
        ? { at, rows: [], after: later }
        : { at: -1, rows: [], after: 0, reset: "changed" };
    let end = start;
    while (end < this.projection.length && !positions.has(this.projection[end]!.local)) end++;
    return { at, rows: this.projection.slice(start, end), after: at };
  }

  /** A cursor as the reader in use now can go on from it, or null when nothing older can come. */
  private cursorAgain(revision: number, cursor: Cursor): Cursor | null {
    const prior = cursor.anchor;
    const anchor =
      this.follower?.anchor?.(revision, cursor.local) ??
      (prior && this.follower?.adopt?.(prior) ? prior : null);
    // Rows held here before it need no anchor.
    const held = this.projection.findIndex((row) => row.local === cursor.local) > 0;
    return anchor || held ? { ...cursor, anchor } : null;
  }

  /** The phone's oldest row is as old as the rows held here, so older ones come from the file. */
  private pagesFromFile(): boolean {
    const oldest = this.cursor?.local;
    return (
      !!this.cursor?.anchor &&
      !!this.follower?.older &&
      this.applied[0]?.local === oldest &&
      this.projection.findIndex((row) => row.local === oldest) <= 0
    );
  }

  private prepare(): void {
    if (this.pending || !this.snapshot?.branch || !this.generation) return;
    if (
      this.controls.some((value) => value.type === "conversation.status" && value.state === "ready")
    ) {
      this.queueControl(this.readyStatus());
    }
    // A page the file holds stays asked for while newer rows go out; the next pass reads it.
    if (this.history && !this.pagesFromFile()) {
      const request = this.history;
      const first = this.applied[0];
      const index = this.projection.findIndex((row) => row.local === first?.local);
      if (!first || index < 0 || first.local !== this.cursor?.local) {
        this.finishHistory("changed");
        return;
      }
      if (index === 0) {
        this.finishHistory(this.snapshot.history === "complete" ? "complete" : "unavailable");
        return;
      }
      const rows = this.page(
        this.projection.slice(0, index),
        "prepend",
        first.id,
        request.requestId,
      );
      this.queue("prepend", rows, this.applied, first.id, request.requestId);
      return;
    }
    if (this.revision === 0) {
      this.queue("reset", this.page(this.projection, "reset"), []);
      return;
    }
    const update = this.update();
    if (!update) {
      this.branch = this.snapshot.branch;
      // Only the queue, chat or catch-up state changed: a ready status carries it, under the
      // same proof.
      if (this.queuedKey() !== this.queuedSent) this.queueControl(this.readyStatus());
      return;
    }
    if (update.at < 0) {
      this.invalidate(update.reset ?? "changed");
      return;
    }
    const anchor = this.applied[update.at - 1]?.id ?? null;
    const after = this.applied[update.after]?.id ?? null;
    this.queue(
      "patch",
      this.page(update.rows, "patch", anchor, undefined, after),
      this.applied.slice(0, update.at),
      anchor,
      undefined,
      after,
      this.applied.slice(update.after),
    );
  }

  private page(
    source: Projected[],
    operation: ConversationBatch["operation"],
    anchor?: string | null,
    requestId?: string,
    after?: string | null,
    physical = false,
  ): Projected[] {
    const rows: Projected[] = [];
    const newestFirst = operation !== "patch";
    const empty = this.message(operation, [], anchor, requestId, "0".repeat(22), after);
    // The list's own header is a byte longer once it holds more than 23 rows.
    let bytes = encodeCbor(empty).byteLength + 1;
    for (let i = 0; i < Math.min(source.length, CONVERSATION_LIMITS.entriesPerBatch); i++) {
      const whole = source[newestFirst ? source.length - i - 1 : i]!;
      const row = operation === "reset" ? shortStep(whole) : whole;
      bytes += encodeCbor(row.entry).byteLength;
      if (bytes > CONVERSATION_LIMITS.batchBytes) break;
      rows.push(row);
    }
    if (newestFirst) {
      rows.reverse();
      // Best to begin where the file can be read on from: the rows held here before it may be
      // gone by the time the phone asks. Not at the cost of most of the page, though.
      const follower = this.follower;
      if (!physical && follower?.anchor && this.snapshot && rows.length < source.length) {
        const { revision } = this.snapshot;
        const first = rows
          .slice(0, Math.ceil(rows.length / 2))
          .findIndex((row) => follower.anchor!(revision, row.local) !== null);
        if (first > 0) rows.splice(0, first);
      }
    }
    return rows;
  }

  private message(
    operation: ConversationBatch["operation"],
    rows: Projected[],
    anchor?: string | null,
    requestId?: string,
    cursor: string | null = null,
    after?: string | null,
  ): ConversationBatch {
    return {
      type: "conversation.batch",
      subscriptionId: this.subscriptionId,
      generation: this.generation!,
      batchId: "0".repeat(22),
      baseRevision: this.revision,
      revision: this.revision + 1,
      operation,
      ...(operation !== "reset" && { anchor: anchor ?? null }),
      ...(requestId && { requestId }),
      ...(after !== undefined && { after }),
      entries: rows.map((row) => row.entry),
      ...(operation !== "patch" && {
        olderCursor: cursor,
        history: cursor ? "unloaded" : this.snapshot!.history,
      }),
    };
  }

  private queue(
    operation: ConversationBatch["operation"],
    rows: Projected[],
    retained: Row[],
    anchor?: string | null,
    requestId?: string,
    after?: string | null,
    suffix: Row[] = [],
    physical?: {
      history: ConversationHistory;
      more: boolean;
      ancestors?: readonly Readonly<{ id: string; start: number }>[];
    },
  ): void {
    const metadata = rows.map(({ local, id, hash }) => ({ local, id, hash }));
    const proposed =
      operation === "prepend" ? [...metadata, ...retained] : [...retained, ...metadata, ...suffix];
    if (new Set(proposed.map((row) => row.local)).size !== proposed.length) {
      if (operation === "prepend") this.finishHistory("changed");
      else this.invalidate("changed");
      return;
    }
    const before = this.projection.findIndex((row) => row.local === proposed[0]?.local);
    const first = proposed[0];
    // The synthetic side-chain notice describes the whole window, not a content boundary.
    const boundary = first?.local === "unlinked-side" ? proposed[1] : first;
    const physicalAnchor = boundary
      ? (rows.find((row) => row.local === boundary.local)?.anchor ??
        this.follower?.anchor?.(this.snapshot!.revision, boundary.local) ??
        null)
      : null;
    const more = physical ? physical.more : before > 0 || this.snapshot!.history !== "complete";
    const cursor =
      operation === "patch"
        ? undefined
        : first && more && (before > 0 || physicalAnchor)
          ? { id: this.id(), local: first.local, anchor: physicalAnchor }
          : null;
    const batch = {
      ...this.message(operation, rows, anchor, requestId, cursor?.id, after),
      batchId: this.id(),
      ...(physical && {
        history:
          physical.history === "unlinked"
            ? ("unlinked" as const)
            : cursor || physical.more
              ? ("unloaded" as const)
              : physical.history,
      }),
    };
    if (!ConversationBatchSchema.safeParse(batch).success) {
      this.invalidate("unavailable");
      return;
    }
    if (operation === "reset") this.endReplacing();
    this.pending = {
      batch,
      proposed,
      branch: this.snapshot!.branch!,
      cursor,
      sent: false,
      deadline: 0,
      ...(physical?.ancestors && { ancestors: physical.ancestors }),
    };
    this.queueControl(this.readyStatus());
  }

  private appliedBatch(
    message: Extract<ConversationMessage, { type: "conversation.applied" }>,
  ): void {
    const pending = this.pending;
    if (
      !pending?.sent ||
      message.generation !== this.generation ||
      message.batchId !== pending.batch.batchId ||
      message.revision !== pending.batch.revision
    )
      return;
    const start =
      message.retainedCount === 0
        ? pending.proposed.length
        : pending.proposed.findIndex((row) => row.id === message.oldestId);
    if (
      start < 0 ||
      pending.proposed.length - start !== message.retainedCount ||
      (pending.proposed.at(-1)?.id ?? null) !== message.newestId
    ) {
      this.invalidate("unavailable");
      return;
    }
    this.applied = pending.proposed.slice(start);
    for (const node of pending.ancestors ?? []) this.historicalBranch.set(node.id, node.start);
    this.branch = pending.branch;
    this.revision = message.revision;
    if (pending.batch.history !== undefined) this.appliedHistory = pending.batch.history;
    if (start > 0) this.appliedHistory = "unloaded";
    if (pending.cursor !== undefined) this.cursor = pending.cursor;
    if (this.applied[0]?.local !== this.cursor?.local) this.cursor = null;
    if (pending.batch.operation === "prepend") {
      // Scrolling back page after page must not hold up what the agent writes meanwhile.
      if (this.tailWaits) this.snapshotCurrent = false;
      this.tailWaits = false;
      this.lastHistory = pending.batch.requestId!;
      this.lastHistoryResult = null;
      this.history = null;
    }
    this.pending = null;
    this.due = this.options.now();
  }

  private finishHistory(
    reason: Extract<ConversationMessage, { type: "conversation.history.end" }>["reason"],
  ): void {
    this.follower?.cancelOlder?.();
    if (reason === "complete") {
      this.appliedHistory = "complete";
      this.cursor = null;
    } else if (reason === "changed") this.cursor = null;
    const history = this.history!;
    this.history = null;
    this.lastHistory = history.requestId;
    this.endHistory(history, reason);
    this.lastHistoryResult = {
      type: "conversation.history.end",
      subscriptionId: this.subscriptionId,
      generation: history.generation,
      requestId: history.requestId,
      reason,
    };
  }
  private endHistory(
    request: History,
    reason: Extract<ConversationMessage, { type: "conversation.history.end" }>["reason"],
  ): void {
    this.queueControl({
      type: "conversation.history.end",
      subscriptionId: this.subscriptionId,
      generation: request.generation,
      requestId: request.requestId,
      reason,
    });
  }
  private stopped(reason: string): void {
    // The same conversation under a new native proof, or proof missing for a while, such as
    // while the terminal resynchronises: the phone keeps its rows, read-only, and the source is
    // proved again, backing off to a bounded rate. Only a different conversation proven, consent
    // off or an unsupported format clears them.
    if (
      this.generation &&
      reason !== "disabled" &&
      reason !== "unsupported" &&
      (reason === "changed" || this.reproving)
    ) {
      const retry = !!this.reproving;
      this.reprove();
      if (retry) {
        this.retrying = true;
        this.due =
          this.options.now() +
          Math.min(CONVERSATION_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.min(this.retries++, 5));
      }
      return;
    }
    this.reproving = null;
    if (this.generation)
      this.invalidate(
        reason === "disabled" ? "disabled" : reason === "changed" ? "changed" : "unavailable",
      );
    else {
      this.discard();
      this.status(
        reason === "disabled" ? "disabled" : "unavailable",
        reason === "unbound" ? "unbound" : reason === "unsupported" ? "unsupported" : "source",
      );
      // A missing identity also covers a busy shared native probe, a timed-out lookup or a
      // backend still resynchronising. Retry soon, backing off to a bounded rate while watched,
      // and at once when the backend says proofs are available again. Only a proven
      // unsupported format is terminal.
      if (reason === "unsupported") this.due = Infinity;
      else {
        this.retrying = true;
        this.due =
          this.options.now() +
          Math.min(CONVERSATION_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.min(this.retries++, 5));
      }
    }
  }
  private status(
    state: "checking" | "unavailable" | "disabled",
    reason?: "busy" | "unbound" | "unsupported" | "source",
  ): void {
    const message: ConversationMessage = {
      type: "conversation.status",
      subscriptionId: this.subscriptionId,
      state,
      ...(reason && { reason }),
    };
    if (state !== "disabled" && this.replacingUntil > this.options.now()) {
      this.heldStatus = message;
      return;
    }
    this.queueControl(message);
  }

  /** The replacement page is out, or took too long: interim statuses go out again. */
  private endReplacing(): void {
    this.replacingUntil = 0;
    const held = this.heldStatus;
    this.heldStatus = null;
    if (held && !this.generation) this.queueControl(held);
  }

  private queueControl(message: ConversationMessage): void {
    if (message.type === "conversation.status")
      this.controls = this.controls.filter((value) => value.type !== "conversation.status");
    else if (
      message.type === "conversation.history.end" &&
      this.controls.some(
        (value) =>
          value.type === "conversation.history.end" &&
          value.generation === message.generation &&
          value.requestId === message.requestId,
      )
    )
      return;
    if (this.controls.length >= 4)
      this.controls = this.controls.filter((value) => value.type !== "conversation.status");
    if (this.controls.length < 4) this.controls.push(message);
    this.options.wake();
  }
  private discard(): void {
    this.reproving = null;
    this.shown = null;
    this.checkingShown = false;
    this.queuedSent = null;
    this.epoch = {};
    this.follower?.close();
    this.follower = null;
    this.generation = null;
    this.revision = 0;
    this.appliedHistory = "complete";
    this.applied = [];
    this.branch = null;
    this.projection = [];
    this.projectionClipped = false;
    this.snapshot = null;
    this.snapshotCurrent = false;
    this.tailWaits = false;
    this.pending = null;
    this.cursor = null;
    this.history = null;
    this.lastHistory = null;
    this.lastHistoryResult = null;
    this.authorizedUntil = 0;
    this.discontinuity = 0;
    this.unlinkedHistory = false;
    this.historicalBranch.clear();
  }
  /**
   * An entry as the phone gets it: its wire ID, and the agent's own call and job IDs replaced by
   * keys that pair the same entries but say nothing about the transcript.
   */
  private wire(source: ConversationEntry, id: string): ConversationEntry {
    const { link, job, ...rest } = source;
    const key = (value: string) =>
      createHmac("sha256", this.pairingKey).update(value).digest("base64url").slice(0, 16);
    return Object.freeze({
      ...rest,
      id,
      ...(link !== undefined && { link: key(`link:${link}`) }),
      ...(job !== undefined && { job: key(`job:${job}`) }),
    });
  }
  private id(): string {
    const id = this.options.newId();
    if (!StreamIdSchema.safeParse(id).success) throw new TypeError("Invalid conversation ID");
    return id;
  }
  private send(message: ConversationMessage): boolean {
    try {
      const result = this.options.send(message);
      if (result !== true && result !== false) {
        void Promise.resolve(result).catch(() => {});
        return false;
      }
      return result;
    } catch {
      return false;
    }
  }
}
