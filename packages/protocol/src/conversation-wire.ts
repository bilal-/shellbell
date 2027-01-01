import { z } from "zod";
import { encodeCbor } from "./codec.js";
import { SidSchema } from "./session-id.js";
import { StreamIdSchema } from "./stream-wire.js";

/** Explicit phone opt-in; all messages belong to the authenticated direct route. */
export const CONVERSATION_FEATURE = "conversation-v1";
export const CONVERSATION_LIMITS = {
  envelopeBytes: 32_768,
  /** Leave room for the encrypted frame and direct-route payload wrapper. */
  batchBytes: 31_744,
  entriesPerBatch: 64,
  textBytes: 16_384,
  detailBytes: 8_192,
  queuedBytes: 262_144,
  /** Enough for a days-long agent thread; the computer tracks only ids and hashes for these. */
  retainedEntries: 20_000,
  retainedBytes: 16_777_216,
  progressMs: 5_000,
  /** Messages seen queued for the agent recently, and the characters kept of each. */
  queuedItems: 8,
  queuedChars: 500,
} as const;

const utf8 = new TextEncoder();
const text = (bytes: number) =>
  z
    .string()
    .max(bytes)
    .refine((value) => utf8.encode(value).byteLength <= bytes);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const identity = { subscriptionId: StreamIdSchema };
const generation = { ...identity, generation: StreamIdSchema };
const history = z.enum(["complete", "unloaded", "truncated", "unlinked"]);

/**
 * A message seen queued for the agent recently, such as one typed while Claude was busy. Text,
 * an attachment, or both. The list is never a claim that nothing else is queued.
 */
export const ConversationQueuedSchema = z
  .strictObject({
    text: z.string().min(1).max(CONVERSATION_LIMITS.queuedChars).optional(),
    attachment: z.literal(true).optional(),
  })
  .refine((item) => item.text !== undefined || item.attachment === true, "empty queued message");
export type ConversationQueued = z.infer<typeof ConversationQueuedSchema>;

/** An opaque key for pairing entries, unique within one subscription. */
export const ConversationKeySchema = z.string().regex(/^[A-Za-z0-9_-]{8,32}$/);

/** At most this many choices per question, each at most this many bytes. */
export const QUESTION_OPTIONS = 9;
export const QUESTION_OPTION_BYTES = 512;
/**
 * Presentation only. IDs are random per generation, never transcript IDs, paths or byte offsets.
 *
 * Agent-neutral row shapes, for every agent's reader:
 * - An edit is a `tool-call` whose `detail` is a unified diff (lines starting ` `, `+`, `-`,
 *   hunks `@@ -a,b +c,d @@`), titled `Tool · path · +n −m` when the reader counts its lines. A
 *   `tool-result` whose `detail` is a diff of the same change replaces the call's diff when
 *   shown, for the agent's own line numbers and context.
 * - A `tool-result`'s `text` is `Tool result`, `Tool error`, or one line saying how the step
 *   ended, such as `Done (12 tool uses · 45.1k tokens · 1m 3s)`, shown under the step.
 * - A checklist (a plan's steps, a todo list) is a `tool-call` with `style: "checklist"`, its
 *   `detail` one step per line led by ✔, ◐ or □; the newest one replaces earlier ones.
 * - A `plan` is the agent's proposed plan as Markdown in `text`, shown as a card.
 * - `failed` marks a step that failed or a notice that reports an error (API error, hook).
 * - `declined` marks a step the owner refused on the agent's approval prompt: it never ran and
 *   is not an error. A `user` entry with `declined` is what the owner typed with that refusal,
 *   right after the step.
 * - `link` pairs a `tool-result` with its `tool-call` when the agent records which call it
 *   answers, so parallel calls answered out of order land under the right call.
 * - `job` names work that goes on in the background, such as a shell or subagent the agent
 *   sent there: the result that started it says `started`, and a later step or notice that
 *   reports it says how it ended. A job with no end seen is still running.
 */
export const ConversationEntrySchema = z
  .strictObject({
    id: StreamIdSchema,
    kind: z.enum([
      "user",
      "assistant",
      "tool-call",
      "tool-result",
      "status",
      "group",
      "unsupported",
      // The agent asks the owner something, with choices it offers.
      "question",
      // The agent's proposed plan, as Markdown.
      "plan",
    ]),
    text: text(CONVERSATION_LIMITS.textBytes),
    detail: text(CONVERSATION_LIMITS.detailBytes).optional(),
    collapsed: z.boolean().optional(),
    truncated: z.boolean().optional(),
    /** A question's choices, as the agent words them. */
    options: z.array(text(QUESTION_OPTION_BYTES)).min(1).max(QUESTION_OPTIONS).optional(),
    /**
     * How a question is answered: `message`, by sending the choice as the next message (Codex's
     * questions that don't wait); `menu`, on the agent's own menu, which the waiting card answers.
     */
    reply: z.enum(["message", "menu"]).optional(),
    /** The step failed, or the notice reports an error, as the agent's own screen marks it. */
    failed: z.literal(true).optional(),
    /**
     * The owner refused the step on the agent's approval prompt, so it never ran; never with
     * `failed`. On a `user` entry: what the owner told the agent instead when refusing.
     */
    declined: z.literal(true).optional(),
    /** `checklist`: the detail is a plan's steps, one per line, each led by ✔, ◐ or □. */
    style: z.enum(["checklist"]).optional(),
    /** When a call started, in Unix milliseconds on the computer's clock, for its running time. */
    at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    /** Pairs a result with its call: an opaque key both carry, never the agent's own ID. */
    link: ConversationKeySchema.optional(),
    /** A background job this entry starts or reports: an opaque key, never the agent's own ID. */
    job: ConversationKeySchema.optional(),
    /** What this entry says about its `job`. */
    jobState: z.enum(["started", "finished", "failed", "stopped"]).optional(),
  })
  .refine(
    (entry) => (entry.job === undefined) === (entry.jobState === undefined),
    "a job needs its state",
  )
  .refine((entry) => !(entry.failed && entry.declined), "a declined step did not fail");
export type ConversationWireEntry = z.infer<typeof ConversationEntrySchema>;

/** One atomic bounded envelope. The sender waits for applied acknowledgement before another batch. */
export const ConversationBatchSchema = z
  .strictObject({
    type: z.literal("conversation.batch"),
    ...generation,
    batchId: StreamIdSchema,
    baseRevision: revision,
    revision: revision,
    operation: z.enum(["reset", "patch", "prepend"]),
    anchor: StreamIdSchema.nullable().optional(),
    /** Optional live range end: retain the existing suffix starting at this ID. */
    after: StreamIdSchema.nullable().optional(),
    requestId: StreamIdSchema.optional(),
    entries: z.array(ConversationEntrySchema).max(CONVERSATION_LIMITS.entriesPerBatch),
    olderCursor: StreamIdSchema.nullable().optional(),
    history: history.optional(),
  })
  .superRefine((batch, ctx) => {
    const invalid = (message: string) => ctx.addIssue({ code: "custom", message });
    if (batch.baseRevision === Number.MAX_SAFE_INTEGER || batch.revision !== batch.baseRevision + 1)
      invalid("conversation revision must advance exactly once");
    if (new Set(batch.entries.map((entry) => entry.id)).size !== batch.entries.length)
      invalid("duplicate conversation entry ID");
    if (batch.operation === "reset") {
      if (batch.baseRevision !== 0 || batch.anchor !== undefined || batch.requestId !== undefined)
        invalid("invalid initial conversation batch");
    } else {
      if (batch.baseRevision === 0 || batch.anchor === undefined)
        invalid("conversation update requires an applied base and anchor");
      if (
        batch.operation === "prepend" &&
        (batch.anchor === null || !batch.requestId || batch.entries.length === 0)
      )
        invalid("older conversation page requires a request, anchor and entries");
      if (batch.operation === "patch" && batch.requestId !== undefined)
        invalid("live conversation update cannot satisfy a history request");
    }
    if (
      batch.operation === "patch" &&
      batch.anchor !== null &&
      (batch.olderCursor !== undefined || batch.history !== undefined)
    )
      invalid("a live suffix update cannot replace the retained older boundary");
    if ((batch.olderCursor === undefined) !== (batch.history === undefined))
      invalid("history and its cursor must be described together");
    if (batch.history === "complete" && batch.olderCursor !== null)
      invalid("complete conversation history cannot have an older cursor");
    if (batch.operation !== "patch" && batch.after !== undefined)
      invalid("only live updates can retain a suffix");
    if (
      batch.after &&
      (batch.after === batch.anchor || batch.entries.some((entry) => entry.id === batch.after))
    )
      invalid("a retained suffix must be outside the incoming range");
    if (
      batch.operation !== "patch" &&
      (batch.olderCursor === undefined || batch.history === undefined)
    )
      invalid("conversation page must describe its older boundary");
    if (batch.anchor && batch.entries.some((entry) => entry.id === batch.anchor))
      invalid("conversation anchor must precede incoming entries");
    if (encodeCbor(batch).byteLength > CONVERSATION_LIMITS.batchBytes)
      invalid("conversation batch exceeds envelope budget");
  });
export type ConversationBatch = z.infer<typeof ConversationBatchSchema>;

export const ConversationMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("conversation.subscribe"), ...identity, sessionId: SidSchema }),
  z.strictObject({ type: z.literal("conversation.cancel"), ...identity }),
  z.strictObject({ type: z.literal("conversation.refresh"), ...identity }),
  z
    .strictObject({
      type: z.literal("conversation.status"),
      ...identity,
      state: z.enum(["checking", "ready", "disabled", "unavailable"]),
      reason: z.enum(["unbound", "unsupported", "source", "busy"]).optional(),
      caughtUp: z.boolean().optional(),
      /**
       * Messages seen queued recently in the current generation, oldest first. Sent with each
       * ready status; a new generation starts without any.
       */
      queued: z.array(ConversationQueuedSchema).max(CONVERSATION_LIMITS.queuedItems).optional(),
      /**
       * The chat these rows belong to: `SessionInfo.chat.id` for the generation that produced
       * them, so input from Chat names the rows on screen, not a newer session list.
       */
      chat: z.string().min(1).max(32).optional(),
    })
    .superRefine((status, ctx) => {
      if (status.caughtUp !== undefined && status.state !== "ready")
        ctx.addIssue({ code: "custom", message: "only ready conversation can report progress" });
      if (status.queued !== undefined && status.state !== "ready")
        ctx.addIssue({ code: "custom", message: "only ready conversation can report a queue" });
      if (status.chat !== undefined && status.state !== "ready")
        ctx.addIssue({ code: "custom", message: "only ready conversation names its chat" });
    }),
  z.strictObject({
    type: z.literal("conversation.clear"),
    ...identity,
    clearId: StreamIdSchema,
    reason: z.enum(["disabled", "changed", "unavailable", "skipped", "ended"]),
  }),
  z.strictObject({ type: z.literal("conversation.cleared"), ...identity, clearId: StreamIdSchema }),
  ConversationBatchSchema,
  z
    .strictObject({
      type: z.literal("conversation.applied"),
      ...generation,
      batchId: StreamIdSchema,
      revision: revision.min(1),
      oldestId: StreamIdSchema.nullable(),
      newestId: StreamIdSchema.nullable(),
      retainedCount: z.number().int().nonnegative().max(CONVERSATION_LIMITS.retainedEntries),
    })
    .superRefine((applied, ctx) => {
      if (
        (applied.retainedCount === 0) !==
          (applied.oldestId === null && applied.newestId === null) ||
        (applied.retainedCount > 0 && (!applied.oldestId || !applied.newestId)) ||
        (applied.retainedCount === 1 && applied.oldestId !== applied.newestId) ||
        (applied.retainedCount > 1 && applied.oldestId === applied.newestId)
      )
        ctx.addIssue({ code: "custom", message: "invalid retained conversation boundary" });
    }),
  z.strictObject({
    type: z.literal("conversation.history.get"),
    ...generation,
    requestId: StreamIdSchema,
    cursor: StreamIdSchema,
  }),
  z.strictObject({
    type: z.literal("conversation.history.end"),
    ...generation,
    requestId: StreamIdSchema,
    reason: z.enum(["complete", "unavailable", "changed", "busy"]),
  }),
]);
export type ConversationMessage = z.infer<typeof ConversationMessageSchema>;
export type ConversationMessageOf<T extends ConversationMessage["type"]> = Extract<
  ConversationMessage,
  { type: T }
>;
