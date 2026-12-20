import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type PromptAnswer, type PromptScreen, promptDialog } from "@shellbell/protocol";
import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  ScrollView: "ScrollView",
  Pressable: "Pressable",
  TextInput: "TextInput",
}));
vi.mock("../src/conversation/motion", () => ({ BreathingDot: "BreathingDot" }));
vi.mock("../src/input/agentPrompt", () => ({
  agentName: (kind: string | undefined) => (kind === "claude" ? "Claude" : null),
}));

import { type CardDialog, WaitingCard } from "../src/conversation/WaitingCard";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

/** The device captures the protocol's reader is tested on. */
function captured(name: string) {
  const text = readFileSync(
    join(import.meta.dirname, "../../../packages/protocol/test/fixtures/prompt-screens", name),
    "utf8",
  );
  const rows = text.replace(/\n$/, "").split("\n");
  const screen: PromptScreen = {
    cursor: { x: 0, y: rows.length - 1 },
    lines: rows.map((t) => ({ r: t ? [{ t }] : [] })) as PromptScreen["lines"],
  };
  return promptDialog(screen)!;
}

async function mount(name: string, change = (d: CardDialog) => d) {
  const answers: PromptAnswer[] = [];
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(WaitingCard, {
        agent: "claude",
        question: null,
        dialog: change(captured(name)),
        answerable: true,
        onAnswer: (answer) => void answers.push(answer),
        onEscape: () => {},
        onShowTerminal: () => {},
      }),
    ),
  );
  const byId = (id: string) => root.container.queryAll((n) => n.props.testID === id)[0];
  const press = async (id: string) => act(async () => byId(id)!.props.onPress());
  const texts = () =>
    root.container
      .queryAll((n) => n.type === "Text")
      .flatMap((n) => n.children)
      .filter((c): c is string => typeof c === "string");
  return { root, answers, byId, press, texts };
}

describe("the waiting card's controls for each kind of question", () => {
  it("ticks a multi-select's boxes on the phone and sends them only on Next", async () => {
    const card = await mount("claude-2.1.353-ask-multi.txt");
    try {
      expect(card.texts()).not.toContain("[ ] Apple");
      expect(card.byId("answer-1")!.props.accessibilityRole).toBe("checkbox");
      await card.press("answer-1");
      await card.press("answer-3");
      await card.press("answer-1");
      // Ticking sends nothing; the terminal is only typed into on Next.
      expect(card.answers).toEqual([]);
      expect(card.byId("answer-3")!.props.accessibilityState).toMatchObject({ checked: true });
      // The row that takes words is a field, not a box: typing there is what ticks it.
      expect(card.byId("answer-4")!.type).toBe("TextInput");
      await card.press("answer-submit");
      expect(card.answers).toEqual([{ kind: "multi", digits: ["3"] }]);
      // The tab row as steps, the current one marked.
      expect(card.byId("waiting-steps")).toBeDefined();
      expect(card.texts().join("")).toContain("Colour ✔");
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("sends the owner's words for Type something else with the ticked boxes", async () => {
    const card = await mount("claude-2.1.353-ask-multi.txt");
    try {
      await card.press("answer-2");
      await act(async () => card.byId("answer-4")!.props.onChangeText("  Mango please "));
      expect(card.answers).toEqual([]);
      await card.press("answer-submit");
      expect(card.answers).toEqual([{ kind: "multi", digits: ["2"], text: "Mango please" }]);
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("leaves the box that takes words as the terminal has it", async () => {
    const card = await mount("claude-2.1.353-ask-multi.txt", (d) => ({
      ...d,
      options: d.options.map((o) =>
        o.digit === "4" || o.digit === "2" ? { ...o, checked: true } : o,
      ),
    }));
    try {
      expect(card.byId("answer-4")).toBeUndefined();
      expect(card.texts().join("")).toContain("answer in the terminal");
      await card.press("answer-submit");
      expect(card.answers).toEqual([{ kind: "multi", digits: ["2"] }]);
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("answers a single choice at once, and takes words for Type something else", async () => {
    const card = await mount("claude-2.1.353-ask.txt");
    try {
      expect(card.texts()).toContain("The colour green");
      await card.press("answer-2");
      expect(card.answers).toEqual([{ kind: "choose", digit: "2" }]);
      await card.press("answer-4");
      expect(card.answers).toHaveLength(1);
      const field = card.byId("answer-field")!;
      expect(field.props.autoFocus).toBe(true);
      // Nothing to send until there are words.
      expect(card.byId("answer-send")!.props.disabled).toBe(true);
      await act(async () => field.props.onChangeText("  Purple "));
      await card.press("answer-send");
      expect(card.answers.at(-1)).toEqual({ kind: "text", digit: "4", text: "Purple" });
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("shows a permission's Yes, broader Yeses and No, and a No that says why", async () => {
    const card = await mount("claude-2.1.353-bash.txt");
    try {
      expect(card.texts().join("\n")).toContain("touch PERM-TEST-1.txt");
      await card.press("answer-amend");
      const field = card.byId("answer-field")!;
      expect(field.props.placeholder).toBe("What should Claude do instead?");
      await act(async () => field.props.onChangeText("Use touch -c"));
      await card.press("answer-send");
      expect(card.answers).toEqual([{ kind: "amend", digit: "4", text: "Use touch -c" }]);
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("has no amend where the agent doesn't offer it", async () => {
    const card = await mount("codex-0.172.0-exec.txt");
    try {
      expect(card.byId("answer-amend")).toBeUndefined();
      await card.press("answer-3");
      expect(card.answers).toEqual([{ kind: "choose", digit: "3" }]);
    } finally {
      await act(async () => card.root.unmount());
    }
  });
});
