import { type FSWatcher, watch } from "node:fs";
import { MAX_PAIRINGS } from "@shellbell/protocol";
import { AntigravityReader, antigravityAnchor } from "./antigravity-reader.js";
import type { ConversationReference } from "./reference.js";
import {
  type ConversationSnapshot,
  TranscriptDocument,
  type TranscriptPageAnchor,
} from "./transcript-document.js";
import { type TranscriptRecord, transcriptSessionId } from "./transcript-entries.js";
import {
  TRANSCRIPT_READ_BYTES,
  type TranscriptAgent,
  TranscriptFile,
  type TranscriptFileOptions,
  type TranscriptStop,
} from "./transcript-file.js";
import {
  TRANSCRIPT_REACH_BYTES,
  TranscriptHistory,
  type TranscriptHistoryResult,
} from "./transcript-history.js";
import { TRANSCRIPT_LINE_BYTES, TranscriptJsonl } from "./transcript-jsonl.js";
import {
  decodeTranscriptRecord,
  TranscriptHeader,
  transcriptOutline,
} from "./transcript-record.js";

export const TRANSCRIPT_WINDOW_BYTES = 256 * 1024;
export { TRANSCRIPT_REACH_BYTES } from "./transcript-history.js";
export const TRANSCRIPT_FOLLOW_MS = 10_000;
/**
 * How long the agent's own state must stay idle, having turned idle after its newest model
 * request was sent, before a prompt Claude Code dropped on Esc is hidden.
 */
export const AGENT_IDLE_SETTLE_MS = 2000;
/** The agent's own state, as its terminal last reported it, such as Herdr's. */
export interface AgentActivity {
  /** Idle, or else working or waiting for an answer. */
  readonly idle: boolean;
  /** When it last turned idle or busy, in milliseconds since the epoch. */
  readonly since: number;
}
/**
 * How far behind a follower may fall before it skips to the newest window. Reading through
 * a large burst, such as one big tool output, keeps the conversation continuous on the phone.
 */
export const TRANSCRIPT_BACKLOG_BYTES = 4 * 1024 * 1024;
const BATCHES_PER_POLL = 4;
export type TranscriptFollowStop = TranscriptStop | "timeout" | "unsupported";
type Stopped = { readonly status: "stopped"; readonly reason: TranscriptFollowStop };
type Busy = { readonly status: "busy" };
export type TranscriptPoll =
  | Stopped
  | Busy
  | {
      readonly status: "catching-up";
      readonly discontinuity: number;
      /** Bytes are read but not yet processed, or the file has grown past what was read. */
      readonly pending?: boolean;
    }
  | {
      readonly status: "snapshot";
      readonly snapshot: Readonly<ConversationSnapshot>;
      readonly discontinuity: number;
      /** No unread bytes at the last check; an unfinished final JSONL record may still be held. */
      readonly caughtUp: boolean;
    };
export type TranscriptConfirmation =
  | Stopped
  | Busy
  | { readonly status: "changed" }
  | { readonly status: "confirmed"; readonly caughtUp: boolean };
export type TranscriptOlder = (
  | TranscriptHistoryResult
  | Stopped
  | { readonly status: "refresh" }
) & {
  /** With a page: the file already holds newer lines than the last poll read. */
  readonly behind?: boolean;
};
export interface TranscriptFollower {
  /** One read window or bounded portion of an already read window; never an unbounded tail loop. */
  poll(): Promise<TranscriptPoll>;
  /** Renew ownership and sampled append-only consistency checks; reports later unread bytes. */
  confirm(revision: number): Promise<TranscriptConfirmation>;
  /** Private capabilities minted from this follower's proven projection, never phone input. */
  anchor?(revision: number, entryId: string): Readonly<TranscriptPageAnchor> | null;
  /** Accepts an anchor an earlier reader of this same conversation gave, if it still holds. */
  adopt?(anchor: Readonly<TranscriptPageAnchor>): boolean;
  older?(anchor: Readonly<TranscriptPageAnchor>): Promise<TranscriptOlder>;
  cancelOlder?(): void;
  /**
   * The cheap check while idle, with no ownership proof and no read: true only if the last
   * snapshot is current and the source shows no change since. False means poll, which
   * validates in full before anything is delivered.
   */
  idle?(): Promise<boolean>;
  /** An early wake when the source may have changed, such as a file change event. */
  onChange?(listener: () => void): void;
  /**
   * The native reference the open source was proved from; every validation of the rows this
   * follower delivers names it, or the generation ends. Undefined before the source opens.
   */
  readonly reference?: Readonly<ConversationReference>;
  close(): void;
  /** Closing is immediate logically; this waits for actual owned work and descriptor cleanup. */
  readonly drained: Promise<void>;
}
interface Admission {
  begin(): boolean;
  end(): void;
  release(): void;
}
export interface TranscriptFollowOptions extends TranscriptFileOptions {
  /** The agent's own state from its terminal; undefined when unknown, which hides nothing. */
  agentState?: () => AgentActivity | undefined;
  /** The wall clock, in milliseconds since the epoch, as transcript timestamps are. */
  now?: () => number;
}
export interface TranscriptFollowersOptions {
  /** Each agent version a followed transcript names, such as for a maintainer log. */
  onVersion?: (agent: TranscriptAgent, version: string) => void;
}

/** Share one pool and one locator across all runtime views and retries. No queued work promises. */
export class TranscriptFollowers {
  private readonly sources = new Map<object, Follower | null>();
  private working: Follower | null = null;
  private closed = false;

  constructor(private readonly pool: TranscriptFollowersOptions = {}) {}

  get active(): number {
    return this.sources.size;
  }
  get busy(): boolean {
    return this.working !== null;
  }

  create(options: TranscriptFollowOptions): TranscriptFollower | null {
    if (this.closed || this.sources.size >= MAX_PAIRINGS) return null;
    const token = {};
    this.sources.set(token, null);
    try {
      const follower = new Follower(options, this.pool.onVersion, {
        begin: () => {
          if (this.closed || this.working) return false;
          this.working = follower;
          return true;
        },
        end: () => {
          if (this.working === follower) this.working = null;
        },
        release: () => {
          this.sources.delete(token);
        },
      });
      if (this.closed) {
        follower.close();
        return null;
      }
      this.sources.set(token, follower);
      follower.activate();
      return follower;
    } catch {
      this.sources.delete(token);
      return null;
    }
  }

  close(): void {
    this.closed = true;
    for (const follower of [...this.sources.values()]) follower?.close();
  }
}

class Follower implements TranscriptFollower {
  private readonly controller = new AbortController();
  private readonly options: TranscriptFileOptions;
  private readonly onAbort = () => this.close();
  private reason: TranscriptFollowStop | null = null;
  private file: TranscriptFile | null = null;
  /** Antigravity conversations are SQLite databases, read whole on change instead of followed. */
  private antigravity: AntigravityReader | null = null;
  private document: TranscriptDocument | null = null;
  private decoder: TranscriptJsonl | null = null;
  private header: TranscriptHeader | null = null;
  private canonicalHeader: TranscriptRecord | null = null;
  private anchors = new WeakSet<Readonly<TranscriptPageAnchor>>();
  /** `proved`: a full validation passed for this read; later passes need only the cheap check. */
  private history: {
    anchor: Readonly<TranscriptPageAnchor>;
    reader: TranscriptHistory;
    proved: boolean;
  } | null = null;
  private raw: Uint8Array | null = null;
  private consumed = 0;
  private pending = false;
  private fileClosed = true;
  private released = false;
  private discontinuity = 0;
  private windowStart = 0;
  private reach = TRANSCRIPT_WINDOW_BYTES;
  private currentRevision: number | null = null;
  /** This window has given a projection, so the phone may hold rows it must join up with. */
  private followed = false;
  /** Fixed read extent for the next projection. Appends must not keep moving this target. */
  private target: number | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private watcher: FSWatcher | null = null;
  private antigravityReference: Readonly<ConversationReference> | undefined;
  private changeListener: (() => void) | null = null;
  private readonly agentState: (() => AgentActivity | undefined) | undefined;
  private readonly now: () => number;
  private finishStopped!: (result: Stopped) => void;
  private readonly stopped = new Promise<Stopped>((resolve) => {
    this.finishStopped = resolve;
  });
  private finishDrained!: () => void;
  readonly drained = new Promise<void>((resolve) => {
    this.finishDrained = resolve;
  });

  constructor(
    options: TranscriptFollowOptions,
    private readonly onVersion: TranscriptFollowersOptions["onVersion"],
    private readonly admission: Admission,
  ) {
    const copy = (roots: readonly string[]) => {
      const count = roots.length;
      if (!Array.isArray(roots) || !Number.isSafeInteger(count) || count < 0 || count > 8)
        throw new TypeError("Invalid transcript roots");
      const owned: string[] = [];
      for (let i = 0; i < count; i++) owned.push(roots[i]!);
      return owned;
    };
    this.agentState = options.agentState?.bind(options);
    this.now = options.now?.bind(options) ?? Date.now;
    this.options = {
      enabled: options.enabled.bind(options),
      identity: options.identity.bind(options),
      signal: options.signal,
      roots: {
        claude: copy(options.roots.claude),
        codex: copy(options.roots.codex),
        ...(options.roots.agy && { agy: copy(options.roots.agy) }),
        ...(options.roots.gemini && { gemini: copy(options.roots.gemini) }),
      },
    };
  }
  activate(): void {
    this.options.signal?.addEventListener("abort", this.onAbort, { once: true });
    this.available();
  }
  close(): void {
    this.stop("cancelled");
  }

  poll(): Promise<TranscriptPoll> {
    return this.run(() => this.advance());
  }
  confirm(revision: number): Promise<TranscriptConfirmation> {
    return this.run(async () => {
      if (this.antigravity) {
        if (this.currentRevision !== revision) return { status: "changed" };
        const changed = await this.antigravity.changed(this.controller.signal);
        if (!this.available()) return this.stopResult();
        if (changed === null) return this.stop("changed");
        // A commit is like lines appended to a transcript: the rows already read stay what the
        // proven source showed, and the next read patches whatever changed. Calling them stale
        // would clear the phone whenever a reply's acknowledgement is slow while the agent works.
        // Each read takes the newest steps whole, so a commit not yet read is never a backlog
        // to catch up on: a busy agent commits every moment, and the phone would keep saying
        // "Catching up" for it.
        return { status: "confirmed", caughtUp: true };
      }
      if (
        !Number.isSafeInteger(revision) ||
        revision < 0 ||
        this.currentRevision !== revision ||
        !this.file ||
        !this.decoder
      )
        return { status: "changed" };
      const result = await this.file.verify();
      if (!this.available()) return this.stopResult();
      if (result.status === "stopped") return this.stop(result.reason);
      if (result.status === "busy") return result;
      if (
        this.raw ||
        this.header ||
        result.size < this.decoder.offset ||
        this.currentRevision !== revision
      ) {
        this.currentRevision = null;
        return { status: "changed" };
      }
      return { status: "confirmed", caughtUp: result.size === this.decoder.offset };
    });
  }

  anchor(revision: number, entryId: string): Readonly<TranscriptPageAnchor> | null {
    if (!this.available() || revision !== this.currentRevision) return null;
    const anchor = this.antigravity
      ? antigravityAnchor(entryId)
      : (this.document?.anchor(entryId) ?? null);
    if (anchor) this.anchors.add(anchor);
    return anchor;
  }

  adopt(anchor: Readonly<TranscriptPageAnchor>): boolean {
    if (!this.available() || this.currentRevision === null) return false;
    // The page read checks the anchor's record against the file by hash before using it.
    if (!this.antigravity && !this.document?.permits(anchor)) return false;
    this.anchors.add(anchor);
    return true;
  }

  older(anchor: Readonly<TranscriptPageAnchor>): Promise<TranscriptOlder> {
    return this.run(async () => {
      if (this.antigravity) {
        if (!this.anchors.has(anchor)) return { status: "unavailable" };
        const result = await this.antigravity.older(anchor, this.controller.signal);
        if (!this.available()) return this.stopResult();
        if (result.status === "stopped") return this.stop(result.reason);
        if (result.status === "page")
          for (const item of result.entries) if (item.anchor) this.anchors.add(item.anchor);
        return result;
      }
      if (!this.file || !this.anchors.has(anchor)) return { status: "unavailable" };
      if (this.history?.anchor !== anchor) {
        this.history?.reader.close();
        this.history = {
          anchor,
          reader: new TranscriptHistory(anchor, this.file.identity.session, this.canonicalHeader),
          proved: false,
        };
      }
      const history = this.history;
      // A full proof asks the terminal which agent owns the pane, about 200 ms on Herdr. Reads in
      // between only fill memory here, so they need just the cheap same-file check; the page
      // itself is released only after a full proof, below.
      const unchanged = history.proved && (await this.file.unchanged());
      if (!this.available()) return this.stopResult();
      if (this.history !== history) return { status: "unavailable" };
      if (!unchanged) {
        const proof = await this.file.verify();
        if (!this.available()) return this.stopResult();
        if (proof.status === "stopped") return this.stop(proof.reason);
        if (proof.status === "busy") return proof;
        history.proved = true;
      }
      // Lines written since the last poll don't hold a page up: it ends at a record already read,
      // and the file only grows. An agent at work writes every moment, and waiting for it to
      // pause would leave the owner unable to scroll back until it does.
      if (this.raw || this.header) return { status: "refresh" };
      if (!this.document?.permits(anchor)) {
        this.cancelOlder();
        return { status: "unavailable" };
      }
      const result = await history.reader.next((offset, length) =>
        this.file!.read(offset, length, false),
      );
      if (!this.available()) return this.stopResult();
      if (this.history !== history) return { status: "unavailable" };
      if (result.status === "stopped") return this.stop(result.reason);
      if (result.status === "page") {
        // The full proof the page goes out under, however long the read took.
        const proof = await this.file.verify();
        if (!this.available()) return this.stopResult();
        if (this.history !== history) return { status: "unavailable" };
        if (proof.status === "stopped") return this.stop(proof.reason);
        if (proof.status === "busy") {
          this.cancelOlder();
          return proof;
        }
        for (const item of result.entries) if (item.anchor) this.anchors.add(item.anchor);
        history.reader.close();
        this.history = null;
        return { ...result, behind: proof.size !== this.decoder?.offset };
      }
      if (result.status !== "reading" && result.status !== "busy") {
        history.reader.close();
        this.history = null;
      }
      return result;
    });
  }

  cancelOlder(): void {
    this.history?.reader.close();
    this.history = null;
  }

  async idle(): Promise<boolean> {
    if (!this.available() || this.pending) return false;
    if (this.antigravity)
      return (
        this.currentRevision !== null && (await this.antigravity.unchanged()) && this.available()
      );
    const file = this.file;
    if (
      !file ||
      !this.decoder ||
      this.raw ||
      this.header ||
      this.currentRevision === null ||
      this.target !== null ||
      this.decoder.offset !== file.size ||
      this.settledIdle() !== this.document?.agentIsIdle
    )
      return false;
    return (await file.unchanged()) && this.available() && this.file === file;
  }

  get reference(): Readonly<ConversationReference> | undefined {
    if (this.reason) return undefined;
    return this.antigravity ? this.antigravityReference : this.file?.identity.reference;
  }

  onChange(listener: () => void): void {
    this.changeListener = listener;
  }

  /** Only a wake: a change event never authorizes reading or delivering anything. */
  private watchFile(path: string): void {
    try {
      const watcher = watch(path, { persistent: false }, () => this.changeListener?.());
      watcher.on("error", () => {
        watcher.close();
        if (this.watcher === watcher) this.watcher = null;
      });
      this.watcher = watcher;
    } catch {
      // No watch, such as past an open-file limit: the one-second check still sees changes.
    }
  }

  private async run<T extends TranscriptPoll | TranscriptConfirmation | TranscriptOlder>(
    work: () => Promise<T>,
  ): Promise<T | Stopped | Busy> {
    if (!this.available()) return this.stopResult();
    if (this.pending || !this.admission.begin()) return { status: "busy" };
    this.pending = true;
    this.timer = setTimeout(() => this.stop("timeout"), TRANSCRIPT_FOLLOW_MS);
    const operation = Promise.resolve().then(async () => {
      try {
        if (!this.available()) return this.stopResult();
        return await work();
      } catch {
        // Native/FS/JSON failures may contain paths or transcript text. Keep only a fixed reason.
        return this.stop("unreadable");
      } finally {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.pending = false;
        this.admission.end();
        this.finish();
      }
    });
    const result = await Promise.race([operation, this.stopped]);
    return this.available() ? result : this.stopResult();
  }

  private async advance(): Promise<TranscriptPoll> {
    if (this.antigravity) return this.readAntigravity();
    if (!this.file) {
      // A failed probe falls through to the file reader, which reports it the usual way.
      const sampled = await this.options.identity(this.controller.signal).catch(() => null);
      if (!this.available()) return this.stopResult();
      if (sampled?.agent === "agy") {
        this.antigravityReference = sampled.reference;
        this.antigravity = new AntigravityReader(this.options, sampled);
        return this.readAntigravity();
      }
      const opened = await TranscriptFile.open({ ...this.options, signal: this.controller.signal });
      if (opened.status === "stopped") return this.stop(opened.reason);
      this.file = opened.file;
      this.fileClosed = false;
      void opened.file.closed.then(() => {
        this.fileClosed = true;
        this.finish();
      });
      if (!this.available()) {
        opened.file.close();
        return this.stopResult();
      }
      if (!transcriptSessionId(opened.file.identity.session)) return this.stop("unbound");
      this.watchFile(opened.file.watchPath);
      this.document = new TranscriptDocument(
        opened.file.identity.agent,
        opened.file.identity.session,
        this.onVersion,
      );
      if (opened.file.identity.agent !== "claude") {
        this.header = new TranscriptHeader(opened.file.identity.session);
        this.decoder = new TranscriptJsonl(0, false, transcriptOutline(opened.file.identity.agent));
      } else this.window(Math.max(0, opened.file.size - TRANSCRIPT_WINDOW_BYTES));
    }
    const file = this.file;
    if (this.raw) {
      // A previous poll's remaining bytes still need renewed ownership proof before use.
      const proof = await file.verify();
      if (!this.available()) return this.stopResult();
      if (proof.status === "stopped") return this.stop(proof.reason);
      if (proof.status === "busy") return proof;
    } else {
      if (this.target === this.decoder!.offset) this.target = null;
      const left =
        this.target === null ? TRANSCRIPT_READ_BYTES : this.target - this.decoder!.offset;
      const read = await file.read(
        this.decoder!.offset,
        Math.max(1, Math.min(TRANSCRIPT_READ_BYTES, left)),
      );
      if (!this.available()) {
        if (read.status === "data") read.bytes.fill(0);
        return this.stopResult();
      }
      if (read.status === "stopped") return this.stop(read.reason);
      if (read.status === "busy") return read;
      this.raw = read.bytes;
      this.consumed = 0;
      // A burst can push the row the phone has last out of the window. Showing it read by read
      // keeps every step joined to the one before.
      this.target ??= this.followed
        ? Math.min(read.size, this.decoder!.offset + TRANSCRIPT_READ_BYTES)
        : read.size;
    }
    for (let batch = 0; batch < BATCHES_PER_POLL && this.raw; batch++) {
      const chunk = this.raw.subarray(this.consumed);
      const framed = this.decoder!.push(chunk);
      chunk.fill(0, 0, framed.consumed);
      this.consumed += framed.consumed;
      if (this.consumed === this.raw.byteLength) this.clearRaw();
      if (this.header && framed.lines.length) {
        let first = decodeTranscriptRecord(file.identity.agent, framed.lines[0]!);
        // Opened before Codex had written what it goes on from: opening it again finds that.
        if (first.inherits && file.lineage === "unwritten") return this.stop("changed");
        // Read together with the files it goes on from, it holds its whole conversation.
        if (first.inherits && file.lineage === "joined")
          first = Object.freeze({ ...first, supported: true });
        this.header.observe(first);
        if (this.header.status !== "verified")
          return this.stop(this.header.status === "mismatch" ? "unbound" : "unsupported");
        this.canonicalHeader = first;
        this.header = null;
        this.document!.append([first]);
        if (file.size > TRANSCRIPT_WINDOW_BYTES) {
          this.window(file.size - TRANSCRIPT_WINDOW_BYTES);
          return this.catchingUp();
        }
        this.document!.append(
          framed.lines.slice(1).map((line) => decodeTranscriptRecord(file.identity.agent, line)),
        );
      } else if (!this.header && framed.lines.length) {
        this.document!.append(
          framed.lines.map((line) => decodeTranscriptRecord(file.identity.agent, line)),
        );
      }
      if (framed.lines.length) this.currentRevision = null;
      if (this.header && this.decoder!.offset > TRANSCRIPT_LINE_BYTES + 1)
        return this.stop("unsupported");
    }
    if (!this.available()) return this.stopResult();
    if (!this.header && this.lagged()) return this.catchingUp();
    if (this.header || this.raw || this.decoder!.offset !== this.target) return this.catchingUp();
    this.document!.agentIdle(this.settledIdle());
    const snapshot = this.document!.snapshot();
    if (snapshot.state === "unsupported") return this.stop("unsupported");
    if ((snapshot.state === "unbound" || this.unpageable(snapshot)) && this.widen())
      return this.catchingUp();
    this.currentRevision = snapshot.state === "ready" ? snapshot.revision : null;
    this.followed = snapshot.state === "ready";
    this.target = null;
    return {
      status: "snapshot",
      snapshot,
      discontinuity: this.discontinuity,
      caughtUp: this.decoder!.offset === file.size,
    };
  }

  private async readAntigravity(): Promise<TranscriptPoll> {
    const result = await this.antigravity!.read(this.controller.signal);
    if (!this.available()) return this.stopResult();
    if (result.status === "stopped") return this.stop(result.reason);
    this.currentRevision = result.snapshot.revision;
    return { status: "snapshot", snapshot: result.snapshot, discontinuity: 0, caughtUp: true };
  }

  /**
   * Whether the agent turned idle after its newest model request was sent, by the request's own
   * timestamp and the agent's own state, and has stayed idle for `AGENT_IDLE_SETTLE_MS`. An idle
   * state from before that request, such as the last turn's, is no evidence about it, and a
   * request with no timestamp is never judged. Only Claude Code drops prompts without a record.
   */
  private settledIdle(): boolean {
    const sent = this.document?.requestedAt;
    if (this.file?.identity.agent !== "claude" || !this.agentState || sent == null) return false;
    let state: AgentActivity | undefined;
    try {
      state = this.agentState();
    } catch {
      state = undefined;
    }
    return (
      !!state?.idle &&
      // A reply may still be among the bytes not read yet.
      this.decoder?.offset === this.file.size &&
      Number.isFinite(state.since) &&
      state.since > sent &&
      this.now() - state.since >= AGENT_IDLE_SETTLE_MS
    );
  }

  private lagged(): boolean {
    if (this.file!.size - this.decoder!.offset <= Math.max(this.reach, TRANSCRIPT_BACKLOG_BYTES))
      return false;
    if (this.discontinuity === Number.MAX_SAFE_INTEGER) {
      this.stop("unsafe");
      return true;
    }
    this.discontinuity++;
    this.reach = TRANSCRIPT_WINDOW_BYTES;
    // A smaller recovery window leaves room for continuing appends while catching up.
    this.window(Math.max(0, this.file!.size - TRANSCRIPT_READ_BYTES));
    return true;
  }
  /**
   * Large records such as screenshots can leave the newest window with only the tail of a
   * reply, where no row can start an older page, so the owner could never scroll back.
   */
  private unpageable(snapshot: Readonly<ConversationSnapshot>): boolean {
    return (
      snapshot.state === "ready" && snapshot.history === "unloaded" && !this.document!.hasCut()
    );
  }
  /**
   * A record too large to keep, such as an image, can fill the newest window so it holds no
   * message to identify the conversation. Reads further back, within a fixed reach, instead.
   * The document keeps its own byte budget, and skipped lines are never buffered whole.
   */
  private widen(): boolean {
    if (
      // Gemini rewrites its messages in place, so no window of it can start an older page.
      this.file!.identity.agent === "gemini" ||
      this.windowStart === 0 ||
      this.reach >= TRANSCRIPT_REACH_BYTES
    )
      return false;
    this.reach = Math.min(TRANSCRIPT_REACH_BYTES, this.reach * 2);
    this.window(Math.max(0, this.file!.size - this.reach));
    return true;
  }
  private window(offset: number): void {
    this.windowStart = offset;
    this.anchors = new WeakSet();
    this.cancelOlder();
    this.clearRaw();
    this.decoder?.close();
    this.decoder = new TranscriptJsonl(
      offset,
      offset > 0,
      transcriptOutline(this.file!.identity.agent),
    );
    this.document!.beginWindow(offset);
    this.target = this.file!.size;
    this.followed = false;
    this.currentRevision = null;
  }
  private clearRaw(): void {
    this.raw?.fill(0);
    this.raw = null;
    this.consumed = 0;
  }
  private catchingUp(): TranscriptPoll {
    if (this.reason) return this.stopResult();
    const pending =
      this.raw !== null ||
      (this.file !== null && this.decoder !== null && this.decoder.offset < this.file.size);
    return { status: "catching-up", discontinuity: this.discontinuity, pending };
  }
  private available(): boolean {
    if (this.reason) return false;
    try {
      if (this.options.signal?.aborted) this.stop("cancelled");
      else {
        const enabled = this.options.enabled();
        if (!enabled) this.stop("disabled");
      }
    } catch {
      this.stop("unreadable");
    }
    return this.reason === null;
  }
  private stopResult(): Stopped {
    return { status: "stopped", reason: this.reason! };
  }
  private stop(reason: TranscriptFollowStop): Stopped {
    if (!this.reason) {
      this.reason = reason;
      clearTimeout(this.timer);
      this.watcher?.close();
      this.watcher = null;
      this.changeListener = null;
      this.controller.abort();
      this.options.signal?.removeEventListener("abort", this.onAbort);
      this.file?.close();
      this.antigravity?.close();
      this.antigravity = null;
      this.document?.close();
      this.decoder?.close();
      this.header?.close();
      this.canonicalHeader = null;
      this.history?.reader.close();
      this.history = null;
      this.clearRaw();
      this.currentRevision = null;
      this.finishStopped(this.stopResult());
      this.finish();
    }
    return this.stopResult();
  }
  private finish(): void {
    if (this.reason && !this.pending && this.fileClosed && !this.released) {
      this.released = true;
      this.file = null;
      this.document = null;
      this.decoder = null;
      this.header = null;
      this.admission.release();
      this.finishDrained();
    }
  }
}
