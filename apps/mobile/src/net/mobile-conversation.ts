import {
  bytesEqual,
  CONVERSATION_LIMITS,
  type ConversationBatch,
  type ConversationMessage,
  ConversationMessageSchema,
  type ConversationQueued,
  type ConversationWireEntry,
  encodeCbor,
  SidSchema,
  StreamIdSchema,
} from "@shellbell/protocol";
import { lineUp, rekeyed, sameRow } from "./kept-rows";

export interface MobileConversationOptions {
  subscriptionId: string;
  sessionId: string;
  now: () => number;
  newRequestId: () => string;
  /** One actual direct envelope; peer delivery must be queued until this synchronous call returns. */
  send: (message: ConversationMessage) => boolean;
  /**
   * The rows this session showed before the route or subscription was replaced. They stay on
   * screen, and the first page of the same chat carries on from them.
   */
  carried?: CarriedConversation | null;
  /** How much one view keeps in memory; the protocol's own ceiling unless a caller lowers it. */
  limits?: { readonly entries: number; readonly bytes: number };
}
/** Rows on screen and the chat they belong to, handed from one subscription to the next. */
export interface CarriedConversation {
  readonly entries: readonly Readonly<ConversationWireEntry>[];
  readonly chat: string;
  /** What was known to lie above them; rows kept elsewhere don't say, and more may. */
  readonly history?: MobileConversationSnapshot["history"];
}
/** Waits before an older page that failed is asked for again without the owner's help. */
const HISTORY_RETRY_MS: readonly number[] = [500, 1000, 2000, 4000, 8000];
/** After those, how often the messages missing in the middle of the chat are asked for again. */
const GAP_RETRY_MS = 30_000;
/** Fresh generations asked for when the computer lost the place older pages continue from. */
const HISTORY_REFRESHES = 2;
export interface MobileConversationSnapshot {
  readonly state: "checking" | "ready" | "disabled" | "unavailable" | "ended";
  readonly entries: readonly Readonly<ConversationWireEntry>[];
  readonly history: NonNullable<ConversationBatch["history"]>;
  readonly historyStatus: "idle" | "loading" | "unavailable" | "limit";
  readonly canRequestOlder: boolean;
  readonly caughtUp: boolean | null;
  readonly notice: "skipped" | "evicted" | null;
  readonly reason: "unbound" | "unsupported" | "source" | "busy" | "protocol" | null;
  /**
   * Messages seen queued for the agent recently, oldest first. Never a claim that nothing else
   * is queued; empty when the latest ready status had none to report.
   */
  readonly queued?: readonly Readonly<ConversationQueued>[];
  /**
   * The chat these rows belong to (`SessionInfo.chat.id`), as the stream's latest ready status
   * named it in this generation; `null` before it has. Input from Chat names this id, never the
   * session list's, so it always matches the rows on screen.
   */
  readonly chat?: string | null;
  /**
   * Set while the rows are kept from before a reconnect or recovery: the chat they belong to.
   * They are for reading only, since `chat` is null until the computer names it again.
   */
  readonly heldChat?: string | null;
}
type Retained = { entry: Readonly<ConversationWireEntry>; bytes: number };
type Entry = Readonly<ConversationWireEntry>;
/** How many older pages are loaded to join kept rows to a new first page further down. */
const GAP_PAGES = 16;
/** The id of the row that stands for messages not loaded yet; it is not one of them. */
export const GAP_ID = "loading-between";
/** Stands where messages are not loaded yet between kept rows and the new first page. */
const GAP_ROW: Entry = Object.freeze({
  id: GAP_ID,
  kind: "status",
  text: "Messages in between are still loading",
});
/** The same place, once asking a few times brought nothing. */
const GAP_LATE_ROW: Entry = Object.freeze({
  ...GAP_ROW,
  text: "Messages in between haven’t loaded yet. Still trying.",
});
/**
 * Rows to keep for later: with messages missing in the middle, only the newer ones, which the next
 * first page carries on from. Without the marker the two halves would read as one conversation.
 */
export const withoutGap = (entries: readonly Entry[]): readonly Entry[] => {
  const gap = entries.findIndex((entry) => entry.id === GAP_ID);
  return gap < 0 ? entries : entries.slice(gap + 1);
};
type HistoryRequest = {
  id: string;
  cursor: string;
  anchor: string;
  deadline: number;
  timedOut: boolean;
  obsolete: boolean;
};

/** What the chat shows once the computer cleared it: a reason not named here brings a new page. */
function stateAfterClear(reason: string): MobileConversationSnapshot["state"] {
  return reason === "disabled" || reason === "ended" || reason === "unavailable"
    ? reason
    : "checking";
}

/** Memory-only, one route/session. A clear acknowledgement gates the next generation. */
export class MobileConversation {
  private readonly options: MobileConversationOptions;
  private readonly limits: { readonly entries: number; readonly bytes: number };
  private started = false;
  private closed = false;
  private sending = false;
  private cancelPending = false;
  private recovering = false;
  private refreshRetry: { deadline: number; attempts: number } | null = null;
  private generation: string | null = null;
  private retiredGeneration: string | null = null;
  private revision = 0;
  private lastBatch: ConversationBatch | null = null;
  private lastClear: string | null = null;
  private pendingClear: { id: string } | null = null;
  private barrier = false;
  private retained: Retained[] = [];
  private retainedBytes = 0;
  private cursor: string | null = null;
  private pendingHistory: HistoryRequest | null = null;
  private lastRequestId: string | null = null;
  private state: MobileConversationSnapshot["state"] = "checking";
  private history: MobileConversationSnapshot["history"] = "complete";
  private historyStatus: MobileConversationSnapshot["historyStatus"] = "idle";
  private caughtUp: boolean | null = null;
  private notice: MobileConversationSnapshot["notice"] = null;
  private reason: MobileConversationSnapshot["reason"] = null;
  private entries: readonly Readonly<ConversationWireEntry>[] = Object.freeze([]);
  private queued: readonly Readonly<ConversationQueued>[] = Object.freeze([]);
  private chat: string | null = null;
  /**
   * The rows on screen when the computer last replaced the generation for the same source
   * (recovery or a changed-source clear), and the chat they showed: kept until the next first page
   * says whether it carries on from them.
   */
  private held: CarriedConversation | null = null;
  /**
   * Rows of `held` above the new generation's first page. Shown above it once the generation's
   * ready status names the same chat, while older pages load them again, one page at a time.
   * `gap` is set while that page starts below them all, as after a long time away: how many more
   * pages may be loaded to reach them.
   */
  private older: {
    entries: readonly Entry[];
    chat: string;
    history?: MobileConversationSnapshot["history"];
    confirmed: boolean;
    gap?: number;
  } | null = null;
  /**
   * The row already on screen for a row of this generation, by its id here. A new generation
   * names the same rows afresh; keeping the shown ids keeps the list where the owner left it.
   */
  private aliases = new Map<string, Entry>();
  private renamed = new WeakMap<Entry, Entry>();
  /** The size of a kept row, measured once. */
  private readonly keptSizes = new WeakMap<Entry, number>();
  private historyRetry: { deadline: number } | null = null;
  private historyFailures = 0;
  private historyRefreshes = 0;
  /** How many rows showed when the place was last lost: loading that many again is no progress. */
  private lostWith: number | null = null;
  /** The computer lost the place older pages continue from, and only the owner asks again. */
  private placeLost = false;
  private shown: {
    entries: readonly Entry[];
    older: readonly Entry[] | null;
    gap: Entry | null;
    view: readonly Entry[];
  } | null = null;

  constructor({ carried, ...options }: MobileConversationOptions) {
    // The carried rows are kept only as `held`: let go of there, they must be gone.
    this.options = options;
    this.limits = options.limits ?? {
      entries: CONVERSATION_LIMITS.retainedEntries,
      bytes: CONVERSATION_LIMITS.retainedBytes,
    };
    if (
      !StreamIdSchema.safeParse(this.options.subscriptionId).success ||
      !SidSchema.safeParse(this.options.sessionId).success ||
      this.time() === null
    )
      throw new TypeError("Invalid conversation view");
    if (carried?.entries.length) this.held = { ...carried };
  }

  /** The rows on screen for the subscription that replaces this one, if they name their chat. */
  carry(): CarriedConversation | null {
    if (this.closed || this.state === "disabled" || this.state === "ended") return null;
    const chat = this.older?.chat ?? this.chat ?? this.held?.chat;
    const entries = withoutGap(this.view());
    return entries.length && chat ? { entries, chat, history: this.above() } : null;
  }

  get snapshot(): Readonly<MobileConversationSnapshot> {
    const holding = this.holding();
    return Object.freeze({
      // Rows kept through a reconnect or recovery stay readable rather than giving way to a notice.
      state: holding ? "ready" : this.state,
      entries: this.view(),
      heldChat: holding ? this.held!.chat : this.unconfirmedGap() ? this.older!.chat : null,
      history: this.above(),
      // With no room for another page nothing more loads, whether or not one was asked for.
      historyStatus:
        this.historyStatus === "idle" &&
        this.cursor &&
        !this.hasHistoryRoom() &&
        !this.unconfirmedGap() &&
        this.above() !== "complete"
          ? "limit"
          : this.historyStatus,
      caughtUp: this.caughtUp,
      notice: this.notice,
      reason: holding ? null : this.reason,
      queued: this.queued,
      chat: this.chat,
      canRequestOlder:
        !this.closed &&
        this.state === "ready" &&
        !this.unconfirmedGap() &&
        this.retained.length > 0 &&
        this.hasHistoryRoom() &&
        (this.canFindPlace() ||
          (!!this.cursor && (!this.pendingHistory || this.pendingHistory.timedOut))),
    });
  }

  get subscribed(): boolean {
    return this.started && !this.closed;
  }

  start(): boolean {
    if (this.closed || this.started) return false;
    this.started = true;
    this.state = "checking";
    this.reason = null;
    const sent = this.send({
      type: "conversation.subscribe",
      subscriptionId: this.options.subscriptionId,
      sessionId: this.options.sessionId,
    });
    if (!sent && !this.closed) {
      this.started = false;
      this.state = "unavailable";
      this.reason = "source";
    }
    return sent;
  }

  receive(message: unknown, envelopeBytes: number): boolean {
    if (
      this.closed ||
      !this.started ||
      !message ||
      typeof message !== "object" ||
      (message as { subscriptionId?: unknown }).subscriptionId !== this.options.subscriptionId
    )
      return false;
    if (
      !Number.isSafeInteger(envelopeBytes) ||
      envelopeBytes < 1 ||
      envelopeBytes > CONVERSATION_LIMITS.envelopeBytes
    ) {
      this.recover();
      return false;
    }
    const parsed = ConversationMessageSchema.safeParse(message);
    if (!parsed.success) {
      this.recover();
      return false;
    }
    const value = parsed.data;
    switch (value.type) {
      case "conversation.clear": {
        if (value.clearId !== this.lastClear) {
          // A changed source may be the same chat proved again, and one that skipped ahead is:
          // its rows are kept to reconcile.
          if (value.reason === "changed" || value.reason === "skipped") this.hold();
          else this.held = null;
          this.discard();
          this.barrier = true;
          this.recovering = false;
          this.refreshRetry = null;
          this.lastClear = value.clearId;
          this.pendingClear = { id: value.clearId };
          this.state = stateAfterClear(value.reason);
          // Kept rows show where some are missing, and those load by themselves.
          this.notice = value.reason === "skipped" && !this.held ? "skipped" : null;
          this.reason = value.reason === "unavailable" ? "source" : null;
        }
        const pending = this.pendingClear;
        const sent = this.send({
          type: "conversation.cleared",
          subscriptionId: this.options.subscriptionId,
          clearId: value.clearId,
        });
        if (sent && !this.closed && pending && this.pendingClear === pending) {
          this.pendingClear = null;
          this.barrier = false;
          this.recovering = false;
          this.refreshRetry = null;
          this.state = stateAfterClear(value.reason);
        }
        return true;
      }
      case "conversation.status":
        if (
          (this.recovering || this.barrier) &&
          (value.state === "ready" || value.state === "checking")
        )
          return false;
        if (value.state === "disabled" || value.state === "unavailable") {
          this.barrier ||= this.generation !== null;
          this.held = null;
          this.discard();
          this.refreshRetry = null;
          this.recovering = false;
        }
        this.state = value.state;
        this.reason = value.reason ?? null;
        // A ready status names the chat its generation shows; the name stays until the
        // generation ends.
        if (value.state === "ready") {
          const named = (value as { chat?: unknown }).chat;
          if (typeof named === "string" && named) this.chat = named;
          this.confirmOlder();
        } else this.chat = null;
        // Only a ready status carries the queue; one without it reports none, replacing the last.
        this.queued =
          value.state === "ready" && value.queued?.length
            ? Object.freeze(value.queued.map((item) => Object.freeze({ ...item })))
            : Object.freeze([]);
        this.caughtUp = value.caughtUp ?? null;
        // The skip notice explains a reset; once the new generation is current it is stale.
        if (this.notice === "skipped" && this.generation !== null && value.caughtUp === true)
          this.notice = null;
        return true;
      case "conversation.batch":
        return this.apply(value);
      case "conversation.history.end": {
        const pending = this.pendingHistory;
        if (value.generation !== this.generation || value.requestId !== pending?.id) return false;
        this.pendingHistory = null;
        if (pending.obsolete) {
          this.historyStatus = "limit";
          return true;
        }
        if (value.reason === "changed") {
          this.cursor = null;
          this.historyRetry = null;
          this.historyStatus = "unavailable";
          // The computer lost the place to continue from. A fresh generation finds it again, and
          // the rows on screen stay while it does.
          this.lostWith = Math.max(this.lostWith ?? 0, this.view().length);
          if (this.chat && this.historyRefreshes < HISTORY_REFRESHES) {
            this.historyRefreshes++;
            this.recover(true);
          } else {
            this.placeLost = true;
            this.dropGap();
          }
          return true;
        }
        if (value.reason === "complete") {
          this.older = null;
          this.cursor = null;
          this.history = "complete";
          this.historyStatus = "idle";
        } else {
          // The computer repeats its answer to a request id, so trying again takes a new one.
          this.failHistory();
        }
        return true;
      }
      default:
        this.recover();
        return false;
    }
  }

  requestOlder(): boolean {
    if (this.canFindPlace() && this.hasHistoryRoom()) {
      // A fresh generation finds the place again; the rows on screen stay while it does.
      this.recover(true);
      return true;
    }
    if (
      this.closed ||
      !this.started ||
      this.state !== "ready" ||
      !this.generation ||
      !this.cursor ||
      this.barrier
    )
      return false;
    if (!this.hasHistoryRoom()) {
      this.historyStatus = "limit";
      return false;
    }
    if (this.pendingHistory && !this.pendingHistory.timedOut) return false;
    this.historyRetry = null;
    const now = this.time();
    if (now === null) {
      this.recover();
      return false;
    }
    let pending = this.pendingHistory;
    if (!pending) {
      let id: string;
      try {
        id = this.options.newRequestId();
      } catch {
        this.historyStatus = "unavailable";
        return false;
      }
      const anchor = this.retained[0]?.entry.id;
      if (!StreamIdSchema.safeParse(id).success || id === this.lastRequestId || !anchor) {
        this.historyStatus = "unavailable";
        return false;
      }
      pending = {
        id,
        cursor: this.cursor,
        anchor,
        deadline: now + CONVERSATION_LIMITS.progressMs,
        timedOut: false,
        obsolete: false,
      };
      this.lastRequestId = id;
      this.pendingHistory = pending;
    }
    pending.deadline = now + CONVERSATION_LIMITS.progressMs;
    pending.timedOut = false;
    this.historyStatus = "loading";
    const sent = this.send({
      type: "conversation.history.get",
      subscriptionId: this.options.subscriptionId,
      generation: this.generation,
      requestId: pending.id,
      cursor: pending.cursor,
    });
    if (!sent && this.pendingHistory === pending) {
      pending.timedOut = true;
      this.failHistory();
    }
    return sent;
  }

  tick(): void {
    if (this.closed) return;
    const now = this.time();
    if (now === null) {
      this.recover();
      return;
    }
    if (this.refreshRetry && now >= this.refreshRetry.deadline) this.sendRefresh(this.refreshRetry);
    if (
      this.pendingHistory &&
      !this.pendingHistory.timedOut &&
      now >= this.pendingHistory.deadline
    ) {
      this.pendingHistory.timedOut = true;
      this.failHistory();
    }
    if (this.historyRetry && now >= this.historyRetry.deadline) {
      this.historyRetry = null;
      if (!this.requestOlder() && !this.historyRetry) this.dropGap();
    }
  }

  /** Nothing loads the messages in between any more: the rows above them can't be joined. */
  private dropGap(): void {
    if (this.older?.gap !== undefined) this.older = null;
  }

  /** An older page didn't come: say so, and ask again shortly, a bounded number of times. */
  private failHistory(): void {
    this.historyStatus = "unavailable";
    // With messages missing in the middle it keeps asking, slowly: the rows above them are what
    // the owner is reading, and a connection that stalled must not take them away.
    const wait =
      HISTORY_RETRY_MS[this.historyFailures] ??
      (this.older?.gap !== undefined ? GAP_RETRY_MS : undefined);
    const now = this.time();
    if (wait === undefined || now === null) {
      this.historyRetry = null;
      this.dropGap();
      return;
    }
    this.historyFailures++;
    this.historyRetry = { deadline: now + wait };
  }

  nextDeadline(): number | null {
    if (this.closed) return null;
    const history =
      this.pendingHistory && !this.pendingHistory.timedOut ? this.pendingHistory.deadline : null;
    const deadlines = [history, this.refreshRetry?.deadline, this.historyRetry?.deadline].filter(
      (value): value is number => typeof value === "number",
    );
    return deadlines.length ? Math.min(...deadlines) : null;
  }

  refresh(): void {
    if (!this.closed && this.started) this.recover(true);
  }

  malformed(): void {
    if (!this.closed && this.started) this.recover();
  }

  /** An authenticated hello can announce owner opt-out before the clear control arrives. */
  disable(): void {
    if (this.closed) return;
    this.held = null;
    this.barrier ||= this.generation !== null;
    this.discard();
    this.refreshRetry = null;
    this.recovering = false;
    this.state = "disabled";
    this.reason = null;
  }

  /** Route loss, leaving the session and revocation all discard held records before any callback. */
  close(): void {
    if (this.closed) return;
    const notify = this.started;
    this.closed = true;
    this.held = null;
    this.discard();
    this.refreshRetry = null;
    this.pendingClear = null;
    this.lastClear = null;
    this.retiredGeneration = null;
    this.lastRequestId = null;
    this.state = "ended";
    this.notice = null;
    this.reason = null;
    if (notify) {
      if (this.sending) this.cancelPending = true;
      else
        this.send(
          { type: "conversation.cancel", subscriptionId: this.options.subscriptionId },
          true,
        );
    }
  }

  private apply(batch: ConversationBatch): boolean {
    if (this.state === "disabled" || this.state === "ended") return false;
    if (
      this.generation === batch.generation &&
      this.revision === batch.revision &&
      this.lastBatch?.batchId === batch.batchId
    ) {
      // A batch sent again must be the same one; only then is comparing them worth the time.
      if (!bytesEqual(encodeCbor(this.lastBatch), encodeCbor(batch))) {
        this.recover();
        return false;
      }
      this.acknowledge(batch);
      return true;
    }
    if (
      this.barrier ||
      (batch.operation === "reset"
        ? this.generation !== null || batch.generation === this.retiredGeneration
        : this.generation !== batch.generation) ||
      batch.baseRevision !== this.revision
    ) {
      this.recover();
      return false;
    }
    let retained: Retained[];
    let suffix: Retained[] = [];
    if (batch.operation === "reset") retained = [];
    else if (batch.operation === "patch") {
      const index =
        batch.anchor === null
          ? -1
          : this.retained.findLastIndex(({ entry }) => entry.id === batch.anchor);
      if (
        (batch.anchor === null && this.retained.length !== 0 && batch.after === undefined) ||
        (batch.anchor !== null && index < 0)
      ) {
        this.recover();
        return false;
      }
      retained = this.retained.slice(0, index + 1);
      if (batch.after !== undefined && batch.after !== null) {
        const after = this.retained.findLastIndex(({ entry }) => entry.id === batch.after);
        if (after <= index) {
          this.recover();
          return false;
        }
        suffix = this.retained.slice(after);
      }
    } else {
      const pending = this.pendingHistory;
      if (
        !pending ||
        pending.id !== batch.requestId ||
        pending.anchor !== batch.anchor ||
        (!pending.obsolete && this.retained[0]?.entry.id !== batch.anchor)
      ) {
        this.recover();
        return false;
      }
      if (pending.obsolete) {
        // The live tail evicted this page's anchor while the request was in flight.
        // Account for the applied batch without joining across the missing boundary.
        this.revision = batch.revision;
        this.lastBatch = batch;
        this.pendingHistory = null;
        this.historyStatus = "limit";
        this.acknowledge(batch);
        return true;
      }
      retained = [...this.retained];
    }
    // Looked up by the batch's few ids, not by an index of a long chat rebuilt for every batch.
    const ids = new Set(batch.entries.map((entry) => entry.id));
    const taken = ({ entry }: Retained) => ids.has(entry.id);
    if (ids.size && (retained.some(taken) || suffix.some(taken))) {
      this.recover();
      return false;
    }
    const incoming = batch.entries.map((value) => {
      const entry = Object.freeze({ ...value });
      const bytes = encodeCbor(entry);
      const length = bytes.byteLength;
      bytes.fill(0);
      return { entry, bytes: length };
    });
    const combined =
      batch.operation === "prepend"
        ? [...incoming, ...retained]
        : [...retained, ...incoming, ...suffix];
    let bytes = combined.reduce((total, row) => total + row.bytes, 0);
    let first = 0;
    while (combined.length - first > this.limits.entries || bytes > this.limits.bytes)
      bytes -= combined[first++]!.bytes;
    this.retained = combined.slice(first);
    this.retainedBytes = bytes;
    this.entries = Object.freeze(this.retained.map(({ entry }) => entry));
    if (batch.operation === "reset") {
      // A new generation's first page: rows kept from before that it carries on from stay above
      // it, once the generation names the same chat.
      const held = this.held;
      this.held = null;
      // Nothing joins until the ready status names the chat: two chats can meet at a common row.
      this.older = held && { ...held, confirmed: false, gap: GAP_PAGES };
    } else if (batch.operation === "prepend" && this.older?.gap !== undefined) {
      this.older = this.join(this.older, this.older.gap - 1);
    } else if (batch.operation === "prepend" && this.older) {
      // The page loaded again: those rows are the generation's own now, if they are the same.
      const kept = this.older.entries;
      const page = incoming.map(({ entry }) => entry);
      const overlap = Math.min(kept.length, page.length);
      const same = page
        .slice(page.length - overlap)
        .every((entry, index) => sameRow(entry, kept[kept.length - overlap + index]!));
      if (same)
        page.slice(page.length - overlap).forEach((entry, index) => {
          this.aliases.set(entry.id, kept[kept.length - overlap + index]!);
        });
      this.older =
        same && overlap < kept.length
          ? {
              ...this.older,
              entries: rekeyed(
                kept.slice(0, kept.length - overlap),
                page
                  .slice(page.length - overlap)
                  .map((entry, index) => [kept[kept.length - overlap + index], entry] as const),
              ),
            }
          : same
            ? null
            : // One of them changed or moved while away: they meet around it.
              this.join(this.older, 0, page.length);
    }
    if (first > 0) this.older = null;
    this.generation = batch.generation;
    this.revision = batch.revision;
    this.lastBatch = batch;
    this.state = "ready";
    this.reason = null;
    this.recovering = false;
    this.refreshRetry = null;
    if (batch.olderCursor !== undefined) this.cursor = batch.olderCursor;
    if (batch.history !== undefined) this.history = batch.history;
    if (batch.operation === "prepend") {
      this.pendingHistory = null;
      this.historyStatus = "idle";
      this.historyRetry = null;
      this.historyFailures = 0;
      // While kept rows are still loading again, a place lost each time must not refresh forever.
      // Nor may a page that only brings back what showed before the place was lost.
      if (!this.older && (this.lostWith === null || this.view().length > this.lostWith)) {
        this.historyRefreshes = 0;
        this.lostWith = null;
      }
    }
    if (first > 0) {
      this.notice = "evicted";
      this.cursor = null;
      this.placeLost = false;
      this.history = "unloaded";
      this.historyStatus = "limit";
      if (this.pendingHistory && this.pendingHistory.anchor !== this.retained[0]?.entry.id) {
        this.pendingHistory.obsolete = true;
        this.pendingHistory.timedOut = true;
      }
    }
    this.acknowledge(batch);
    if (batch.operation === "prepend") this.restoreOlder();
    // The ready status can come before the first page it is about.
    else if (batch.operation === "reset" && this.chat !== null) this.confirmOlder();
    this.capOlder();
    return true;
  }

  /**
   * The kept rows above this generation's own, which take the ids of kept rows they show again.
   * Null when none are, or when they don't meet within `pages` more pages.
   * `again` is how many of the first rows are a page loaded again.
   */
  private join(kept: CarriedConversation, pages: number, again = 0): MobileConversation["older"] {
    const line = lineUp(kept.entries, this.entries);
    if (!line) return pages > 0 ? { ...kept, confirmed: true, gap: pages } : null;
    this.entries.forEach((entry, index) => {
      const before = line.rowOf(index);
      if (before && before.kind === entry.kind) this.aliases.set(entry.id, before);
    });
    if (!line.above) return null;
    const left = kept.entries.slice(0, line.above);
    // Of a page loaded `again`, a row that moved down into it is shown there, not twice. Only of
    // that page: a new message can repeat an old one word for word.
    this.entries.slice(0, again).forEach((entry, index) => {
      const before = line.rowOf(index);
      if (before && sameRow(before, entry)) return;
      const moved = left.findLastIndex((row) => sameRow(row, entry));
      if (moved >= 0) left.splice(moved, 1);
    });
    const above = rekeyed(
      left,
      this.entries.map((entry, index) => [line.rowOf(index), entry] as const),
    );
    return { entries: above, chat: kept.chat, history: kept.history, confirmed: true };
  }

  /** Kept rows with a gap below them, of a chat this generation has not yet named as its own. */
  private unconfirmedGap(): boolean {
    return this.older?.gap !== undefined && !this.older.confirmed;
  }

  /** Keeps the rows on screen to reconcile the next generation with. */
  private hold(): void {
    const entries = withoutGap(this.view());
    const chat = this.older?.chat ?? this.chat ?? this.held?.chat;
    if (entries.length && chat) this.held = { entries, chat, history: this.above() };
  }

  /** The generation's ready status names its chat: kept rows show only above the same one. */
  private confirmOlder(): void {
    const older = this.older;
    if (!older || older.confirmed) return;
    if (this.chat !== older.chat) {
      this.older = null;
      this.aliases = new Map();
      this.renamed = new WeakMap();
      this.shown = null;
      return;
    }
    this.older = this.join(older, GAP_PAGES);
    this.restoreOlder();
    this.capOlder();
  }

  /**
   * Kept rows count against the same limits as the generation's own: the oldest go first. Without
   * this, each return to a busy chat would add a page to rows that were never let go.
   */
  private capOlder(): void {
    const older = this.older;
    // Not before the chat is named and its rows lined up: until then the first page's rows may
    // be kept ones, counted twice.
    if (!older?.confirmed || !older.entries.length) return;
    const room = this.limits.entries - this.retained.length;
    let bytes = this.limits.bytes - this.retainedBytes;
    // Counted from the newest kept row up, stopping at the first that doesn't fit.
    let first = older.entries.length;
    while (first > 0 && older.entries.length - first < room) {
      bytes -= this.keptBytes(older.entries[first - 1]!);
      if (bytes < 0) break;
      first--;
    }
    if (first === 0) return;
    // With none left there is nothing for the pages in between to reach.
    this.older =
      first === older.entries.length
        ? null
        : { ...older, entries: older.entries.slice(first), history: "unloaded" };
  }

  private keptBytes(entry: Entry): number {
    let size = this.keptSizes.get(entry);
    if (size === undefined) {
      const bytes = encodeCbor(entry);
      size = bytes.byteLength;
      bytes.fill(0);
      this.keptSizes.set(entry, size);
    }
    return size;
  }

  /** Asks for the next older page while kept rows above the generation's own remain. */
  private restoreOlder(): void {
    if (!this.older?.confirmed || this.pendingHistory) return;
    if (this.requestOlder() || this.pendingHistory) return;
    // At the very beginning, kept rows from before it aren't this chat's any more. Short of it,
    // those already joined stay: only what a gap separates can't be shown.
    if (this.history === "complete") this.older = null;
    else this.dropGap();
  }

  /** What lies above the first row on screen, as far as anybody has said. */
  private above(): MobileConversationSnapshot["history"] {
    const kept = this.holding() ? this.held : this.older?.entries.length ? this.older : null;
    return kept ? (kept.history ?? "unloaded") : this.history;
  }

  /**
   * Kept rows are all there is to show: no generation has sent its first page yet. A ready status
   * may come before that page; the rows stay unless it names another chat.
   */
  private holding(): boolean {
    return (
      !!this.held &&
      this.generation === null &&
      !this.closed &&
      (this.state === "checking" ||
        (this.state === "unavailable" && this.recovering) ||
        (this.state === "ready" && (this.chat === null || this.chat === this.held.chat)))
    );
  }

  /** The rows on screen: kept older rows above the generation's own, under the ids shown before. */
  private view(): readonly Entry[] {
    if (this.holding()) return this.held!.entries;
    const older = this.older?.entries ?? null;
    if (older && this.unconfirmedGap()) return older;
    const gap =
      this.older?.gap === undefined
        ? null
        : this.historyFailures > HISTORY_RETRY_MS.length
          ? GAP_LATE_ROW
          : GAP_ROW;
    if (!older?.length && this.aliases.size === 0) return this.entries;
    const shown = this.shown;
    if (shown?.entries === this.entries && shown.older === older && shown.gap === gap)
      return shown.view;
    const view = Object.freeze([
      ...(older ?? []),
      ...(gap ? [gap] : []),
      ...this.entries.map((entry) => this.alias(entry)),
    ]);
    this.shown = { entries: this.entries, older, gap, view };
    return view;
  }

  private alias(entry: Entry): Entry {
    const before = this.aliases.get(entry.id);
    if (!before) return entry;
    let named = this.renamed.get(entry);
    if (!named) {
      const same = before.link === entry.link && before.job === entry.job && sameRow(before, entry);
      named = same ? before : Object.freeze({ ...entry, id: before.id });
      this.renamed.set(entry, named);
    }
    return named;
  }

  private acknowledge(batch: ConversationBatch): void {
    this.send({
      type: "conversation.applied",
      subscriptionId: this.options.subscriptionId,
      generation: batch.generation,
      batchId: batch.batchId,
      revision: batch.revision,
      oldestId: this.retained[0]?.entry.id ?? null,
      newestId: this.retained.at(-1)?.entry.id ?? null,
      retainedCount: this.retained.length,
    });
  }

  private recover(force = false): void {
    if (
      this.closed ||
      this.state === "disabled" ||
      this.state === "ended" ||
      (this.recovering && !force)
    )
      return;
    this.hold();
    this.discard();
    this.barrier = true;
    this.recovering = true;
    this.state = "unavailable";
    this.reason = "protocol";
    const retry = { deadline: this.time() ?? 0, attempts: 0 };
    this.refreshRetry = retry;
    this.sendRefresh(retry);
  }

  private sendRefresh(retry: { deadline: number; attempts: number }): void {
    const sent = this.send({
      type: "conversation.refresh",
      subscriptionId: this.options.subscriptionId,
    });
    if (this.refreshRetry !== retry || this.closed) return;
    {
      const now = this.time();
      if (now === null) {
        this.refreshRetry = null;
        this.recovering = false;
        return;
      }
      retry.deadline =
        now +
        (sent
          ? CONVERSATION_LIMITS.progressMs
          : Math.min(5_000, 250 * 2 ** Math.min(retry.attempts++, 5)));
    }
  }

  private discard(): void {
    if (this.generation) this.retiredGeneration = this.generation;
    this.generation = null;
    this.revision = 0;
    this.lastBatch = null;
    this.retained = [];
    this.retainedBytes = 0;
    this.entries = Object.freeze([]);
    this.queued = Object.freeze([]);
    this.chat = null;
    this.cursor = null;
    this.placeLost = false;
    this.history = "complete";
    this.historyStatus = "idle";
    this.caughtUp = null;
    this.pendingHistory = null;
    this.older = null;
    this.shown = null;
    this.aliases = new Map();
    this.renamed = new WeakMap();
    this.historyRetry = null;
    this.historyFailures = 0;
  }

  /** Whether asking for a fresh generation can find the lost place and keep the rows on screen. */
  private canFindPlace(): boolean {
    return this.placeLost && this.chat !== null && !this.closed && this.state === "ready";
  }

  private hasHistoryRoom(): boolean {
    return (
      this.retained.length + CONVERSATION_LIMITS.entriesPerBatch <= this.limits.entries &&
      this.retainedBytes + CONVERSATION_LIMITS.envelopeBytes <= this.limits.bytes
    );
  }

  private time(): number | null {
    try {
      const now = this.options.now();
      return Number.isFinite(now) ? now : null;
    } catch {
      return null;
    }
  }

  private send(message: ConversationMessage, closing = false): boolean {
    if ((this.closed && !closing) || this.sending) return false;
    this.sending = true;
    try {
      const sent = this.options.send(message);
      if (sent !== true && sent !== false) {
        // A malformed async adapter must not create an unhandled rejection.
        void Promise.resolve(sent).catch(() => {});
        return false;
      }
      return sent;
    } catch {
      return false;
    } finally {
      this.sending = false;
      if (this.cancelPending) {
        this.cancelPending = false;
        this.send(
          { type: "conversation.cancel", subscriptionId: this.options.subscriptionId },
          true,
        );
      }
    }
  }
}
