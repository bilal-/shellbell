import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONVERSATION_LIMITS,
  type ConversationMessage,
  ConversationMessageSchema,
  decodeCbor,
  encodeCbor,
} from "@shellbell/protocol";
import { describe, expect, it } from "vitest";
import { AgentConversationStream } from "../../agent/src/conversation/agent-conversation-stream.js";
import type { ConversationSnapshot } from "../../agent/src/conversation/transcript-document.js";
import {
  type TranscriptFollower,
  TranscriptFollowers,
} from "../../agent/src/conversation/transcript-follower.js";
import { MobileConversation } from "../src/net/mobile-conversation";

const id = (n: number | string) => String(n).padStart(22, "0");
function fixture(count = 100, follower?: TranscriptFollower | (() => TranscriptFollower | null)) {
  let sequence = 0;
  const state = {
    now: 1,
    enabled: true,
    count,
    revision: 1,
    discontinuity: 0,
    dropApplied: false,
    refuseClear: false,
    changed: -1,
  };
  const queues: Array<() => void> = [];
  const sent: ConversationMessage[] = [];
  const projection = (): ConversationSnapshot => ({
    state: "ready",
    history: "complete",
    change: "replace",
    revision: state.revision,
    entries: Array.from({ length: state.count }, (_, i) => ({
      id: `local-${i}`,
      kind: "assistant",
      text: i === state.changed ? "Updated group" : `Message ${i}`,
    })),
    branch: {
      kind: "claude",
      nodes: Array.from({ length: state.count }, (_, i) => ({ id: `native-${i}`, start: i * 100 })),
    },
  });
  const copy = (message: ConversationMessage) =>
    ConversationMessageSchema.parse(decodeCbor(encodeCbor(message)));
  const phone = new MobileConversation({
    subscriptionId: id("sub"),
    sessionId: "herdr:pane",
    now: () => state.now,
    newRequestId: () => id(++sequence),
    send: (message) => {
      if (message.type === "conversation.cleared" && state.refuseClear) return false;
      if (message.type === "conversation.applied" && state.dropApplied) return true;
      queues.push(() => source.receive(copy(message), encodeCbor(message).byteLength + 128));
      return true;
    },
  });
  const source = new AgentConversationStream({
    subscriptionId: id("sub"),
    sessionId: "herdr:pane",
    now: () => state.now,
    newId: () => id(++sequence),
    enabled: () => state.enabled,
    follow: () =>
      (typeof follower === "function" ? follower() : follower) ?? {
        poll: async () => ({
          status: "snapshot",
          snapshot: projection(),
          discontinuity: state.discontinuity,
          caughtUp: true,
        }),
        confirm: async () => ({ status: "confirmed", caughtUp: true }),
        close() {},
        drained: Promise.resolve(),
      },
    send: (message) => {
      sent.push(message);
      queues.push(() => phone.receive(copy(message), encodeCbor(message).byteLength + 128));
      return true;
    },
    wake() {},
  });
  const flush = () => {
    for (let i = 0; i < 100; i++) {
      const next = queues.shift();
      if (!next) return;
      next();
    }
    throw new Error("unbounded message loop");
  };
  const step = async (ms = 1000) => {
    state.now += ms;
    source.tick();
    phone.tick();
    flush();
    await source.work();
    for (let i = 0; i < 10 && source.offer(); i++);
    flush();
  };
  phone.start();
  flush();
  return {
    state,
    phone,
    source,
    sent,
    step,
    close: () => {
      source.close();
      phone.close();
      flush();
    },
  };
}

describe("Conversation source and phone contract", () => {
  it.each(["claude", "codex"] as const)(
    "pages physical %s history and preserves it through live output",
    async (agent) => {
      const directory = await realpath(
        await mkdtemp(join(tmpdir(), "shellbell-conversation-history-")),
      );
      const root = join(directory, agent);
      await mkdir(root);
      const session = "11111111-1111-4111-8111-111111111111";
      const path = join(root, `${session}.jsonl`);
      const texts = Array.from({ length: 300 }, (_, i) => `${i}: ${"x".repeat(1200)}`);
      const record = (text: string, i: number) =>
        agent === "claude"
          ? {
              type: "user",
              uuid: `node-${i}`,
              parentUuid: i ? `node-${i - 1}` : null,
              sessionId: session,
              message: { role: "user", content: text },
            }
          : { type: "event_msg", payload: { type: "user_message", message: text } };
      await writeFile(
        path,
        [
          ...(agent === "codex" ? [{ type: "session_meta", payload: { id: session } }] : []),
          ...texts.map(record),
        ]
          .map((value) => `${JSON.stringify(value)}\n`)
          .join(""),
      );
      const pool = new TranscriptFollowers();
      const follower = pool.create({
        enabled: () => true,
        roots: { claude: agent === "claude" ? [root] : [], codex: agent === "codex" ? [root] : [] },
        identity: async () => ({ agent, path, session, owner: "isolated-history-test" }),
      })!;
      const f = fixture(0, follower);
      try {
        for (let i = 0; i < 30 && !f.phone.snapshot.entries.length; i++) await f.step(200);
        expect(f.phone.snapshot.entries.length).toBeGreaterThan(0);
        expect(f.phone.snapshot.entries.length).toBeLessThan(texts.length);
        for (let page = 0; page < 40 && f.phone.snapshot.history !== "complete"; page++) {
          expect(f.phone.requestOlder()).toBe(true);
          for (let step = 0; step < 30 && f.phone.snapshot.historyStatus === "loading"; step++)
            await f.step(200);
          expect(f.phone.snapshot.historyStatus).toBe("idle");
        }
        expect(f.phone.snapshot.history).toBe("complete");
        expect(f.phone.snapshot.entries.map((entry) => entry.text)).toEqual(texts);
        await appendFile(path, `${JSON.stringify(record("New live message", 300))}\n`);
        for (let i = 0; i < 30 && f.phone.snapshot.entries.length < 301; i++) await f.step(200);
        expect(f.phone.snapshot.entries.map((entry) => entry.text)).toEqual([
          ...texts,
          "New live message",
        ]);
        expect(JSON.stringify(f.sent)).not.toMatch(
          /node-|entryHash|recordHash|nodeId|11111111|isolated-history-test|jsonl/,
        );
        expect(f.sent.some((message) => message.type === "conversation.clear")).toBe(false);
        if (agent === "claude") {
          const current = await follower.poll();
          if (current.status !== "snapshot" || current.snapshot.branch?.kind !== "claude")
            throw new Error("Expected a settled Claude projection");
          const first = current.snapshot.branch.nodes[0]!;
          const prior = Number(first.id.slice("node-".length)) - 1;
          expect(prior).toBeGreaterThan(0);
          // This ancestor is on the phone but no longer in the live document's branch window.
          await appendFile(path, `${JSON.stringify(record("Rewritten older ancestor", prior))}\n`);
          for (
            let i = 0;
            i < 30 && !f.sent.some((message) => message.type === "conversation.clear");
            i++
          )
            await f.step(200);
          const clear = f.sent.find((message) => message.type === "conversation.clear");
          expect(clear).toBeTruthy();
          expect(["changed", "skipped"]).toContain(clear?.reason);
        }
      } finally {
        f.close();
        pool.close();
        await follower.drained;
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["300 KB", 250],
    ["1 MB", 850],
  ])("keeps loaded history through %s written at once", async (_, count) => {
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "shellbell-conversation-burst-")),
    );
    const root = join(directory, "claude");
    await mkdir(root);
    const session = "11111111-1111-4111-8111-111111111111";
    const path = join(root, `${session}.jsonl`);
    const text = (i: number) => `${i}: ${"x".repeat(1000)}`;
    const lines = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, n) => {
        const i = from + n;
        return `${JSON.stringify({
          type: "user",
          uuid: `node-${i}`,
          parentUuid: i ? `node-${i - 1}` : null,
          sessionId: session,
          message: { role: "user", content: text(i) },
        })}\n`;
      }).join("");
    await writeFile(path, lines(0, 300));
    const pool = new TranscriptFollowers();
    const follower = pool.create({
      enabled: () => true,
      roots: { claude: [root], codex: [] },
      identity: async () => ({ agent: "claude", path, session, owner: "isolated-burst-test" }),
    })!;
    const f = fixture(0, follower);
    try {
      for (let i = 0; i < 400 && f.phone.snapshot.entries.length < 300; i++) {
        if (f.phone.snapshot.canRequestOlder) f.phone.requestOlder();
        await f.step(200);
      }
      expect(f.phone.snapshot.entries).toHaveLength(300);

      await appendFile(path, lines(300, 300 + count));
      const newest = text(299 + count);
      for (let i = 0; i < 600 && f.phone.snapshot.entries.at(-1)?.text !== newest; i++)
        await f.step(200);
      expect(f.sent.filter((message) => message.type === "conversation.clear")).toEqual([]);
      expect(f.phone.snapshot.entries.map((entry) => entry.text)).toEqual(
        Array.from({ length: 300 + count }, (_, i) => text(i)),
      );
    } finally {
      f.close();
      pool.close();
      await follower.drained;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps the latest reply visible while an older group changes", async () => {
    const f = fixture();
    try {
      await f.step();
      await f.step();
      const newest = f.phone.snapshot.entries.at(-1);
      f.state.changed = 40;
      f.state.revision++;
      await f.step();
      await f.step();
      expect(f.phone.snapshot.entries).toHaveLength(64);
      expect(f.phone.snapshot.entries[4]?.text).toBe("Updated group");
      expect(f.phone.snapshot.entries.at(-1)).toBe(newest);
      expect(f.sent.some((message) => message.type === "conversation.clear")).toBe(false);
    } finally {
      f.close();
    }
  });
  it("loads older messages and keeps them while a new reply arrives", async () => {
    const f = fixture();
    try {
      await f.step();
      await f.step();
      expect(f.phone.snapshot.entries).toHaveLength(64);
      expect(f.phone.snapshot.entries[0]?.text).toBe("Message 36");
      expect(f.phone.requestOlder()).toBe(true);
      await f.step();
      expect(f.phone.snapshot.entries).toHaveLength(100);
      f.state.count++;
      f.state.revision++;
      await f.step();
      await f.step();
      expect(f.phone.snapshot.entries).toHaveLength(101);
      expect(f.phone.snapshot.entries[0]?.text).toBe("Message 0");
      expect(f.phone.snapshot.entries.at(-1)?.text).toBe("Message 100");
      expect(JSON.stringify(f.sent)).not.toMatch(/native-|local-/);
    } finally {
      f.close();
    }
  });

  it("recovers a lost applied ACK without duplicate rows", async () => {
    const f = fixture(3);
    try {
      f.state.dropApplied = true;
      await f.step();
      await f.step();
      f.state.dropApplied = false;
      await f.step(CONVERSATION_LIMITS.progressMs);
      expect(f.phone.snapshot.entries).toHaveLength(3);
      expect(f.sent.filter((m) => m.type === "conversation.batch")).toHaveLength(2);
      f.state.count++;
      f.state.revision++;
      await f.step();
      await f.step();
      expect(f.phone.snapshot.entries).toHaveLength(4);
    } finally {
      f.close();
    }
  });

  it("waits for the phone to clear before recovering a skipped source window", async () => {
    const f = fixture(3);
    try {
      await f.step();
      await f.step();
      f.state.refuseClear = true;
      f.state.discontinuity++;
      await f.step();
      expect(f.phone.snapshot.entries).toHaveLength(0);
      expect(f.phone.snapshot.notice).toBe("skipped");
      const batches = f.sent.filter((m) => m.type === "conversation.batch").length;
      await f.step();
      expect(f.sent.filter((m) => m.type === "conversation.batch")).toHaveLength(batches);
      f.state.refuseClear = false;
      await f.step(CONVERSATION_LIMITS.progressMs);
      await f.step();
      await f.step();
      expect(f.phone.snapshot.entries).toHaveLength(3);
      // The computer sends the new generation's first page before its caught-up status, so
      // the skip notice, which explains the gap until then, is stale once that page is current.
      expect(f.phone.snapshot.notice).toBeNull();
    } finally {
      f.close();
    }
  });
});

it.each([
  ["a few messages", 12, 9],
  ["far back, past what the phone paged in", 300, 40],
  ["near the end of a long chat it paged through", 300, 295],
])(
  "shows a Codex chat as it is after going back %s while it is open",
  async (_name, count, keep) => {
    const id = (n: number) => `01a0b2c3-d4e${n}-7000-8000-000000000000`;
    const root = await realpath(await mkdtemp(join(tmpdir(), "shellbell-revert-")));
    const line = (value: unknown) => `${JSON.stringify(value)}\n`;
    const said = (text: string) =>
      line({ type: "event_msg", payload: { type: "user_message", message: text } });
    const text = (i: number) => `Message ${i} ${"word ".repeat(200)}`.trim();
    const texts = Array.from({ length: count }, (_, i) => text(i));
    const meta = line({ type: "session_meta", payload: { id: id(0), history_mode: "paginated" } });
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const today = join(
      root,
      String(now.getFullYear()),
      pad(now.getMonth() + 1),
      pad(now.getDate()),
    );
    await mkdir(today, { recursive: true });
    const at = (n: number) =>
      join(today, `rollout-2026-01-01T00-00-0${n}-${id(0)}${n ? `_${id(n)}` : ""}.jsonl`);
    await writeFile(at(0), meta + texts.map(said).join(""));
    let path = at(0);
    const pool = new TranscriptFollowers();
    const reference = { agent: "codex", kind: "id", value: id(0), owner: "pane" } as const;
    const f = fixture(0, () =>
      pool.create({
        enabled: () => true,
        roots: { claude: [], codex: [root] },
        identity: async () => ({ agent: "codex", path, session: id(0), owner: "pane", reference }),
      }),
    );
    const shown = () => f.phone.snapshot.entries.map((entry) => entry.text);
    try {
      for (let i = 0; i < 300 && shown().length < count; i++) {
        if (f.phone.snapshot.canRequestOlder) f.phone.requestOlder();
        await f.step(200);
      }
      expect(shown()).toEqual(texts);
      const kept = texts.slice(0, keep);
      await writeFile(
        at(1),
        line({
          type: "session_meta",
          payload: {
            id: id(0),
            history_mode: "paginated",
            history_base: {
              thread_id: id(0),
              end_ordinal_exclusive: keep + 1,
              end_byte_offset: Buffer.byteLength(meta + kept.map(said).join("")),
            },
          },
        }) + said("Another way"),
      );
      path = at(1);
      for (let i = 0; i < 300; i++) {
        if (f.phone.snapshot.canRequestOlder) f.phone.requestOlder();
        await f.step(200);
      }
      expect(shown().map((value) => value.slice(0, 12))).toEqual(
        [...kept, "Another way"].map((value) => value.slice(0, 12)),
      );
    } finally {
      f.close();
      pool.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
