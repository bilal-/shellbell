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
}
/** Waits before an older page that failed is asked for again without the owner's help. */
const HISTORY_RETRY_MS: readonly number[] = [500, 1000, 2000, 4000, 8000];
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
/**
 * Two rows the computer sent, perhaps in different generations, show the same thing. The keys that
 * pair a call with its result or a job may be new in each subscription, so only having one counts.
 */
function sameRow(a: Entry, b: Entry): boolean {
  // Settles nearly every pair at once: lining up a long chat compares thousands.
  if (a.kind !== b.kind || a.text !== b.text || a.detail !== b.detail) return false;
  if (!a.link !== !b.link || !a.job !== !b.job) return false;
  const { id: _a, link: _aLink, job: _aJob, ...left } = a;
  const { id: _b, link: _bLink, job: _bJob, ...right } = b;
  const keys = Object.keys(left).sort();
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        JSON.stringify((left as Record<string, unknown>)[key]) ===
        JSON.stringify((right as Record<string, unknown>)[key]),
    )
  );
}
/**
 * `shown` is `held` as a first page sends a large step: its text cut short, without its detail.
 * The whole step follows as a patch, so the two are the same row.
 */
function shortenedRow(held: Entry, shown: Entry): boolean {
  if (!shown.truncated || shown.detail !== undefined || !shown.text) return false;
  const { detail: _detail, truncated: _truncated, ...rest } = held;
  const { truncated: _shown, ...short } = shown;
  return held.text.startsWith(shown.text) && sameRow({ ...rest, text: shown.text }, short);
}
/**
 * Where `page`, a new generation's first page of the same chat, carries on in `held`: how many
 * held rows lie `above` it, and the held row that page row `i` is, if any. Null when the two don't
 * line up. A row can have changed or moved while away, so the first few page rows are each tried
 * as the match.
 */
function lineUp(
  held: readonly Entry[],
  page: readonly Entry[],
): { above: number; rowOf: (index: number) => Entry | undefined } | null {
  const same = (a: Entry, b: Entry) => sameRow(a, b) || shortenedRow(a, b);
  // The page reaches the newest message, so what follows a match is in it too, but for rows that
  // changed or went. A short exchange said twice, such as "continue", is no match by itself.
  const inPage = new Set(page.map((entry) => `${entry.kind}\n${entry.text}`));
  const cut = page.filter((entry) => entry.truncated);
  /** How many held rows from each one on are in the page. */
  const found = new Uint32Array(held.length + 1);
  for (let i = held.length - 1; i >= Math.max(0, held.length - page.length); i--) {
    const entry = held[i]!;
    const there =
      inPage.has(`${entry.kind}\n${entry.text}`) || cut.some((shown) => shortenedRow(entry, shown));
    found[i] = found[i + 1]! + (there ? 1 : 0);
  }
  const carriesOn = (rest: number, run: number) => {
    const left = held.length - rest;
    return left <= Math.max(4, run) || (left <= page.length && found[rest]! * 2 >= left);
  };
  let best: { run: number; first: number; at: number } | null = null;
  for (let first = 0; first < Math.min(4, page.length); first++)
    for (let at = first; at < held.length; at++) {
      // Neither longer than the best so far nor as long and further down.
      const most = Math.min(held.length - at, page.length - first);
      if (best && (most < best.run || (most === best.run && at - first <= best.at - best.first)))
        continue;
      let run = 0;
      while (
        at + run < held.length &&
        first + run < page.length &&
        same(held[at + run]!, page[first + run]!)
      )
        run++;
      // The overlap runs to the end of the held rows, or at least two rows in.
      if (!run || (at + run < held.length && (run < 2 || !carriesOn(at + run, run)))) continue;
      if (!best || run > best.run || (run === best.run && at - first > best.at - best.first))
        best = { run, first, at };
    }
  // Every held row can lie further down the page, as when loading back steps over a short chat.
  for (let first = 1; !best && first < page.length; first++) {
    let run = 0;
    while (run < held.length && first + run < page.length && same(held[run]!, page[first + run]!))
      run++;
    if (run && (run === held.length || run >= 2)) best = { run, first, at: 0 };
  }
  if (!best) return null;
  const { first, at } = best;
  if (first > at)
    return { above: 0, rowOf: (index) => (index < first ? undefined : held[index - first]) };
  let above = at - first;
  // Held rows that moved to the end, as a checklist does, leave the page's first row further up.
  if (first > 0 && !same(held[above]!, page[0]!))
    for (let up = above - 1; up >= Math.max(0, above - 4); up--)
      if (same(held[up]!, page[0]!)) {
        above = up;
        break;
      }
  return {
    above,
    rowOf: (index) => held[index < first ? above + index : at + index - first],
  };
}
/**
 * Kept rows with the pairing keys the computer uses now, learned from rows it sent again: a call
 * among them still finds its result, and a job its end, further down.
 */
function rekeyed(
  rows: readonly Entry[],
  again: readonly (readonly [Entry | undefined, Entry])[],
): readonly Entry[] {
  const keys = new Map<string, string>();
  for (const [before, now] of again)
    for (const part of ["link", "job"] as const) {
      const old = before?.[part];
      const key = now[part];
      if (old && key && old !== key) keys.set(`${part}:${old}`, key);
    }
  if (!keys.size) return rows;
  return rows.map((entry) => {
    const link = entry.link && keys.get(`link:${entry.link}`);
    const job = entry.job && keys.get(`job:${entry.job}`);
    return link || job
      ? Object.freeze({ ...entry, ...(link && { link }), ...(job && { job }) })
      : entry;
  });
}
/** How many older pages are loaded to join kept rows to a new first page further down. */
const GAP_PAGES = 16;
const GAP_ID = "loading-between";
/** Stands where messages are not loaded yet between kept rows and the new first page. */
const GAP_ROW: Entry = Object.freeze({
  id: GAP_ID,
  kind: "status",
  text: "Messages in between are still loading",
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
  private held: { entries: readonly Entry[]; chat: string } | null = null;
  /**
   * Rows of `held` above the new generation's first page. Shown above it once the generation's
   * ready status names the same chat, while older pages load them again, one page at a time.
   * `gap` is set while that page starts below them all, as after a long time away: how many more
   * pages may be loaded to reach them.
   */
  private older: {
    entries: readonly Entry[];
    chat: string;
    confirmed: boolean;
    gap?: number;
  } | null = null;
  /**
   * The row already on screen for a row of this generation, by its id here. A new generation
   * names the same rows afresh; keeping the shown ids keeps the list where the owner left it.
   */
  private aliases = new Map<string, Entry>();
  private renamed = new WeakMap<Entry, Entry>();
  private historyRetry: { deadline: number } | null = null;
  private historyFailures = 0;
  private historyRefreshes = 0;
  private shown: {
    entries: readonly Entry[];
    older: readonly Entry[] | null;
    view: readonly Entry[];
  } | null = null;

  constructor(options: MobileConversationOptions) {
    this.options = { ...options };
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
    const carried = options.carried;
    if (carried?.entries.length) this.held = { entries: carried.entries, chat: carried.chat };
  }

  /** The rows on screen for the subscription that replaces this one, if they name their chat. */
  carry(): CarriedConversation | null {
    if (this.closed || this.state === "disabled" || this.state === "ended") return null;
    const chat = this.older?.chat ?? this.chat ?? this.held?.chat;
    const entries = withoutGap(this.view());
    return entries.length && chat ? { entries, chat } : null;
  }

  get snapshot(): Readonly<MobileConversationSnapshot> {
    const holding = this.holding();
    return Object.freeze({
      // Rows kept through a reconnect or recovery stay readable rather than giving way to a notice.
      state: holding ? "ready" : this.state,
      entries: this.view(),
      heldChat: holding ? this.held!.chat : this.unconfirmedGap() ? this.older!.chat : null,
      history: this.history,
      historyStatus: this.historyStatus,
      caughtUp: this.caughtUp,
      notice: this.notice,
      reason: holding ? null : this.reason,
      queued: this.queued,
      chat: this.chat,
      canRequestOlder:
        !this.closed &&
        this.state === "ready" &&
        !this.unconfirmedGap() &&
        !!this.cursor &&
        this.retained.length > 0 &&
        (!this.pendingHistory || this.pendingHistory.timedOut) &&
        this.hasHistoryRoom(),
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
          // A changed source may be the same chat proved again: its rows are kept to reconcile.
          if (value.reason === "changed") this.hold();
          else this.held = null;
          this.discard();
          this.barrier = true;
          this.recovering = false;
          this.refreshRetry = null;
          this.lastClear = value.clearId;
          this.pendingClear = { id: value.clearId };
          this.state =
            value.reason === "disabled"
              ? "disabled"
              : value.reason === "ended"
                ? "ended"
                : value.reason === "unavailable"
                  ? "unavailable"
                  : "checking";
          this.notice = value.reason === "skipped" ? "skipped" : null;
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
          this.state =
            value.reason === "disabled"
              ? "disabled"
              : value.reason === "ended"
                ? "ended"
                : value.reason === "unavailable"
                  ? "unavailable"
                  : "checking";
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
          this.historyStatus = "unavailable";
          // The computer lost the place to continue from. A fresh generation finds it again, and
          // the rows on screen stay while it does.
          if (this.chat && this.historyRefreshes < HISTORY_REFRESHES) {
            this.historyRefreshes++;
            this.recover(true);
          } else this.dropGap();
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
    const wait = HISTORY_RETRY_MS[this.historyFailures];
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
      this.older = held && this.join(held, false, GAP_PAGES);
    } else if (batch.operation === "prepend" && this.older?.gap !== undefined) {
      this.older = this.join(this.older, true, this.older.gap - 1);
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
          : null;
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
      if (!this.older) this.historyRefreshes = 0;
    }
    if (first > 0) {
      this.notice = "evicted";
      this.cursor = null;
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
    return true;
  }

  /**
   * The kept rows above this generation's own, which take the ids of kept rows they show again.
   * Null when none are, or when they don't meet within `pages` more pages.
   */
  private join(
    kept: { entries: readonly Entry[]; chat: string },
    confirmed: boolean,
    pages: number,
  ): MobileConversation["older"] {
    const line = lineUp(kept.entries, this.entries);
    if (!line)
      return pages > 0 ? { entries: kept.entries, chat: kept.chat, confirmed, gap: pages } : null;
    this.entries.forEach((entry, index) => {
      const before = line.rowOf(index);
      if (before && before.kind === entry.kind) this.aliases.set(entry.id, before);
    });
    if (!line.above) return null;
    const above = rekeyed(
      kept.entries.slice(0, line.above),
      this.entries.map((entry, index) => [line.rowOf(index), entry] as const),
    );
    return { entries: above, chat: kept.chat, confirmed };
  }

  /** Kept rows with a gap below them, of a chat this generation has not yet named as its own. */
  private unconfirmedGap(): boolean {
    return this.older?.gap !== undefined && !this.older.confirmed;
  }

  /** Keeps the rows on screen to reconcile the next generation with. */
  private hold(): void {
    const entries = withoutGap(this.view());
    const chat = this.older?.chat ?? this.chat ?? this.held?.chat;
    if (entries.length && chat) this.held = { entries, chat };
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
    this.older = { ...older, confirmed: true };
    this.restoreOlder();
  }

  /** Asks for the next older page while kept rows above the generation's own remain. */
  private restoreOlder(): void {
    if (!this.older?.confirmed || this.pendingHistory) return;
    if (!this.requestOlder() && !this.pendingHistory) this.older = null;
  }

  /** Kept rows are all there is to show: no generation has sent its first page yet. */
  private holding(): boolean {
    return (
      !!this.held &&
      this.generation === null &&
      !this.closed &&
      (this.state === "checking" || (this.state === "unavailable" && this.recovering))
    );
  }

  /** The rows on screen: kept older rows above the generation's own, under the ids shown before. */
  private view(): readonly Entry[] {
    if (this.holding()) return this.held!.entries;
    const older = this.older?.entries ?? null;
    if (older && this.unconfirmedGap()) return older;
    const gap = this.older?.gap !== undefined;
    if (!older?.length && this.aliases.size === 0) return this.entries;
    const shown = this.shown;
    if (shown?.entries === this.entries && shown.older === older) return shown.view;
    const view = Object.freeze([
      ...(older ?? []),
      ...(gap ? [GAP_ROW] : []),
      ...this.entries.map((entry) => this.alias(entry)),
    ]);
    this.shown = { entries: this.entries, older, view };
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
