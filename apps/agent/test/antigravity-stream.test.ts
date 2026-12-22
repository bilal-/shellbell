import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CONVERSATION_LIMITS,
  type ConversationBatch,
  type ConversationMessage,
  encodeCbor,
} from "@shellbell/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentConversationStream } from "../src/conversation/agent-conversation-stream.js";
import {
  ANTIGRAVITY_PAGE_BYTES,
  AntigravityReader,
  antigravityAnchor,
} from "../src/conversation/antigravity-reader.js";
import type { TranscriptIdentity } from "../src/conversation/transcript-file.js";
import { TranscriptFollowers } from "../src/conversation/transcript-follower.js";
import { writeLongAntigravity } from "./fakes/antigravity-db.js";

const ID = "ac41fdcd-1d9a-4a5c-9a5f-4d8aad79650d";
const SUB = "s".padStart(22, "0");

describe("A long Antigravity conversation", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function setup(shape = { turns: 3, rounds: 200, output: 30_000 }) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "shellbell-agy-long-")));
    dirs.push(root);
    const path = join(root, `${ID}.db`);
    const written = writeLongAntigravity(path, shape);
    const identity: TranscriptIdentity = { agent: "agy", path, session: ID, owner: "pane-1" };
    const options = {
      enabled: () => true,
      identity: async () => identity,
      roots: { claude: [], codex: [], agy: [root] },
    };
    return { ...written, path, identity, options };
  }

  /** The stream with a phone that applies every batch and clear, as the app does. */
  function phone(options: ReturnType<typeof setup>["options"], ackMs = 0) {
    const followers = new TranscriptFollowers();
    let sequence = 0;
    let now = 1;
    const sent: ConversationMessage[] = [];
    const frames: ConversationMessage[] = [];
    const stream = new AgentConversationStream({
      subscriptionId: SUB,
      sessionId: "herdr:pane",
      now: () => now,
      newId: () => String(++sequence).padStart(22, "0"),
      enabled: () => true,
      follow: () => followers.create(options),
      wake: () => {},
      send: (message) => {
        sent.push(message);
        return true;
      },
    });
    const state = {
      rows: [] as { id: string; kind: string; text: string }[],
      cursor: null as string | null,
      history: "complete" as string,
      generation: null as string | null,
    };
    /** Acknowledgements on their way back, such as over a slow network. */
    const acks: { at: number; message: ConversationMessage; bytes: number }[] = [];
    const applied = new Map<string, ConversationMessage>();
    const deliver = () => {
      for (const ack of acks.splice(0))
        if (ack.at <= now) stream.receive(ack.message, ack.bytes);
        else acks.push(ack);
      for (let i = 0; i < 20 && stream.offer(); i++);
      while (sent.length) {
        const message = sent.shift()!;
        frames.push(message);
        if (message.type === "conversation.clear") {
          state.rows = [];
          state.cursor = null;
          state.history = "complete";
          stream.receive(
            { type: "conversation.cleared", subscriptionId: SUB, clearId: message.clearId },
            100,
          );
        } else if (message.type === "conversation.batch") {
          const batch = message as ConversationBatch;
          // A batch sent again is acknowledged again, never applied twice.
          const again = applied.get(batch.batchId);
          if (again) {
            acks.push({ at: now + ackMs, message: again, bytes: 200 });
            continue;
          }
          const incoming = batch.entries.map(({ id, kind, text }) => ({ id, kind, text }));
          if (batch.operation === "reset") state.rows = incoming;
          else if (batch.operation === "prepend") state.rows = [...incoming, ...state.rows];
          else {
            const at =
              batch.anchor === null ? 0 : state.rows.findIndex((r) => r.id === batch.anchor) + 1;
            const after = batch.after ? state.rows.findIndex((r) => r.id === batch.after) : -1;
            state.rows = [
              ...state.rows.slice(0, at),
              ...incoming,
              ...(after >= 0 ? state.rows.slice(after) : []),
            ];
          }
          state.rows = state.rows.slice(-CONVERSATION_LIMITS.retainedEntries);
          state.generation = batch.generation;
          if (batch.olderCursor !== undefined) state.cursor = batch.olderCursor;
          if (batch.history !== undefined) state.history = batch.history;
          const ack: ConversationMessage = {
            type: "conversation.applied",
            subscriptionId: SUB,
            generation: batch.generation,
            batchId: batch.batchId,
            revision: batch.revision,
            oldestId: state.rows[0]?.id ?? null,
            newestId: state.rows.at(-1)?.id ?? null,
            retainedCount: state.rows.length,
          };
          applied.set(batch.batchId, ack);
          acks.push({ at: now + ackMs, message: ack, bytes: encodeCbor(batch).byteLength });
        } else if (message.type === "conversation.history.end") {
          if (message.reason === "complete") {
            state.history = "complete";
            state.cursor = null;
          } else state.cursor = null;
        }
      }
    };
    const turn = async (count = 1) => {
      for (let i = 0; i < count; i++) {
        now += 1000;
        stream.tick();
        deliver();
        await stream.work();
        deliver();
      }
    };
    let request = 0;
    const older = async () => {
      if (!state.cursor || !state.generation) return false;
      stream.receive(
        {
          type: "conversation.history.get",
          subscriptionId: SUB,
          generation: state.generation,
          requestId: `r${++request}`.padStart(22, "0"),
          cursor: state.cursor,
        },
        200,
      );
      await turn(3);
      return true;
    };
    return {
      state,
      frames,
      turn,
      older,
      close: () => {
        stream.close();
        followers.close();
      },
    };
  }

  it("opens on the latest messages and pages back by step to the very first one", async () => {
    // More than the newest steps' 16 MiB, in fewer rows than the phone keeps.
    const f = setup();
    const p = phone(f.options);
    await p.turn(4);
    // The newest reply is on screen at once, with older history still to load.
    expect(p.state.rows.at(-1)?.text).toBe("Tool result");
    expect(p.state.rows.some((row) => row.text === f.replies.at(-1))).toBe(true);
    expect(p.state.history).not.toBe("complete");
    expect(p.state.cursor).not.toBeNull();
    // Scrolling up reaches past the newest window, through every owner message, to the first.
    for (let i = 0; i < 400 && (await p.older()); i++);
    const users = p.state.rows.filter((row) => row.kind === "user").map((row) => row.text);
    expect(p.state.history).toBe("complete");
    expect(users).toEqual(f.users.slice(-users.length));
    expect(users.length).toBeGreaterThan(1);
    expect(p.frames.filter((frame) => frame.type === "conversation.clear")).toEqual([]);
    p.close();
  }, 60_000);

  it("never says the conversation begins on screen while older steps are unread", async () => {
    const f = setup({ turns: 2, rounds: 300, output: 30_000 });
    const p = phone(f.options);
    await p.turn(4);
    const ends: string[] = [];
    for (let i = 0; i < 400 && (await p.older()); i++) {
      for (const frame of p.frames.splice(0))
        if (frame.type === "conversation.history.end") ends.push(frame.reason);
      if (p.state.history === "complete") break;
    }
    // History is complete only once the first owner message is on the phone.
    expect(p.state.history).toBe("complete");
    expect(p.state.rows[0]).toMatchObject({ kind: "user", text: f.users[0] });
    expect(ends.filter((reason) => reason === "unavailable")).toEqual([]);
    p.close();
  }, 60_000);

  it("keeps the phone's rows while the agent works and acknowledgements are slow", async () => {
    const f = setup({ turns: 1, rounds: 60, output: 2_000 });
    // Each acknowledgement takes longer than the computer waits before checking again.
    const p = phone(f.options, CONVERSATION_LIMITS.progressMs + 1000);
    await p.turn(8);
    expect(p.state.rows.length).toBeGreaterThan(0);
    let last = "";
    for (let round = 0; round < 6; round++) {
      const more = writeLongAntigravity(f.path, {
        turns: 1,
        rounds: 2,
        output: 2_000,
        from: f.steps + round * 10,
      });
      last = more.replies.at(-1)!;
      await p.turn(4);
    }
    await p.turn(20);
    expect(p.frames.filter((frame) => frame.type === "conversation.clear")).toEqual([]);
    expect(p.state.rows.some((row) => row.text === last)).toBe(true);
    p.close();
  }, 60_000);

  it("reads each older page within its own budget, by step", async () => {
    const f = setup({ turns: 1, rounds: 600, output: 50_000 });
    const reader = new AntigravityReader(f.options, f.identity);
    const signal = new AbortController().signal;
    const read = await reader.read(signal);
    if (read.status !== "snapshot") throw new Error(read.status);
    expect(read.snapshot.history).toBe("unloaded");
    const first = read.snapshot.entries.find((entry) => entry.id.startsWith("agy:"))!;
    let fetched = 0;
    const real = DatabaseSync.prototype.prepare;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      const statement = real.call(this, sql);
      const get = statement.get.bind(statement);
      statement.get = ((...args: never[]) => {
        const row = get(...args) as { payload?: Uint8Array } | undefined;
        if (row?.payload) fetched += row.payload.byteLength;
        return row;
      }) as typeof statement.get;
      return statement;
    });
    try {
      const page = await reader.older(antigravityAnchor(first.id)!, signal);
      if (page.status !== "page") throw new Error(page.status);
      expect(page.more).toBe(true);
      expect(page.history).toBe("unloaded");
      expect(page.entries.length).toBeGreaterThan(0);
      // Every row is older than the anchor, oldest first, and carries its own anchor.
      const idx = (id: string) => Number(id.split(":")[1]);
      expect(idx(page.entries.at(-1)!.entry.id)).toBeLessThan(idx(first.id));
      expect(page.entries.every((item) => item.anchor?.entryId === item.entry.id)).toBe(true);
      expect(fetched).toBeLessThanOrEqual(ANTIGRAVITY_PAGE_BYTES + 60_000);
    } finally {
      spy.mockRestore();
      reader.close();
    }
  });

  it("starts an older page partway through a step without losing its earlier rows", async () => {
    const f = setup({ turns: 1, rounds: 3, output: 100 });
    const reader = new AntigravityReader(f.options, f.identity);
    const signal = new AbortController().signal;
    const read = await reader.read(signal);
    if (read.status !== "snapshot") throw new Error(read.status);
    // The last step is a tool run: its call is row 0 and its result row 1.
    const result = read.snapshot.entries.at(-1)!;
    expect(result).toMatchObject({ kind: "tool-result" });
    const page = await reader.older(antigravityAnchor(result.id)!, signal);
    if (page.status !== "page") throw new Error(page.status);
    expect(page.history).toBe("complete");
    expect(page.entries.map((item) => item.entry.id)).toEqual(
      read.snapshot.entries.slice(0, -1).map((entry) => entry.id),
    );
    reader.close();
  });
  it("stays caught up while the agent commits steps the next read hasn't taken yet", async () => {
    const { path, options } = setup({ turns: 1, rounds: 2, output: 10 });
    const follower = new TranscriptFollowers().create(options)!;
    const first = await follower.poll();
    expect(first).toMatchObject({ status: "snapshot", caughtUp: true });
    if (first.status !== "snapshot") throw new Error("no snapshot");
    // Another connection commits, as a working agent does every moment.
    writeLongAntigravity(path, { turns: 1, rounds: 1, output: 10, from: 100 });
    expect(await follower.confirm(first.snapshot.revision)).toEqual({
      status: "confirmed",
      caughtUp: true,
    });
    follower.close();
  });
});
