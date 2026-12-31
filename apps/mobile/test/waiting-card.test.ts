import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type PromptAnswer, type PromptScreen, promptDialog } from "@shellbell/protocol";
import { act, createElement, type ReactNode, type Ref, useImperativeHandle } from "react";
import { createRoot } from "test-renderer";
import { describe, expect, it, vi } from "vitest";

const scrollToEnd = vi.hoisted(() => vi.fn());
const dismissKeyboard = vi.hoisted(() => vi.fn());
const closeKeyboard = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { dismiss: closeKeyboard },
}));

const native = vi.hoisted(() => ({ os: "android", said: [] as string[] }));
vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return native.os;
    },
  },
  AccessibilityInfo: {
    announceForAccessibilityWithOptions: (text: string) => native.said.push(text),
  },
  View: "View",
  Text: "Text",
  ScrollView: ({ ref, ...props }: { ref?: Ref<unknown>; children?: ReactNode }) => {
    useImperativeHandle(ref, () => ({ scrollToEnd }));
    return createElement("ScrollView", props, props.children);
  },
  Pressable: "Pressable",
  TextInput: "TextInput",
  Keyboard: { dismiss: dismissKeyboard },
}));
vi.mock("../src/conversation/motion", () => ({ BreathingDot: "BreathingDot" }));
vi.mock("../src/input/agentPrompt", () => ({
  agentName: (kind: string | undefined) => (kind === "claude" ? "Claude" : null),
}));

import {
  type CardDialog,
  DIALOG_MAX_HEIGHT,
  DIALOG_MIN_HEIGHT,
  dialogMaxHeight,
  moreBelow,
  requestAbove,
  WaitingCard,
} from "../src/conversation/WaitingCard";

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

async function mount(
  name: string,
  change = (d: CardDialog) => d,
  extra: {
    onTyping?: (typing: boolean) => void;
    maxDialogHeight?: number;
    stepAbove?: boolean;
    hardwareKeyboard?: boolean;
    returnAddsLine?: () => boolean;
  } = {},
) {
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
        ...extra,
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
  it("speaks what a tick box means, not only its name", async () => {
    const card = await mount("claude-2.1.353-ask-multi.txt", (d) => ({
      ...d,
      options: d.options.map((o) => (o.digit === "1" ? { ...o, description: "Sweet and red" } : o)),
    }));
    try {
      expect(card.byId("answer-1")!.props.accessibilityLabel).toMatch(/\. Sweet and red$/);
    } finally {
      await act(async () => card.root.unmount());
    }
  });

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

  it("opens the answer field clean after a line was added to the last one", async () => {
    const card = await mount("claude-2.1.353-ask.txt", undefined, {
      hardwareKeyboard: true,
      returnAddsLine: () => true,
    });
    try {
      await card.press("answer-4");
      const field = () => card.byId("answer-field")!;
      const press = (text: string) =>
        act(async () => field().props.onSubmitEditing({ nativeEvent: { text } }));
      await act(async () => field().props.onChangeText("Hello"));
      await act(async () =>
        field().props.onSelectionChange({ nativeEvent: { selection: { start: 5, end: 5 } } }),
      );
      await press("Hello");
      expect(field().props.selection).toEqual({ start: 6, end: 6 });
      const back = card.root.container.queryAll(
        (n) => n.props.accessibilityLabel === "Back to the choices",
      )[0]!;
      await act(async () => back.props.onPress());
      await card.press("answer-4");
      // Empty, with no caret from the words given up, and one Return adds one line.
      expect(field().props.value).toBe("");
      expect(field().props.selection).toBeUndefined();
      await act(async () => field().props.onChangeText("Hello"));
      await press("Hello");
      expect(field().props.value).toBe("Hello\n");
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("sends the typed answer on a physical keyboard's Return, and adds a line with Shift", async () => {
    let shift = false;
    const card = await mount("claude-2.1.353-ask.txt", undefined, {
      hardwareKeyboard: true,
      returnAddsLine: () => shift,
    });
    try {
      await card.press("answer-4");
      const field = () => card.byId("answer-field")!;
      expect(field().props.submitBehavior).toBe("submit");
      const press = (text: string) =>
        act(async () => field().props.onSubmitEditing({ nativeEvent: { text } }));
      // Nothing typed: Return sends nothing.
      await press("");
      expect(card.answers).toEqual([]);
      await act(async () => field().props.onChangeText("Purple, the"));
      await act(async () =>
        field().props.onSelectionChange({ nativeEvent: { selection: { start: 7, end: 8 } } }),
      );
      shift = true;
      // The last key may reach the field before it is drawn here: its own words are what count.
      await press("Purple, then");
      expect(field().props.value).toBe("Purple,\nthen");
      expect(field().props.selection).toEqual({ start: 8, end: 8 });
      expect(card.answers).toEqual([]);
      // Return again with Shift before the field has taken that line: it reports the words from
      // before, and the second line goes after the first, not into words without it.
      await press("Purple, then");
      expect(field().props.value).toBe("Purple,\n\nthen");
      expect(field().props.selection).toEqual({ start: 9, end: 9 });
      // Return without Shift while the field has taken only the first: both lines are sent.
      shift = false;
      await press("Purple,\nthen");
      expect(card.answers).toEqual([{ kind: "text", digit: "4", text: "Purple,\n\nthen" }]);
      card.answers.length = 0;
      shift = true;
      await act(async () => field().props.onChangeText("Purple,\nthen"));
      await act(async () =>
        field().props.onSelectionChange({ nativeEvent: { selection: { start: 8, end: 8 } } }),
      );
      // Typing on gives the caret back to the field.
      await press("Purple,\nthen");
      expect(field().props.selection).toBeDefined();
      await act(async () => field().props.onChangeText("Purple,\nthen"));
      expect(field().props.selection).toBeUndefined();
      await act(async () =>
        field().props.onSelectionChange({ nativeEvent: { selection: { start: 8, end: 8 } } }),
      );
      // A line more than the answer may hold isn't added.
      await press("x".repeat(2000));
      expect(field().props.value).toBe("Purple,\nthen");
      shift = false;
      await press("Purple,\nthen!");
      expect(card.answers).toEqual([{ kind: "text", digit: "4", text: "Purple,\nthen!" }]);
    } finally {
      await act(async () => card.root.unmount());
    }
    // On the screen's own keyboard Return is a new line, as it has no other key for one.
    const touch = await mount("claude-2.1.353-ask.txt");
    try {
      await touch.press("answer-4");
      expect(touch.byId("answer-field")!.props.submitBehavior).toBe("newline");
      expect(touch.byId("answer-field")!.props.onSubmitEditing).toBeUndefined();
    } finally {
      await act(async () => touch.root.unmount());
    }
  });

  it("shows a permission's Yes, broader Yeses and No, and a No that says why", async () => {
    const card = await mount("claude-2.1.353-bash.txt");
    try {
      expect(card.texts().join("\n")).toContain("touch PERM-TEST-1.txt");
      await card.press("answer-amend");
      const field = card.byId("answer-field")!;
      expect(field.props.placeholder).toBe("What should Claude do instead?");
      // The placeholder goes once words are typed; a screen reader still needs a name.
      expect(field.props.accessibilityLabel).toBe("What should Claude do instead?");
      await act(async () => field.props.onChangeText("Use touch -c"));
      dismissKeyboard.mockClear();
      await card.press("answer-send");
      expect(card.answers).toEqual([{ kind: "amend", digit: "4", text: "Use touch -c" }]);
      // Sent, the keyboard goes: the next question's card opens with room to show.
      expect(dismissKeyboard).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("asks what Codex should do instead on its No, and sends the words after the No", async () => {
    const card = await mount("codex-0.173-exec-curl.txt");
    try {
      // Codex's No has no Tab to amend: its own choice opens the card's field.
      expect(card.byId("answer-amend")).toBeUndefined();
      await card.press("answer-3");
      expect(card.answers).toEqual([]);
      const field = card.byId("answer-field")!;
      expect(field.props.placeholder).toMatch(/^What should \w+ do instead\?$/);
      await act(async () => field.props.onChangeText("  Use wget --spider instead "));
      dismissKeyboard.mockClear();
      await card.press("answer-send");
      expect(card.answers).toEqual([
        { kind: "instead", digit: "3", text: "Use wget --spider instead" },
      ]);
      expect(dismissKeyboard).toHaveBeenCalled();
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("sends a plain Esc when Codex's No is sent with nothing typed", async () => {
    const card = await mount("codex-0.172.0-exec.txt");
    try {
      await card.press("answer-3");
      expect(card.byId("answer-send")!.props.disabled).toBe(false);
      await act(async () => card.byId("answer-field")!.props.onChangeText("   "));
      await card.press("answer-send");
      expect(card.answers).toEqual([{ kind: "esc" }]);
      // Back to the choices, the Yeses still answer at once.
      const back = card.root.container.queryAll(
        (n) => n.props.accessibilityLabel === "Back to the choices",
      )[0]!;
      await act(async () => back.props.onPress());
      await card.press("answer-1");
      expect(card.answers.at(-1)).toEqual({ kind: "choose", digit: "1" });
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("sends the owner to the terminal for a tall request Chat's step doesn't hold whole", async () => {
    // Chat clips a long step, or has no step for it: it can't promise the whole request is there.
    const card = await mount("claude-2.1.353-bash-tall.txt");
    try {
      const cut = card.byId("waiting-cut")!.children.join("");
      expect(cut).toContain("26 more lines are above");
      expect(cut).toContain("Open the terminal and scroll up to read the whole request");
      expect(cut).not.toContain("step above");
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("counts on the step above only when it is a call Chat holds whole", () => {
    expect(requestAbove({ kind: "tool-call" })).toBe(true);
    expect(requestAbove({ kind: "tool-call", truncated: false })).toBe(true);
    expect(requestAbove({ kind: "tool-call", truncated: true })).toBe(false);
    expect(requestAbove({ kind: "assistant" })).toBe(false);
    expect(requestAbove({ kind: "tool-result" })).toBe(false);
    expect(requestAbove(undefined)).toBe(false);
  });

  it("says nothing of hidden lines when the whole dialog fits", async () => {
    const card = await mount("claude-2.1.353-ask-multi.txt", undefined, { stepAbove: false });
    try {
      expect(card.byId("waiting-cut")).toBeUndefined();
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("tells VoiceOver what the agent asks, once, as Android's live region does", async () => {
    for (const os of ["android", "ios"]) {
      native.os = os;
      const card = await mount("claude-2.1.353-bash-tall.txt", (d) => ({
        ...d,
        body: ["Remove the old build?"],
      }));
      await act(async () => card.root.unmount());
    }
    native.os = "android";
    expect(native.said).toEqual(["Claude is waiting for you. Remove the old build?"]);
  });

  it("draws the request without bidirectional controls, and answers by its digit", async () => {
    const card = await mount("claude-2.1.353-bash-tall.txt", (d) => ({
      ...d,
      body: [...d.body.slice(0, -1), "rm -rf ./\u202Etxt.important"],
      options: d.options.map((o, i) => (i === 0 ? { ...o, label: `${o.label}\u2066` } : o)),
    }));
    try {
      const shown = card.texts().join("\n");
      expect(shown).toContain("rm -rf ./txt.important");
      expect(shown).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
      await card.press("answer-1");
      expect(card.answers).toEqual([{ kind: "choose", digit: "1" }]);
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("answers a permission taller than the terminal, and says only its end shows", async () => {
    const card = await mount("claude-2.1.353-bash-tall.txt", undefined, { stepAbove: true });
    try {
      expect(card.byId("waiting-cut")!.children.join("")).toContain("26 more lines are above");
      expect(card.byId("waiting-cut")!.children.join("")).toContain(
        "The whole request is in the step above.",
      );
      expect(card.texts().join("\n")).toContain("touch out-40.txt");
      await card.press("answer-amend");
      await act(async () => card.byId("answer-field")!.props.onChangeText("one per file"));
      await card.press("answer-send");
      expect(card.answers).toEqual([{ kind: "amend", digit: "4", text: "one per file" }]);
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("takes no choice while the terminal's own No field is open, only Esc", async () => {
    const card = await mount("claude-2.1.353-bash-tall-amend-typed.txt");
    try {
      expect(card.byId("waiting-editing")).toBeDefined();
      expect(card.byId("answer-amend")).toBeUndefined();
      expect(card.byId("answer-1")!.props.disabled).toBe(true);
      expect(card.byId("answer-4")!.props.disabled).toBe(true);
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("approves a plan, or keeps planning with the owner's words", async () => {
    const card = await mount("claude-2.1.353-plan.txt");
    try {
      expect(card.texts()).toContain("Claude's plan is in the chat above.");
      await card.press("answer-2");
      await card.press("answer-3");
      const field = card.byId("answer-field")!;
      expect(field.props.placeholder).toBe("What should Claude change?");
      await act(async () => field.props.onChangeText("also add a test"));
      await card.press("answer-send");
      expect(card.answers).toEqual([
        { kind: "choose", digit: "2" },
        { kind: "text", digit: "3", text: "also add a test" },
      ]);
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("offers Yes and No for a trust prompt without digits and a shell's [y/N]", async () => {
    for (const [name, yes] of [
      ["claude-2.1.353-trust.txt", "2"],
      ["bash-shell-yn-line.txt", "1"],
    ] as const) {
      const card = await mount(name);
      try {
        await card.press(`answer-${yes}`);
        expect(card.answers).toEqual([{ kind: "choose", digit: yes }]);
      } finally {
        await act(async () => card.root.unmount());
      }
    }
  });

  it("says where to answer when it has no choices to offer", async () => {
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(WaitingCard, {
          agent: "gemini",
          question: null,
          onEscape: () => {},
          onShowTerminal: () => {},
        }),
      ),
    );
    const said = root.container.queryAll((n) => n.props.testID === "waiting-elsewhere")[0];
    expect(said?.children.join("")).toContain("Open the terminal");
    await act(async () => root.unmount());
  });

  it("says why it offers no choices when they run off the terminal", async () => {
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(WaitingCard, {
          agent: "claude",
          question: "Do you want to proceed?",
          clipped: true,
          onEscape: () => {},
          onShowTerminal: () => {},
        }),
      ),
    );
    try {
      const clipped = root.container.queryAll((n) => n.props.testID === "waiting-clipped")[0];
      expect(clipped!.children.join("")).toContain("don't all fit on the terminal");
      expect(root.container.queryAll((n) => /^answer-/.test(n.props.testID ?? ""))).toEqual([]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("tells the screen while a field of its own has the keyboard, and keeps it in sight", async () => {
    const typing: boolean[] = [];
    const onTyping = (now: boolean) => void typing.push(now);
    const card = await mount("claude-2.1.353-ask.txt", undefined, {
      onTyping,
      maxDialogHeight: 200,
    });
    try {
      expect(card.byId("waiting-dialog")!.props.style).toEqual({ maxHeight: 200 });
      await card.press("answer-4");
      scrollToEnd.mockClear();
      await act(async () => card.byId("answer-field")!.props.onFocus());
      expect(typing.at(-1)).toBe(true);
      // The field and its Send are the dialog's last rows, scrolled into view.
      expect(scrollToEnd).toHaveBeenCalled();
      scrollToEnd.mockClear();
      await act(async () => card.byId("waiting-dialog")!.props.onLayout());
      expect(scrollToEnd).toHaveBeenCalled();
      // Back removes the field without a blur; the screen still gets its composer back.
      await act(async () => card.byId("answer-field")!.props.onChangeText("x"));
      closeKeyboard.mockClear();
      const back = card.root.container.queryAll(
        (n) => n.props.accessibilityLabel === "Back to the choices",
      )[0]!;
      await act(async () => back.props.onPress());
      expect(typing.at(-1)).toBe(false);
      // With no field left to type into, the keyboard goes too.
      expect(closeKeyboard).toHaveBeenCalledTimes(1);
      // Not typing, a layout change doesn't pull the list to its end.
      scrollToEnd.mockClear();
      await act(async () => card.byId("waiting-dialog")!.props.onLayout());
      expect(scrollToEnd).not.toHaveBeenCalled();
    } finally {
      await act(async () => card.root.unmount());
    }
  });

  it("counts a multi-select's words field as typing until it blurs or the card goes", async () => {
    const typing: boolean[] = [];
    const card = await mount("claude-2.1.353-ask-multi.txt", undefined, {
      onTyping: (now) => void typing.push(now),
    });
    const words = () =>
      card.root.container.queryAll((n) => n.type === "TextInput" && n.props.onFocus)[0]!;
    await act(async () => words().props.onFocus());
    expect(typing.at(-1)).toBe(true);
    await act(async () => words().props.onBlur());
    expect(typing.at(-1)).toBe(false);
    // Blurred by the owner moving on, the keyboard is left to whatever has it now.
    closeKeyboard.mockClear();
    await act(async () => words().props.onFocus());
    expect(typing.at(-1)).toBe(true);
    expect(closeKeyboard).not.toHaveBeenCalled();
    // Answered at the computer, the whole card goes with the field still focused.
    await act(async () => card.root.unmount());
    expect(typing.at(-1)).toBe(false);
    expect(closeKeyboard).toHaveBeenCalledTimes(1);
  });

  it("closes the keyboard when one question's words field gives way to the next one's", async () => {
    const typing: boolean[] = [];
    const show = (body?: string[]) =>
      createElement(WaitingCard, {
        agent: "claude",
        question: null,
        dialog: { ...captured("claude-2.1.353-ask-multi.txt"), ...(body && { body }) },
        answerable: true,
        onAnswer: () => {},
        onEscape: () => {},
        onShowTerminal: () => {},
        onTyping: (now) => void typing.push(now),
      });
    const root = createRoot();
    await act(async () => root.render(show()));
    try {
      const words = () =>
        root.container.queryAll((n) => n.type === "TextInput" && n.props.onFocus)[0]!;
      await act(async () => words().props.onFocus());
      closeKeyboard.mockClear();
      // Answered at the computer: the next question has the same kind of field.
      await act(async () => root.render(show(["Another question?"])));
      expect(words()).toBeDefined();
      expect(typing.at(-1)).toBe(false);
      expect(closeKeyboard).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("the waiting card on phones and tablets", () => {
  it("keeps its contents in the chat's capped column, with no fixed phone widths", async () => {
    const { tokens } = await import("../src/theme/tokens");
    const card = await mount("claude-2.1.353-ask-multi.txt");
    try {
      // Edge to edge itself; its question and buttons centred and capped on a wide screen.
      expect(card.byId("waiting-card")!.props.style).not.toHaveProperty("maxWidth");
      expect(card.byId("waiting-column")!.props.style).toMatchObject({
        width: "100%",
        maxWidth: tokens.messageWidth,
        alignSelf: "center",
      });
      const widths = card.root.container
        .queryAll((n) => !!n.props.style && typeof n.props.style === "object")
        .flatMap((n) =>
          ["width", "minWidth"]
            .map((key) => (n.props.style as Record<string, unknown>)[key])
            .filter((v): v is number => typeof v === "number"),
        );
      expect(Math.max(0, ...widths)).toBeLessThanOrEqual(64);
    } finally {
      await act(async () => card.root.unmount());
    }
  });
});

describe("the waiting card's height and what doesn't fit", () => {
  it("fits the room the keyboard and composer leave, down to one choice", () => {
    expect(dialogMaxHeight(null)).toBeUndefined();
    expect(dialogMaxHeight(1000)).toBe(DIALOG_MAX_HEIGHT);
    expect(dialogMaxHeight(150)).toBe(150);
    // Landscape with the keyboard up: never the old 120 floor over what is there.
    expect(dialogMaxHeight(60)).toBe(60);
    expect(dialogMaxHeight(-40)).toBe(DIALOG_MIN_HEIGHT);
    expect(DIALOG_MIN_HEIGHT).toBeLessThan(120);
  });

  it("says more choices are below until the list is scrolled to its end", async () => {
    expect(moreBelow(0, 100, 300)).toBe(true);
    expect(moreBelow(200, 100, 300)).toBe(false);
    expect(moreBelow(197, 100, 300)).toBe(false);
    const card = await mount("claude-2.1.353-bash.txt", undefined, { maxDialogHeight: 100 });
    try {
      const list = () => card.byId("waiting-dialog")!;
      // Everything fits: no hint, no fade.
      await act(async () => list().props.onLayout({ nativeEvent: { layout: { height: 100 } } }));
      await act(async () => list().props.onContentSizeChange(300, 90));
      expect(card.byId("waiting-more")).toBeUndefined();
      expect(card.byId("waiting-fade")).toBeUndefined();
      // Taller than the card: a fade over the last rows and a hint that scrolls to them.
      await act(async () => list().props.onContentSizeChange(300, 320));
      expect(card.byId("waiting-fade")).toBeDefined();
      expect(card.texts()).toContain("More options ↓");
      scrollToEnd.mockClear();
      await card.press("waiting-more");
      expect(scrollToEnd).toHaveBeenCalled();
      // Scrolled to the end, both go.
      const at = (y: number) => ({
        nativeEvent: {
          contentOffset: { y },
          layoutMeasurement: { height: 100 },
          contentSize: { height: 320 },
        },
      });
      await act(async () => list().props.onScroll(at(220)));
      expect(card.byId("waiting-more")).toBeUndefined();
      expect(card.byId("waiting-fade")).toBeUndefined();
      await act(async () => list().props.onScroll(at(40)));
      expect(card.byId("waiting-more")).toBeDefined();
      // A scroll that comes to rest at the end with no scroll event there (the hint's own
      // animated scroll on Android) still hides the hint.
      await act(async () => list().props.onMomentumScrollEnd(at(220)));
      expect(card.byId("waiting-more")).toBeUndefined();
      await act(async () => list().props.onScroll(at(40)));
      await act(async () => list().props.onScrollEndDrag(at(221)));
      expect(card.byId("waiting-more")).toBeUndefined();
    } finally {
      await act(async () => card.root.unmount());
    }
  });
});
