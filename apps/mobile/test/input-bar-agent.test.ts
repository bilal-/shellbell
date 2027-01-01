import { textScreen } from "@shellbell/protocol";
import { act, createElement } from "react";
import { createRoot, type Root } from "test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  log: [] as unknown[],
  request: vi.fn(async (message: { reqId: string }) => {
    native.log.push(message);
    return { type: "ack", reqId: message.reqId, ok: true };
  }),
  newReqId: vi.fn(() => "r1"),
  haptic: vi.fn(async () => {}),
  focus: vi.fn(),
  typingIn: null as object | null,
}));
vi.mock("react-native", async () => {
  const { createElement, useImperativeHandle } = await import("react");
  const host = (name: string) => (props: object) => createElement(name, props);
  return {
    Platform: { OS: "ios" },
    AccessibilityInfo: { announceForAccessibilityWithOptions: vi.fn() },
    Keyboard: { dismiss: vi.fn() },
    useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
    View: host("View"),
    Text: host("Text"),
    Pressable: host("Pressable"),
    ActivityIndicator: host("ActivityIndicator"),
    TextInput: Object.assign(
      ({ ref, ...props }: { ref?: React.Ref<unknown>; accessibilityLabel?: string }) => {
        useImperativeHandle(ref, () => ({ focus: () => native.focus(props.accessibilityLabel) }));
        return createElement("TextInput", props);
      },
      { State: { currentlyFocusedInput: () => native.typingIn } },
    ),
    ScrollView: host("ScrollView"),
    Modal: (props: { visible: boolean }) => (props.visible ? createElement("Modal", props) : null),
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock("expo-glass-effect", () => ({ isGlassEffectAPIAvailable: () => false }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: { setItemSync: vi.fn(), getItemSync: () => null },
}));
vi.mock("expo-clipboard", () => ({ getStringAsync: vi.fn(async () => "") }));
vi.mock("expo-haptics", () => ({
  impactAsync: native.haptic,
  ImpactFeedbackStyle: { Light: "light" },
}));
vi.mock("../src/net/manager", () => ({
  connectionManager: {
    get: () => ({
      status: "online",
      online: true,
      newReqId: native.newReqId,
      request: native.request,
    }),
  },
}));

import { blockedPrompt } from "../src/input/agentPrompt";
import { InputBar } from "../src/input/InputBar";
import { useConnectionsStore } from "../src/store/connections";
import { TerminalControls } from "../src/terminal/controls";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

type Props = Partial<Parameters<typeof InputBar>[0]>;

function setup() {
  const root = createRoot();
  const controls = new TerminalControls();
  const commands = vi.fn(() => true);
  controls.bind(commands);
  const onTerminalInput = vi.fn((data: string) => {
    native.log.push(data);
    return true;
  });
  const render = (props: Props = {}) =>
    act(async () =>
      root.render(
        createElement(InputBar, {
          fp: "f",
          sessionId: "tmux:a",
          accent: "#0f0",
          showChips: false,
          terminalControls: controls,
          onTerminalInput,
          ...props,
        }),
      ),
    );
  return { root, controls, commands, onTerminalInput, render };
}

const pressable = (root: Root, label: string) =>
  root.container.queryAll((n) => n.type === "Pressable" && n.props.accessibilityLabel === label);
const field = (root: Root, label: string) =>
  root.container.queryAll((n) => n.type === "TextInput" && n.props.accessibilityLabel === label)[0];
const placeholder = (root: Root) => field(root, "Command draft")?.props.placeholder;
const keyRow = (root: Root) =>
  root.container
    .queryAll((n) => n.type === "ScrollView" && n.props.horizontal === true)[0]!
    .queryAll((n) => n.type === "Pressable" && n.props.accessibilityRole === "button")
    .map((n) => n.props.accessibilityLabel as string);
const icons = (root: Root) =>
  root.container.queryAll((n) => n.type === "SymbolView").map((n) => n.props.name.ios as string);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  native.log.length = 0;
  native.request.mockClear();
  native.haptic.mockClear();
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("f", () => ({ status: "online" }));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("Enter naming", () => {
  it.each([["darwin"], ["linux"]] as const)(
    "calls the key Enter everywhere on a %s host",
    async (hostPlatform) => {
      useConnectionsStore.getState().patch("f", () => ({ hello: { hostPlatform } as never }));
      const { root, render } = setup();
      try {
        for (const props of [{}, { agent: { kind: "codex" } }, { showChips: true }]) {
          await render(props);
          const words = root.container
            .queryAll(() => true)
            .flatMap((n) => [
              n.props.accessibilityLabel,
              n.props.accessibilityHint,
              n.props.placeholder,
              ...(n.type === "Text" ? n.children : []),
            ])
            .filter((value): value is string => typeof value === "string");
          expect(words.filter((word) => /\bReturn\b/.test(word))).toEqual([]);
          expect(words.some((word) => /\bEnter\b/.test(word))).toBe(true);
        }
      } finally {
        await act(async () => root.unmount());
      }
    },
  );
});

describe("agent-aware command bar", () => {
  it.each([
    ["codex", "Message Codex…"],
    ["claude", "Message Claude…"],
    ["aider", "Message Aider…"],
    ["unknown", "Message the agent…"],
    ["%%%", "Message the agent…"],
  ])("talks to %s in the placeholder and shows the agent glyph", async (kind, text) => {
    const { root, render } = setup();
    try {
      await render({ agent: { kind } });
      expect(placeholder(root)).toBe(text);
      expect(icons(root)).toContain("sparkles");
      const prompt = root.container.queryAll((n) => n.type === "Text" && n.children.includes("$"));
      expect(prompt).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps the shell prompt and shell key order without an agent", async () => {
    const { root, render } = setup();
    try {
      await render();
      expect(placeholder(root)).toBe("Type a command");
      expect(icons(root)).not.toContain("sparkles");
      expect(
        root.container.queryAll((n) => n.type === "Text" && n.children.includes("$")),
      ).toHaveLength(1);
      expect(keyRow(root).slice(0, 6)).toEqual([
        "Control C",
        "Tab",
        "Arrow up",
        "Arrow down",
        "Escape",
        "Enter",
      ]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("orders the keys for the agent and sends Shift-Tab and digits as keys", async () => {
    const { root, onTerminalInput, render } = setup();
    try {
      await render({ agent: { kind: "claude" } });
      expect(keyRow(root).slice(0, 9)).toEqual([
        "Escape",
        "Arrow up",
        "Arrow down",
        "Enter",
        "Shift Tab, switch mode",
        "Send 1",
        "Send 2",
        "Send 3",
        "Control C",
      ]);
      await act(async () => pressable(root, "Shift Tab, switch mode")[0]!.props.onPress());
      expect(native.request).toHaveBeenCalledExactlyOnceWith({
        type: "input.key",
        reqId: "r1",
        sessionId: "tmux:a",
        key: "shift-tab",
      });
      await act(async () => pressable(root, "Send 2")[0]!.props.onPress());
      expect(onTerminalInput).toHaveBeenCalledExactlyOnceWith("2");
      expect(field(root, "Command draft")!.props.value).toBe("");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("Send and Enter", () => {
  /** The trailing button of the command bar, after the field. */
  const action = (root: Root) =>
    root.container.queryAll(
      (n) =>
        n.type === "Pressable" &&
        (n.props.accessibilityLabel === "Send" ||
          (n.props.accessibilityLabel === "Enter" && n.props.onLongPress !== undefined)),
    )[0]!;

  it("turns an empty draft's Send into an enabled, outlined Enter that sends Return", async () => {
    const { root, render } = setup();
    try {
      await render();
      const enter = action(root);
      expect(enter.props.accessibilityLabel).toBe("Enter");
      expect(enter.props.disabled).toBe(false);
      expect(enter.props.accessibilityState.disabled).toBe(false);
      expect(enter.props.style).toMatchObject({
        borderColor: "#0f0",
        backgroundColor: "transparent",
      });
      await act(async () => enter.props.onPress());
      expect(native.request).toHaveBeenCalledExactlyOnceWith({
        type: "input.key",
        reqId: "r1",
        sessionId: "tmux:a",
        key: "enter",
      });
      // Typing turns it back into Send, which sends the draft.
      await act(async () => field(root, "Command draft")!.props.onChangeText("ls"));
      expect(action(root).props.accessibilityLabel).toBe("Send");
      expect(action(root).props.style.backgroundColor).toBe("#0f0");
      // Whitespace is not a draft.
      await act(async () => field(root, "Command draft")!.props.onChangeText("  "));
      expect(action(root).props.accessibilityLabel).toBe("Enter");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("disables Enter only while the computer is unreachable", async () => {
    const { root, render } = setup();
    try {
      await render();
      await act(async () =>
        useConnectionsStore.getState().patch("f", () => ({ status: "offline" })),
      );
      expect(action(root).props.disabled).toBe(true);
      await act(async () =>
        useConnectionsStore.getState().patch("f", () => ({ status: "online" })),
      );
      expect(action(root).props.disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("lets Return start a new line for an agent and sends the whole message once", async () => {
    const { root, render } = setup();
    const onSubmitLine = vi.fn(async () => true as const);
    try {
      await render({ agent: { kind: "claude" }, onSubmitLine });
      const draft = field(root, "Command draft")!;
      expect(draft.props.multiline).toBe(true);
      expect(draft.props.submitBehavior).toBe("newline");
      expect(draft.props.onSubmitEditing).toBeUndefined();
      expect(draft.props.returnKeyType).toBe("default");
      await act(async () => draft.props.onChangeText("Fix the flaky test\nthen run the suite"));
      await act(async () => action(root).props.onPress());
      expect(onSubmitLine).toHaveBeenCalledExactlyOnceWith(
        "Fix the flaky test\nthen run the suite",
        "r1",
        { onLateOutcome: expect.any(Function) },
      );
      expect(native.request).not.toHaveBeenCalled();
      expect(field(root, "Command draft")!.props.value).toBe("");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("doesn't take the second tap of a double-tapped Send for Enter", async () => {
    const { root, onTerminalInput, render } = setup();
    try {
      await render({ agent: { kind: "claude" }, onSubmitLine: vi.fn(async () => true as const) });
      await act(async () => field(root, "Command draft")!.props.onChangeText("Fix it"));
      await act(async () => action(root).props.onPress());
      await act(async () => action(root).props.onPress());
      expect(JSON.stringify([native.log, onTerminalInput.mock.calls])).not.toMatch(/enter|\\r/i);
      expect(action(root).props.accessibilityLabel).toBe("Enter");
      await act(async () => vi.advanceTimersByTime(700));
      native.log.length = 0;
      await act(async () => action(root).props.onPress());
      expect(native.log).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("tells a screen reader why the field is held, and what sends the draft", async () => {
    const { root, render } = setup();
    try {
      await render({ agent: { kind: "claude" } });
      expect(field(root, "Command draft")!.props.accessibilityHint).toBe(
        "The Send button sends it",
      );
      await render({ agent: { kind: "claude" }, holdReason: "Answer above first" });
      expect(field(root, "Command draft")!.props.accessibilityHint).toBe("Answer above first");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps Return as send for a shell", async () => {
    const { root, render } = setup();
    const onSubmitLine = vi.fn(async () => true as const);
    try {
      await render({ onSubmitLine });
      const draft = field(root, "Command draft")!;
      expect(draft.props.submitBehavior).toBe("submit");
      expect(draft.props.returnKeyType).toBe("send");
      await act(async () => draft.props.onChangeText("make test"));
      await act(async () => draft.props.onSubmitEditing());
      expect(onSubmitLine).toHaveBeenCalledExactlyOnceWith("make test", "r1", {
        onLateOutcome: expect.any(Function),
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("sends the last key typed when Return comes before the field is drawn again", async () => {
    const { root, render } = setup();
    const onSubmitLine = vi.fn(async () => true as const);
    try {
      await render({ onSubmitLine });
      const draft = field(root, "Command draft")!;
      await act(async () => draft.props.onChangeText("make tes"));
      // One burst from a physical keyboard: the handlers are those of the draw before the key.
      const drawn = field(root, "Command draft")!;
      await act(async () => {
        drawn.props.onChangeText("make test");
        await drawn.props.onSubmitEditing();
      });
      expect(onSubmitLine).toHaveBeenCalledExactlyOnceWith("make test", "r1", expect.anything());
      expect(field(root, "Command draft")!.props.value).toBe("");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("opens draft history from a long press on Send or Enter, and from a screen reader", async () => {
    const { root, render } = setup();
    try {
      useConnectionsStore.getState().patch("f", () => ({ history: ["npm ci", "make test"] }));
      await render();
      await act(async () => action(root).props.onLongPress());
      expect(field(root, "Command draft")!.props.value).toBe("make test");
      expect(action(root).props.accessibilityLabel).toBe("Send");
      await act(async () => action(root).props.onLongPress());
      expect(field(root, "Command draft")!.props.value).toBe("npm ci");
      await act(async () => field(root, "Command draft")!.props.onChangeText(""));
      expect(action(root).props.accessibilityActions).toEqual([
        { name: "longpress", label: "Previous command" },
      ]);
      await act(async () =>
        action(root).props.onAccessibilityAction({ nativeEvent: { actionName: "longpress" } }),
      );
      expect(field(root, "Command draft")!.props.value).toBe("make test");
      expect(native.request).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("waiting keys row", () => {
  const MENU = blockedPrompt(
    textScreen(
      ["Do you want to proceed?", "› 1. Yes", "  2. Yes, and don't ask again", "  3. No (esc)"],
      1,
    ),
  );
  const label = (root: Root) =>
    root.container.queryAll((n) => n.type === "View" && n.props.accessibilityRole === "text")[0]
      ?.props.accessibilityLabel;
  const texts = (root: Root) =>
    root.container.queryAll((n) => n.type === "Text").flatMap((n) => n.children);
  const heights = (root: Root) =>
    root.container
      .queryAll((n) => n.type === "ScrollView" && n.props.horizontal === true)[0]!
      .queryAll((n) => n.type === "Pressable")
      .map((n) => n.props.style?.height);

  it("leads an agent's row with the answering keys and keeps the rest", async () => {
    const { root, render } = setup();
    try {
      await render({ agent: { kind: "claude" }, sessionState: "running", showChips: true });
      const usual = keyRow(root);
      expect(label(root)).toBeUndefined();
      await render({ agent: { kind: "claude" }, sessionState: "blocked", showChips: true });
      expect(label(root)).toBe("Claude is waiting for you");
      expect(keyRow(root)).toEqual(usual);
      expect(keyRow(root).slice(0, 4)).toEqual(["Escape", "Arrow up", "Arrow down", "Enter"]);
      expect(pressable(root, "Show terminal keys")).toHaveLength(0);
      expect(pressable(root, "Send y")).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("moves a shell's answering keys to the front and puts them back", async () => {
    const { root, render } = setup();
    try {
      await render({ sessionState: "running" });
      const usual = keyRow(root);
      expect(usual.slice(0, 6)).toEqual([
        "Control C",
        "Tab",
        "Arrow up",
        "Arrow down",
        "Escape",
        "Enter",
      ]);
      await render({ sessionState: "blocked" });
      expect(label(root)).toBe("Waiting for you");
      expect(keyRow(root).slice(0, 6)).toEqual([
        "Escape",
        "Arrow up",
        "Arrow down",
        "Enter",
        "Control C",
        "Tab",
      ]);
      expect([...keyRow(root)].sort()).toEqual([...usual].sort());
      await render({ sessionState: "running" });
      expect(keyRow(root)).toEqual(usual);
      expect(label(root)).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([undefined, 92])("keeps the row's height at pane height %s", async (availableHeight) => {
    const { root, render } = setup();
    try {
      await render({ agent: { kind: "codex" }, sessionState: "running", availableHeight });
      const before = heights(root);
      const bar = root.container.queryAll((n) => n.type === "View").length;
      await render({ agent: { kind: "codex" }, sessionState: "blocked", availableHeight });
      expect(new Set(heights(root))).toEqual(new Set(before));
      // Only the label and its dot are added.
      expect(root.container.queryAll((n) => n.type === "View").length).toBe(bar + 2);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("offers no answers read from the screen and adds no Enter", async () => {
    const { root, onTerminalInput, render } = setup();
    try {
      await render({ agent: { kind: "claude" }, sessionState: "blocked" });
      expect(MENU.options?.length).toBe(3);
      const labels = root.container
        .queryAll((n) => n.type === "Pressable")
        .map((n) => n.props.accessibilityLabel as string);
      expect(labels.filter((value) => value?.startsWith("Choose"))).toEqual([]);
      expect(labels).not.toContain("Yes");
      expect(labels).not.toContain("No");
      expect(texts(root)).not.toContain("Do you want to proceed?");
      await act(async () => pressable(root, "Arrow down")[0]!.props.onPress());
      await act(async () => pressable(root, "Send 2")[0]!.props.onPress());
      expect(native.request).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "input.key", key: "down" }),
      );
      expect(onTerminalInput).toHaveBeenCalledExactlyOnceWith("2");
      // Still waiting: the row stays as it is after a key.
      expect(label(root)).toBe("Claude is waiting for you");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("stays out of Live keys and Secret input, and keeps waiting while offline", async () => {
    const { root, render } = setup();
    try {
      await render({ sessionState: "blocked", alternateScreen: true });
      expect(field(root, "Live keys input")).toBeDefined();
      expect(label(root)).toBeUndefined();
      await render({ sessionState: "blocked", alternateScreen: false, secretPrompt: true });
      expect(label(root)).toBe("Waiting for you");
      await act(async () => pressable(root, "Type password securely")[0]!.props.onPress());
      expect(label(root)).toBeUndefined();
      await act(async () => pressable(root, "Cancel secret input")[0]!.props.onPress());
      await act(async () =>
        useConnectionsStore.getState().patch("f", () => ({ status: "offline" })),
      );
      expect(label(root)).toBe("Waiting for you");
      expect(pressable(root, "Escape")[0]!.props.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("explains the waiting row in the key guide", async () => {
    const { root, render } = setup();
    try {
      await render({ sessionState: "blocked" });
      await act(async () => pressable(root, "Key guide")[0]!.props.onPress());
      const guide = root.container.queryAll((n) => n.type === "Modal")[0]!;
      const words = guide
        .queryAll((n) => n.type === "Text")
        .flatMap((n) => n.children)
        .join(" ");
      expect(words).toContain("the keys row says Waiting");
      // The guide's own row has no waiting label.
      expect(guide.queryAll((n) => n.props.accessibilityRole === "text")).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("Live keys toggle", () => {
  const toggle = (root: Root) => pressable(root, "Live keys")[0];
  /** The field's row: the View holding the text field. */
  const fieldRow = (root: Root, label: string) =>
    root.container.queryAll(
      (n) =>
        n.type === "View" &&
        n.queryAll((c) => c.type === "TextInput" && c.props.accessibilityLabel === label).length >
          0 &&
        n.props.style?.borderRadius === 16,
    )[0]!;

  it("sits in the field next to the history button, not in the keys row", async () => {
    const { root, render } = setup();
    try {
      await render();
      expect(keyRow(root)).not.toContain("Live keys");
      const row = root.container.queryAll(
        (n) => n.type === "ScrollView" && n.props.horizontal === true,
      )[0]!;
      expect(row.queryAll((n) => n.props.accessibilityLabel === "Live keys")).toHaveLength(0);
      const inField = fieldRow(root, "Command draft")
        .queryAll((n) => n.type === "Pressable")
        .map((n) => n.props.accessibilityLabel);
      expect(inField).toEqual(["Previous command", "Live keys"]);
      expect(toggle(root)!.props.accessibilityRole).toBe("switch");
      expect(toggle(root)!.props.accessibilityState.checked).toBe(false);
      expect(icons(root)).toContain("keyboard");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("fills with the accent when on and stays in the Live field to turn it off", async () => {
    const { root, render } = setup();
    try {
      await render();
      await act(async () => toggle(root)!.props.onPress());
      const live = field(root, "Live keys input")!;
      expect(live.props.placeholder).toBe("Typing goes straight to the terminal");
      expect(
        fieldRow(root, "Live keys input")
          .queryAll((n) => n.type === "Pressable")
          .map((n) => n.props.accessibilityLabel),
      ).toEqual(["Live keys"]);
      expect(toggle(root)!.props.accessibilityState.checked).toBe(true);
      const disc = toggle(root)!.queryAll((n) => n.type === "View")[0]!;
      expect(disc.props.style.backgroundColor).toBe("#0f0");
      await act(async () => toggle(root)!.props.onPress());
      expect(field(root, "Command draft")).toBeDefined();
      expect(toggle(root)!.queryAll((n) => n.type === "View")[0]!.props.style.backgroundColor).toBe(
        "transparent",
      );
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("is hidden for an agent unless a full-screen program is running", async () => {
    const { root, render } = setup();
    try {
      await render({ agent: { kind: "claude" } });
      expect(toggle(root)).toBeUndefined();
      await render({ agent: { kind: "claude" }, alternateScreen: false });
      expect(toggle(root)).toBeUndefined();
      // The host's report still turns Live keys on and off by itself.
      await render({ agent: { kind: "claude" }, alternateScreen: true });
      expect(field(root, "Live keys input")).toBeDefined();
      expect(toggle(root)).toBeDefined();
      await render({ agent: { kind: "claude" }, alternateScreen: false });
      expect(field(root, "Command draft")).toBeDefined();
      expect(toggle(root)).toBeUndefined();
      // Without exact terminal input there are no Live keys to offer.
      await render({ terminalControls: undefined, onTerminalInput: undefined });
      expect(toggle(root)).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("stays available while blocked", async () => {
    const { root, render } = setup();
    try {
      await render({ sessionState: "blocked" });
      expect(pressable(root, "Control C")).toHaveLength(1);
      expect(toggle(root)).toBeDefined();
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("a physical keyboard in Chat", () => {
  const chat = { agent: { kind: "claude" }, chatInput: true, terminalControls: undefined };
  const submitLine = () => vi.fn(async () => true);
  const press = (root: Root) =>
    act(async () => field(root, "Command draft")!.props.onSubmitEditing?.());

  it("sends with Enter, and starts a line with Shift+Enter where the caret is", async () => {
    const { root, render } = setup();
    const onSubmitLine = submitLine();
    let shift = true;
    const props = { ...chat, onSubmitLine, hardwareKeyboard: true, returnAddsLine: () => shift };
    try {
      await render(props);
      const draft = () => field(root, "Command draft")!;
      expect(draft().props.submitBehavior).toBe("submit");
      await act(async () => draft().props.onChangeText("onetwo"));
      await act(async () =>
        draft().props.onSelectionChange({ nativeEvent: { selection: { start: 3, end: 3 } } }),
      );
      await press(root);
      expect(draft().props.value).toBe("one\ntwo");
      expect(onSubmitLine).not.toHaveBeenCalled();
      shift = false;
      await press(root);
      expect(onSubmitLine).toHaveBeenCalledOnce();
      expect(onSubmitLine.mock.calls[0]).toContain("one\ntwo");
      expect(draft().props.value).toBe("");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("types into the draft without a tap: on opening, after a hold and on coming back", async () => {
    const { root, render } = setup();
    native.focus.mockClear();
    try {
      await render({ ...chat, holdReason: "Opening chat…" });
      await render({ ...chat, holdReason: null });
      // Without a physical keyboard the on-screen one stays down.
      expect(native.focus).not.toHaveBeenCalled();
      await render({ ...chat, hardwareKeyboard: true, holdReason: "Opening chat…" });
      expect(native.focus).not.toHaveBeenCalled();
      await render({ ...chat, hardwareKeyboard: true, holdReason: null });
      expect(native.focus).toHaveBeenCalledExactlyOnceWith("Command draft");
      await render({ ...chat, hardwareKeyboard: true, holdReason: null, returns: 1 });
      expect(native.focus).toHaveBeenCalledTimes(2);
      // Not from a field someone is typing in, such as one in a sheet.
      native.typingIn = {};
      await render({ ...chat, hardwareKeyboard: true, holdReason: null, returns: 2 });
      expect(native.focus).toHaveBeenCalledTimes(2);
    } finally {
      native.typingIn = null;
      await act(async () => root.unmount());
    }
  });

  it("leaves the keyboard to a screen that covers this one", async () => {
    const { root, render } = setup();
    const covered = { current: false };
    const props = { ...chat, hardwareKeyboard: true, covered };
    try {
      await render({ ...props, holdReason: "Answer the question above" });
      native.focus.mockClear();
      covered.current = true;
      await render({ ...props, holdReason: null });
      expect(native.focus).not.toHaveBeenCalled();
      covered.current = false;
      await render({ ...props, holdReason: null, returns: 1 });
      expect(native.focus).toHaveBeenCalledExactlyOnceWith("Command draft");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("types into the draft again once an answer's own field has closed", async () => {
    const { root, render } = setup();
    try {
      await render({ ...chat, hardwareKeyboard: true, barHidden: true });
      native.focus.mockClear();
      await render({ ...chat, hardwareKeyboard: true, barHidden: true, returns: 1 });
      expect(native.focus).not.toHaveBeenCalled();
      await render({ ...chat, hardwareKeyboard: true, barHidden: false, returns: 1 });
      expect(native.focus).toHaveBeenCalledExactlyOnceWith("Command draft");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("types into Secret input again on coming back to it", async () => {
    const { root, render } = setup();
    try {
      await render({ ...chat, hardwareKeyboard: true, secretPrompt: true });
      await act(async () => pressable(root, "Type password securely")[0]!.props.onPress());
      expect(field(root, "Secret input")).toBeDefined();
      native.focus.mockClear();
      await render({ ...chat, hardwareKeyboard: true, secretPrompt: true, returns: 1 });
      expect(native.focus).toHaveBeenCalledExactlyOnceWith("Secret input");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("types into the draft once a password has been sent", async () => {
    const { root, render } = setup();
    const props = { ...chat, hardwareKeyboard: true, secretPrompt: true };
    try {
      await render({ ...props, onSubmitLine: submitLine() });
      await act(async () => pressable(root, "Type password securely")[0]!.props.onPress());
      await act(async () => field(root, "Secret input")!.props.onChangeText("fixture"));
      native.focus.mockClear();
      await act(async () => pressable(root, "Send secret")[0]!.props.onPress());
      expect(field(root, "Secret input")).toBeUndefined();
      expect(native.focus).toHaveBeenLastCalledWith("Command draft");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("types into Secret input when Chat brings it back from a covered terminal", async () => {
    const { root, render, controls } = setup();
    const props = { ...chat, secretPrompt: true };
    try {
      await render(props);
      await act(async () => pressable(root, "Type password securely")[0]!.props.onPress());
      await render({ ...props, chatInput: false, terminalControls: controls });
      await render({
        ...props,
        chatInput: false,
        terminalControls: controls,
        hardwareKeyboard: true,
      });
      expect(field(root, "Secret input")).toBeUndefined();
      native.focus.mockClear();
      await render({ ...props, hardwareKeyboard: true });
      expect(native.focus).toHaveBeenCalledExactlyOnceWith("Secret input");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("asks the terminal for the focus again on coming back to it", async () => {
    const { root, render, commands } = setup();
    try {
      await render({ hardwareKeyboard: true });
      commands.mockClear();
      await render({ hardwareKeyboard: true, returns: 1 });
      expect(commands).toHaveBeenCalledExactlyOnceWith({ type: "focus" });
      native.typingIn = {};
      await render({ hardwareKeyboard: true, returns: 2 });
      expect(commands).toHaveBeenCalledOnce();
    } finally {
      native.typingIn = null;
      await act(async () => root.unmount());
    }
  });

  it("puts the caret on each line it starts, however fast they come", async () => {
    const { root, render } = setup();
    try {
      await render({ ...chat, hardwareKeyboard: true, returnAddsLine: () => true });
      const draft = () => field(root, "Command draft")!;
      const select = (at: number) =>
        act(async () =>
          draft().props.onSelectionChange({ nativeEvent: { selection: { start: at, end: at } } }),
        );
      await act(async () => draft().props.onChangeText("onetwo"));
      await select(3);
      const held = draft().props.onSubmitEditing;
      // Two before the field has shown the first.
      await act(async () => {
        held();
        held();
      });
      expect(draft().props.value).toBe("one\n\ntwo");
      expect(draft().props.selection).toEqual({ start: 5, end: 5 });
      await select(5);
      expect(draft().props.selection).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps the phone keyboard's Return for new lines", async () => {
    const { root, render } = setup();
    try {
      await render(chat);
      expect(field(root, "Command draft")!.props.submitBehavior).toBe("newline");
      expect(field(root, "Command draft")!.props.onSubmitEditing).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps Esc and the other keys, which it can't type into the terminal from there", async () => {
    const { root, render } = setup();
    try {
      await render({ ...chat, hardwareKeyboard: true });
      expect(keyRow(root)).toContain("Escape");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
