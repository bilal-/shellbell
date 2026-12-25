import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConversationMessage, encodeCbor } from "@shellbell/protocol";
import { afterEach, expect, it } from "vitest";
import type { BackendRegistry } from "../../agent/src/backends/registry.js";
import { ConversationCoordinator } from "../../agent/src/conversation/conversation-coordinator.js";
import { type CarriedConversation, MobileConversation } from "../src/net/mobile-conversation";

const SESSION = "11111111-1111-4111-8111-111111111111";
const CHAT = "chat".padStart(22, "0");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

let sequence = 0;
const newId = () => String(++sequence).padStart(22, "0");

/** A Claude Code transcript on disk that grows a turn of six tool steps at a time. */
async function transcript(turns: number) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sb-reconnect-")));
  cleanups.push(() => rm(root, { recursive: true }));
  await mkdir(join(root, "-code"));
  const file = join(root, "-code", `${SESSION}.jsonl`);
  let parentUuid: string | null = null;
  let written = 0;
  const record = (uuid: string, type: "user" | "assistant", message: object, more = {}) => {
    const line = { type, uuid, parentUuid, sessionId: SESSION, message, ...more };
    parentUuid = uuid;
    return `${JSON.stringify(line)}\n`;
  };
  const turn = (n: number) => {
    let text = record(`u${n}`, "user", { role: "user", content: `Question ${n}` });
    for (let step = 0; step < 6; step++) {
      const name = `${n}-${step}`;
      const input = { command: `echo ${name}` };
      const content = [{ type: "tool_use", id: `toolu_${name}`, name: "Bash", input }];
      text += record(`c${name}`, "assistant", { role: "assistant", id: `m${name}`, content });
      const output = `${name} ${"y".repeat(300)}`;
      const result = [{ type: "tool_result", tool_use_id: `toolu_${name}`, content: output }];
      const source = { sourceToolAssistantUUID: `c${name}` };
      text += record(`r${name}`, "user", { role: "user", content: result }, source);
    }
    const content = [{ type: "text", text: `Answer ${n}` }];
    return text + record(`a${n}`, "assistant", { role: "assistant", id: `a${n}`, content });
  };
  const add = async (count: number) => {
    let text = "";
    for (let i = 0; i < count; i++) text += turn(written++);
    await appendFile(file, text);
    return `Answer ${written - 1}`;
  };
  await writeFile(file, "");
  await add(turns);
  return { root, add };
}

function startComputer(root: string) {
  const computer = new ConversationCoordinator({
    backend: {
      on: () => () => {},
      conversationReference: async () => ({
        agent: "claude",
        kind: "id",
        value: SESSION,
        owner: "pane:1",
      }),
    } as unknown as BackendRegistry,
    enabled: () => true,
    roots: { claude: [root], codex: [] },
    chat: { idFor: () => CHAT, knownId: () => CHAT },
  });
  cleanups.push(() => computer.close());
  return computer;
}

function connect(computer: ConversationCoordinator, carried: CarriedConversation | null = null) {
  let open = true;
  /** The fewest rows on screen after any message. */
  let fewest = Number.POSITIVE_INFINITY;
  const lease = computer.attach({
    current: () => open,
    send: (message) => {
      queueMicrotask(() => {
        if (!open) return;
        view.receive(message, encodeCbor(message).byteLength);
        fewest = Math.min(fewest, view.snapshot.entries.length);
      });
      return true;
    },
    background: (producer) => {
      const timer = setInterval(() => {
        for (let i = 0; i < 5 && producer(); i++);
      }, 5);
      return { wake: () => {}, close: () => clearInterval(timer) };
    },
  });
  const view = new MobileConversation({
    subscriptionId: newId(),
    sessionId: "tmux:a",
    now: () => performance.now(),
    newRequestId: newId,
    send: (message: ConversationMessage) => {
      setTimeout(() => {
        if (open) lease.receive(message, encodeCbor(message).byteLength + 128);
      });
      return true;
    },
    ...(carried && { carried }),
  });
  view.start();
  const ticking = setInterval(() => view.tick(), 20);
  const drop = () => {
    const kept = view.carry();
    open = false;
    clearInterval(ticking);
    lease.close();
    return kept;
  };
  cleanups.push(() => open && drop());
  return { view, drop, fewest: () => fewest };
}

async function until(ok: () => boolean) {
  await expect.poll(ok, { timeout: 10_000, interval: 10 }).toBe(true);
}

/**
 * The computer's real reader and the phone's real view, with only the network between them left
 * out: unit tests with made-up rows missed that a reconnect changed what the computer sends.
 */
it("keeps a long chat's loaded messages through reconnects and a computer restart", async () => {
  const chat = await transcript(40);
  let computer = startComputer(chat.root);
  let phone = connect(computer);
  const rows = () => phone.view.snapshot.entries;
  await until(() => rows().length > 0 && phone.view.snapshot.chat !== null);
  for (let page = 0; page < 4; page++) {
    const loaded = rows().length;
    phone.view.requestOlder();
    await until(() => rows().length > loaded);
  }
  expect(rows().length).toBeGreaterThan(200);
  for (const event of ["reconnect", "restart", "reconnect"]) {
    const before = rows().map((entry) => entry.id);
    const kept = phone.drop();
    if (event === "restart") {
      computer.close();
      computer = startComputer(chat.root);
    }
    const newest = await chat.add(1);
    phone = connect(computer, kept);
    // Loading settles once the computer has sent every row the phone kept again.
    await until(() => rows().at(-1)?.text === newest);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(phone.fewest(), event).toBeGreaterThanOrEqual(before.length);
    expect(
      rows()
        .slice(0, before.length)
        .map((entry) => entry.id),
    ).toEqual(before);
    expect(rows()).toHaveLength(before.length + 14);
    const calls = new Set(rows().map((entry) => entry.kind === "tool-call" && entry.link));
    const orphans = rows()
      .slice(1)
      .filter((e) => e.kind === "tool-result" && !calls.has(e.link));
    expect(orphans).toEqual([]);
  }
}, 30_000);
