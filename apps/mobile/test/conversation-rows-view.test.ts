import type { ConversationWireEntry } from "@shellbell/protocol";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
}));
vi.mock("../src/conversation/motion", () => ({
  BreathingDot: "BreathingDot",
  Expand: ({ children }: { children?: ReactNode }) => children ?? null,
  Resizes: ({ children, ...props }: { children?: ReactNode }) =>
    createElement("View", props, children),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-linking", () => ({ openURL: vi.fn(async () => true) }));

import { Row } from "../src/conversation/ConversationRows";
import { TurnContext } from "../src/conversation/chat-context";
import * as rowsModule from "../src/conversation/conversation-rows";
import { conversationRows } from "../src/conversation/conversation-rows";
import { FileLinkContext } from "../src/conversation/LinkedText";
import * as linksModule from "../src/conversation/links";
import * as markdownModule from "../src/conversation/markdown";
import { RunningNow } from "../src/conversation/RunningNow";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const wireEntry = (
  id: number,
  kind: ConversationWireEntry["kind"],
  text: string,
  extra: Partial<ConversationWireEntry> = {},
): ConversationWireEntry => ({
  id: String(id).padStart(22, "0"),
  kind,
  text,
  ...extra,
});

describe("ConversationRows single-pass parsing and shared clock", () => {
  it("parses markdownBlocks once per AgentReply for both prose and leading-list replies", async () => {
    const spy = vi.spyOn(markdownModule, "markdownBlocks");
    const root = createRoot();
    try {
      const [proseRow] = conversationRows([
        wireEntry(1, "assistant", "Updated **two** files and ran `pnpm test`."),
      ]);
      await act(async () => root.render(createElement(Row, { row: proseRow!, live: false })));
      expect(spy).toHaveBeenCalledTimes(1);

      spy.mockClear();
      const [listRow] = conversationRows([
        wireEntry(2, "assistant", "- First item\n- Second item"),
      ]);
      await act(async () => root.render(createElement(Row, { row: listRow!, live: false })));
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("doesn't parse a reply again when it scrolls away and comes back", async () => {
    const [row] = conversationRows([
      wireEntry(3, "assistant", "A **long** reply.\n\n- one\n- two"),
    ]);
    const spy = vi.spyOn(markdownModule, "markdownBlocks");
    const shown = async () => {
      const root = createRoot();
      await act(async () => root.render(createElement(Row, { row: row!, live: false })));
      const words = root.container
        .queryAll((node) => node.type === "Text")
        .map((node) => node.children.filter((c) => typeof c === "string").join(""))
        .join("|");
      await act(async () => root.unmount());
      return words;
    };
    const first = await shown();
    expect(spy).toHaveBeenCalledTimes(1);
    // The list drops a row far off screen and makes it again on the way back.
    expect(await shown()).toBe(first);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("runs findLinks once per UserMessage for both plain and linked messages", async () => {
    const spy = vi.spyOn(linksModule, "findLinks");
    const root = createRoot();
    try {
      const [plainRow] = conversationRows([wireEntry(1, "user", "Run the test suite please")]);
      await act(async () => root.render(createElement(Row, { row: plainRow!, live: false })));
      expect(spy).toHaveBeenCalledTimes(1);
      const plainWrapper = root.container.queryAll(
        (node) => node.type === "View" && typeof node.props.accessibilityLabel === "string",
      )[0];
      expect(plainWrapper?.props.accessibilityLabel).toBe("You: Run the test suite please");

      spy.mockClear();
      const [linkedRow] = conversationRows([
        wireEntry(2, "user", "Check https://shellbell.dev/docs and src/app.ts:12"),
      ]);
      await act(async () =>
        root.render(
          createElement(
            FileLinkContext.Provider,
            { value: { relative: true, open: vi.fn() } },
            createElement(Row, { row: linkedRow!, live: false }),
          ),
        ),
      );
      expect(spy).toHaveBeenCalledTimes(1);
      const renderedLinks = root.container.queryAll(
        (node) => node.type === "Text" && node.props.accessibilityRole === "link",
      );
      expect(renderedLinks).toHaveLength(2);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("leaves a finished step and its opened diff alone while the card around it ticks", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const diff = "--- a/src/one.ts\n+++ b/src/one.ts\n@@ -1 +1 @@\n-old\n+new";
    const [workRow] = conversationRows([
      wireEntry(1, "tool-call", "Edit · src/one.ts", { detail: diff, at: 90_000 }),
      wireEntry(2, "tool-result", "Edited", { detail: diff }),
      wireEntry(3, "tool-call", "Bash · pnpm test", { detail: "test", at: 95_000 }),
    ]);
    const root = createRoot();
    try {
      await act(async () =>
        root.render(
          createElement(
            TurnContext.Provider,
            { value: { working: true, idle: false } },
            createElement(Row, { row: workRow!, live: true }),
          ),
        ),
      );
      const closed = () =>
        root.container.queryAll(
          (node) => node.type === "Pressable" && node.props.accessibilityState?.expanded === false,
        );
      // The card, then the edit inside it.
      await act(async () => closed()[0]!.props.onPress());
      await act(async () =>
        closed()
          .find((node) => String(node.props.accessibilityLabel).startsWith("Edit"))!
          .props.onPress(),
      );
      const header = () =>
        root.container.queryAll((node) => node.type === "Pressable")[0]!.props
          .accessibilityLabel as string;
      expect(header()).toBe("Bash · pnpm test, running, 5s");
      const read = vi.spyOn(rowsModule, "stepDiffs");
      await act(async () => vi.advanceTimersByTime(3000));
      expect(header()).toBe("Bash · pnpm test, running, 8s");
      // Only the running step was drawn again: it alone is read for its diffs.
      expect(read.mock.calls.every(([step]) => step.call?.text === "Bash · pnpm test")).toBe(true);
      // Nor is the running step's own, closed with no counts to show: its time alone changed.
      expect(read).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shares a single 1 s setInterval across all running steps and RunningNow, clearing it when idle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    const calls = [
      wireEntry(1, "tool-call", "Read · src/one.ts", { detail: "one", at: 98_000 }),
      wireEntry(2, "tool-call", "Read · src/two.ts", { detail: "two", at: 97_000 }),
      wireEntry(3, "tool-call", "Bash · pnpm test", { detail: "test", at: 95_000 }),
    ];
    const [workRow] = conversationRows(calls);
    const backgroundWork = [
      { key: "bg-1", title: "Subagent · researcher", at: 90_000 },
      { key: "bg-2", title: "Subagent · verifier", at: 96_000 },
    ];

    const root = createRoot();
    const renderTree = (working: boolean) =>
      createElement(
        TurnContext.Provider,
        { value: { working, idle: !working } },
        createElement(Row, { row: workRow!, live: working }),
        working ? createElement(RunningNow, { work: backgroundWork, extra: 0 }) : null,
      );

    try {
      await act(async () => root.render(renderTree(true)));
      // Expand the work card so its three individual running Step rows also mount useNow(true).
      const expand = root.container.queryAll(
        (node) => node.type === "Pressable" && node.props.accessibilityState?.expanded === false,
      )[0]!;
      await act(async () => expand.props.onPress());

      // Work header + 3 running Step rows + RunningNow = 5 active clock readers, 1 timer.
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(setIntervalSpy.mock.calls[0]?.[1]).toBe(1000);

      const stepLabels = () =>
        root.container
          .queryAll(
            (node) =>
              node.type === "Pressable" && typeof node.props.accessibilityLabel === "string",
          )
          .map((node) => node.props.accessibilityLabel as string);
      expect(stepLabels()).toEqual([
        "Bash · pnpm test, running, 5s, 2 more running",
        "Read · src/one.ts, running, 2s",
        "Read · src/two.ts, running, 3s",
        "Bash · pnpm test, running, 5s",
        "2 running in the background",
      ]);

      await act(async () => vi.advanceTimersByTime(3000));
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(stepLabels()).toEqual([
        "Bash · pnpm test, running, 8s, 2 more running",
        "Read · src/one.ts, running, 5s",
        "Read · src/two.ts, running, 6s",
        "Bash · pnpm test, running, 8s",
        "2 running in the background",
      ]);

      // Once work stops, the last subscriber unsubscribes and clears the shared timer.
      await act(async () => root.render(renderTree(false)));
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
