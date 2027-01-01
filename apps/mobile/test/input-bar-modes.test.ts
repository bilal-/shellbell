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
}));
vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const host = (name: string) => (props: object) => createElement(name, props);
  return {
    Platform: { OS: "ios" },
    Keyboard: { dismiss: vi.fn() },
    useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
    View: host("View"),
    Text: host("Text"),
    Pressable: host("Pressable"),
    ActivityIndicator: host("ActivityIndicator"),
    TextInput: host("TextInput"),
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
  impactAsync: async () => {},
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

import { InputBar } from "../src/input/InputBar";
import { LIVE_BATCH_MS, LIVE_IDLE_RESET_MS } from "../src/input/liveKeys";
import type { SubmitOptions } from "../src/input/useTerminalSend";
import { useConnectionsStore } from "../src/store/connections";
import { useDrafts } from "../src/store/drafts";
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
  return { root, commands, onTerminalInput, render };
}

const pressable = (root: Root, label: string) =>
  root.container.queryAll((n) => n.type === "Pressable" && n.props.accessibilityLabel === label);
const field = (root: Root, label: string) =>
  root.container.queryAll((n) => n.type === "TextInput" && n.props.accessibilityLabel === label)[0];
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms));

beforeEach(() => {
  useDrafts.setState({ entries: {} });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  native.log.length = 0;
  native.request.mockClear();
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("f", () => ({ status: "online" }));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("Live keys", () => {
  it("requires source-backed permission before offering or entering Live keys", async () => {
    const { root, render } = setup();
    try {
      await render({ alternateScreen: true, liveKeysAllowed: false });
      expect(field(root, "Command draft")).toBeDefined();
      expect(field(root, "Live keys input")).toBeUndefined();
      expect(pressable(root, "Live keys")).toHaveLength(0);
      await render({ alternateScreen: true, liveKeysAllowed: true });
      expect(field(root, "Live keys input")).toBeDefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("swaps the command bar for a keystroke field and batches what is typed", async () => {
    const { root, onTerminalInput, render } = setup();
    try {
      await render();
      await act(async () => field(root, "Command draft")!.props.onChangeText("kept draft"));
      await act(async () => pressable(root, "Live keys")[0]!.props.onPress());
      expect(field(root, "Command draft")).toBeUndefined();
      const live = field(root, "Live keys input")!;
      expect(live.props.autoFocus).toBe(true);
      expect(live.props).toMatchObject({
        autoCorrect: false,
        spellCheck: false,
        autoComplete: "off",
        autoCapitalize: "none",
        keyboardType: "ascii-capable",
      });
      expect(pressable(root, "Live keys")[0]!.props.accessibilityState.checked).toBe(true);
      await act(async () => live.props.onChangeText("d"));
      await act(async () => live.props.onChangeText("dd"));
      expect(onTerminalInput).not.toHaveBeenCalled();
      await wait(LIVE_BATCH_MS);
      expect(onTerminalInput).toHaveBeenCalledExactlyOnceWith("dd");
      expect(native.request).not.toHaveBeenCalled();
      // Leaving Live keys returns to the command bar with its draft intact.
      await act(async () => pressable(root, "Live keys")[0]!.props.onPress());
      expect(field(root, "Live keys input")).toBeUndefined();
      expect(field(root, "Command draft")!.props.value).toBe("kept draft");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("says so when the connection stops before typed keys leave the phone", async () => {
    const { root, onTerminalInput, render } = setup();
    const toast = () => useConnectionsStore.getState().read("f").toast;
    try {
      await render({ alternateScreen: true });
      await act(async () => field(root, "Live keys input")!.props.onChangeText("d"));
      await act(async () =>
        useConnectionsStore.getState().patch("f", () => ({ status: "connecting" })),
      );
      expect(toast()).toBeFalsy();
      await wait(LIVE_BATCH_MS);
      expect(onTerminalInput).not.toHaveBeenCalled();
      expect(toast()).toContain("Not sent");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("sends DEL for Backspace on an empty field, once per press, and Return for Enter", async () => {
    const { root, onTerminalInput, render } = setup();
    try {
      await render({ alternateScreen: true });
      const live = () => field(root, "Live keys input")!;
      const backspace = () => live().props.onKeyPress({ nativeEvent: { key: "Backspace" } });
      await act(async () => backspace());
      await wait(LIVE_BATCH_MS);
      expect(onTerminalInput.mock.calls).toEqual([["\x7f"]]);
      // A deletion the text change already sent is not sent again by its key event.
      await act(async () => live().props.onChangeText("x"));
      await act(async () => live().props.onChangeText(""));
      await act(async () => backspace());
      // With text in the field, the key event comes first and the change does the deleting.
      await act(async () => live().props.onChangeText("y"));
      await act(async () => backspace());
      await act(async () => live().props.onChangeText(""));
      await act(async () => live().props.onSubmitEditing());
      await wait(LIVE_BATCH_MS);
      expect(onTerminalInput.mock.calls).toEqual([["\x7f"], ["x\x7fy\x7f\r"]]);
      expect(live().props.value).toBe("");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("sends a second quick Backspace after the one that emptied the field", async () => {
    const { root, onTerminalInput, render } = setup();
    try {
      await render({ alternateScreen: true });
      const live = () => field(root, "Live keys input")!;
      const backspace = () => live().props.onKeyPress({ nativeEvent: { key: "Backspace" } });
      // Change first, then its key event (the echo), then a second press.
      await act(async () => live().props.onChangeText("x"));
      await act(async () => live().props.onChangeText(""));
      await act(async () => backspace());
      await act(async () => backspace());
      // Key event first, as React Native usually sends it, then its change, then a second press.
      await act(async () => live().props.onChangeText("y"));
      await act(async () => backspace());
      await act(async () => live().props.onChangeText(""));
      await act(async () => backspace());
      await wait(LIVE_BATCH_MS);
      expect(onTerminalInput.mock.calls).toEqual([["x\x7f\x7fy\x7f\x7f"]]);
      // Two characters deleted one by one send exactly two DELs, in either event order.
      await act(async () => live().props.onChangeText("ab"));
      await act(async () => live().props.onChangeText("a"));
      await act(async () => backspace());
      await act(async () => live().props.onChangeText(""));
      await act(async () => backspace());
      await act(async () => live().props.onChangeText("cd"));
      await act(async () => backspace());
      await act(async () => live().props.onChangeText("c"));
      await act(async () => backspace());
      await act(async () => live().props.onChangeText(""));
      await wait(LIVE_BATCH_MS);
      expect(onTerminalInput.mock.calls.at(-1)).toEqual(["ab\x7f\x7fcd\x7f\x7f"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("clears its small buffer after a pause and keeps deleting what was already typed", async () => {
    const { root, onTerminalInput, render } = setup();
    try {
      await render({ alternateScreen: true });
      const live = () => field(root, "Live keys input")!;
      await act(async () => live().props.onChangeText("ab"));
      await wait(LIVE_IDLE_RESET_MS);
      expect(live().props.value).toBe("");
      await act(async () => live().props.onKeyPress({ nativeEvent: { key: "Backspace" } }));
      await act(async () => live().props.onChangeText("c"));
      await wait(LIVE_BATCH_MS);
      expect(onTerminalInput.mock.calls).toEqual([["ab"], ["\x7fc"]]);
      const long = "x".repeat(32);
      await act(async () => live().props.onChangeText(long));
      expect(live().props.value).toBe("");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps typed keys ahead of a quick key pressed before the batch window ends", async () => {
    const { root, render } = setup();
    try {
      await render({ alternateScreen: true });
      await act(async () => field(root, "Live keys input")!.props.onChangeText(":"));
      await act(async () => field(root, "Live keys input")!.props.onChangeText(":q"));
      await act(async () => pressable(root, "Escape")[0]!.props.onPress());
      await act(async () => field(root, "Live keys input")!.props.onChangeText(":qi"));
      await act(async () => pressable(root, "Send Enter")[0]!.props.onPress());
      await wait(LIVE_BATCH_MS);
      expect(native.log).toEqual([
        ":q",
        expect.objectContaining({ type: "input.key", key: "esc" }),
        "i",
        expect.objectContaining({ type: "input.key", key: "enter" }),
      ]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("sends Live keys still in the batch window before a command sent right after", async () => {
    const { root, render } = setup();
    const onSubmitLine = vi.fn(async (line: string) => {
      native.log.push(`line:${line}`);
      return true as const;
    });
    try {
      await render({ onSubmitLine });
      await act(async () => field(root, "Command draft")!.props.onChangeText("ls"));
      await act(async () => pressable(root, "Live keys")[0]!.props.onPress());
      await act(async () => field(root, "Live keys input")!.props.onChangeText("x"));
      await act(async () => pressable(root, "Live keys")[0]!.props.onPress());
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      await wait(LIVE_BATCH_MS);
      expect(native.log).toEqual(["x", "line:ls"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("follows the host's full-screen report until the user picks a mode", async () => {
    const { root, render } = setup();
    const live = () => field(root, "Live keys input");
    try {
      await render({ alternateScreen: false });
      expect(live()).toBeUndefined();
      await render({ alternateScreen: true });
      expect(live()).toBeDefined();
      // Opened by the host without the keyboard up: do not raise it over vim.
      expect(live()!.props.autoFocus).toBe(false);
      await act(async () => pressable(root, "Live keys")[0]!.props.onPress());
      expect(live()).toBeUndefined();
      await render({ alternateScreen: true });
      expect(live()).toBeUndefined();
      await render({ alternateScreen: undefined });
      expect(live()).toBeUndefined();
      await render({ alternateScreen: false });
      expect(live()).toBeUndefined();
      // Typing `less` in the command bar keeps the keyboard when the pager takes over.
      await act(async () => field(root, "Command draft")!.props.onFocus());
      await render({ alternateScreen: true });
      expect(live()!.props.autoFocus).toBe(true);
      await render({ alternateScreen: false });
      expect(live()).toBeUndefined();
      expect(native.request).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("applies a full-screen change reported while Reading once the terminal returns", async () => {
    const { root, render } = setup();
    const live = () => field(root, "Live keys input");
    try {
      await render({ alternateScreen: true });
      expect(live()).toBeDefined();
      // Reading takes exact terminal input away; vim exits on the computer meanwhile.
      await render({
        alternateScreen: false,
        terminalControls: undefined,
        onTerminalInput: undefined,
      });
      await render({ alternateScreen: false });
      expect(live()).toBeUndefined();
      await render({
        alternateScreen: true,
        terminalControls: undefined,
        onTerminalInput: undefined,
      });
      await render({ alternateScreen: true });
      expect(live()).toBeDefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("is not offered without exact terminal input", async () => {
    const { root, render } = setup();
    try {
      await render({
        terminalControls: undefined,
        onTerminalInput: undefined,
        alternateScreen: true,
      });
      expect(pressable(root, "Live keys")).toHaveLength(0);
      expect(field(root, "Live keys input")).toBeUndefined();
      expect(field(root, "Command draft")).toBeDefined();
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("reply chips", () => {
  it("send y and n as single keys and leave Return to its own chip", async () => {
    const { root, onTerminalInput, render } = setup();
    const onSubmitLine = vi.fn(async () => true as const);
    try {
      await render({ showChips: true, onSubmitLine });
      await act(async () => pressable(root, "Send y")[0]!.props.onPress());
      await act(async () => pressable(root, "Send n")[0]!.props.onPress());
      expect(onTerminalInput.mock.calls).toEqual([["y"], ["n"]]);
      expect(onSubmitLine).not.toHaveBeenCalled();
      expect(native.request).not.toHaveBeenCalled();
      await act(async () => pressable(root, "Enter")[0]!.props.onPress());
      expect(native.request).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "input.key", key: "enter" }),
      );
      expect(useConnectionsStore.getState().read("f").history).toEqual([]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("send a single key on hosts without exact terminal input", async () => {
    const { root, render } = setup();
    try {
      await render({ showChips: true, terminalControls: undefined, onTerminalInput: undefined });
      await act(async () => pressable(root, "Send y")[0]!.props.onPress());
      expect(native.request).toHaveBeenCalledExactlyOnceWith({
        type: "input.text",
        reqId: "r1",
        sessionId: "tmux:a",
        text: "y",
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("Secret input", () => {
  it("is offered at a password prompt, sends once and never reaches history", async () => {
    const { root, render } = setup();
    const onSubmitLine = vi.fn(async () => true as const);
    try {
      await render({ onSubmitLine, secretPrompt: true });
      await act(async () => field(root, "Command draft")!.props.onChangeText("kept draft"));
      await act(async () => pressable(root, "Type password securely")[0]!.props.onPress());
      expect(field(root, "Command draft")).toBeUndefined();
      const secret = field(root, "Secret input")!;
      expect(secret.props).toMatchObject({
        secureTextEntry: true,
        autoFocus: true,
        autoCorrect: false,
        spellCheck: false,
        autoComplete: "off",
      });
      expect(secret.props.multiline).toBeFalsy();
      expect(pressable(root, "Type password securely")).toHaveLength(0);
      await act(async () => secret.props.onChangeText("hunter2 x"));
      await act(async () => pressable(root, "Send secret")[0]!.props.onPress());
      // Marked secret, so nothing downstream keeps its text, such as to match it in the chat.
      expect(onSubmitLine).toHaveBeenCalledExactlyOnceWith("hunter2 x", "r1", {
        secret: true,
        onLateOutcome: expect.any(Function),
      });
      expect(useConnectionsStore.getState().read("f").history).toEqual([]);
      // Back to the command bar, draft intact, and history browsing never shows the password.
      expect(field(root, "Secret input")).toBeUndefined();
      expect(field(root, "Command draft")!.props.value).toBe("kept draft");
      await act(async () => pressable(root, "Previous command")[0]!.props.onPress());
      expect(field(root, "Command draft")!.props.value).toBe("kept draft");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("opens from the keys row and forgets an unsent password on cancel", async () => {
    const { root, render } = setup();
    const onSubmitLine = vi.fn(async () => true as const);
    try {
      await render({ onSubmitLine, alternateScreen: true });
      expect(pressable(root, "Type password securely")).toHaveLength(0);
      await act(async () => pressable(root, "Secret input")[0]!.props.onPress());
      await act(async () => field(root, "Secret input")!.props.onChangeText("half typed"));
      // A full-screen program ending must not take the password field away.
      await render({ onSubmitLine, alternateScreen: false });
      expect(field(root, "Secret input")!.props.value).toBe("half typed");
      await act(async () => pressable(root, "Cancel secret input")[0]!.props.onPress());
      expect(field(root, "Secret input")).toBeUndefined();
      // The program has ended, so it returns to the command bar, not to Live keys at a shell.
      expect(field(root, "Command draft")).toBeDefined();
      await act(async () => pressable(root, "Secret input")[0]!.props.onPress());
      expect(field(root, "Secret input")!.props.value).toBe("");
      expect(onSubmitLine).not.toHaveBeenCalled();
      expect(native.request).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps no trace of a password that was not sent once it is changed", async () => {
    const { root, render } = setup();
    const onSubmitLine = vi.fn(
      async (_line: string, _reqId: string, _options?: SubmitOptions) => "not-sent" as const,
    );
    let id = 0;
    native.newReqId.mockImplementation(() => `s${++id}`);
    try {
      await render({ onSubmitLine, secretPrompt: true });
      await act(async () => pressable(root, "Type password securely")[0]!.props.onPress());
      const type = (value: string) =>
        act(async () => field(root, "Secret input")!.props.onChangeText(value));
      const send = () => act(async () => pressable(root, "Send secret")[0]!.props.onPress());
      await type("hunter2");
      await send();
      await send();
      await type("");
      await type("hunter2");
      await send();
      // The same request while untouched; after a change nothing of the first try is left.
      expect(onSubmitLine.mock.calls.map(([, reqId]) => reqId)).toEqual(["s1", "s1", "s2"]);
    } finally {
      native.newReqId.mockImplementation(() => "r1");
      await act(async () => root.unmount());
    }
  });

  it("doesn't look busy with a line still being sent when it opens", async () => {
    const { root, render } = setup();
    let sent!: (value: true) => void;
    const onSubmitLine = vi.fn(
      () =>
        new Promise<true>((resolve) => {
          sent = resolve;
        }),
    );
    try {
      await render({ onSubmitLine, secretPrompt: true });
      await act(async () => field(root, "Command draft")!.props.onChangeText("ls"));
      await act(async () => {
        void pressable(root, "Send")[0]!.props.onPress();
      });
      expect(pressable(root, "Send")[0]!.props.accessibilityState.busy).toBe(true);
      await act(async () => pressable(root, "Type password securely")[0]!.props.onPress());
      expect(pressable(root, "Send secret")[0]!.props.accessibilityState).toEqual({
        disabled: true,
        busy: false,
      });
      await act(async () => sent(true));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("never takes a password for a retry of the same words sent as a line", async () => {
    const { root, render } = setup();
    const onSubmitLine = vi.fn(
      async (_line: string, _reqId: string, _options?: SubmitOptions) => "not-sent" as const,
    );
    let id = 0;
    native.newReqId.mockImplementation(() => `s${++id}`);
    try {
      await render({ onSubmitLine, secretPrompt: true });
      await act(async () => field(root, "Command draft")!.props.onChangeText("hunter2"));
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      await act(async () => pressable(root, "Type password securely")[0]!.props.onPress());
      await act(async () => field(root, "Secret input")!.props.onChangeText("hunter2"));
      await act(async () => pressable(root, "Send secret")[0]!.props.onPress());
      expect(onSubmitLine.mock.calls.map(([, reqId]) => reqId)).toEqual(["s1", "s2"]);
    } finally {
      native.newReqId.mockImplementation(() => "r1");
      await act(async () => root.unmount());
    }
  });
});

describe("send outcomes", () => {
  it("says why the computer refused a line, and keeps the draft", async () => {
    const { root, render } = setup();
    native.request.mockImplementationOnce(async (message: { reqId: string }) => ({
      type: "ack",
      reqId: message.reqId,
      ok: false,
      error: "session-gone",
    }));
    try {
      await render({ terminalControls: undefined, onTerminalInput: undefined });
      await act(async () => field(root, "Command draft")!.props.onChangeText("ls"));
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      expect(useConnectionsStore.getState().read("f").toast).toBe(
        "This session has ended on your computer.",
      );
      expect(field(root, "Command draft")!.props.value).toBe("ls");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("leaves an unknown outcome to Chat's receipt, keeps the draft and retries with the same ID", async () => {
    const { root, render } = setup();
    const onSubmitLine = vi.fn(async () => "delivery-unknown" as const);
    try {
      await render({ onSubmitLine, receipts: true, agent: { kind: "claude" } });
      await act(async () => field(root, "Command draft")!.props.onChangeText("hello"));
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      expect(useConnectionsStore.getState().read("f").toast).toBeFalsy();
      expect(field(root, "Command draft")!.props.value).toBe("hello");
      native.newReqId.mockReturnValueOnce("r2");
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      expect(onSubmitLine.mock.calls).toEqual([
        ["hello", "r1", { onLateOutcome: expect.any(Function) }],
        ["hello", "r1", { onLateOutcome: expect.any(Function) }],
      ]);
      // Without receipts, Terminal still says it with a toast.
      await render({ onSubmitLine, receipts: false, agent: { kind: "claude" } });
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      expect(useConnectionsStore.getState().read("f").toast).toContain("Delivery unconfirmed");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("a send that arrives after it was given up on", () => {
  const setupLate = () => {
    let arrive = () => {};
    const onSubmitLine = vi.fn(async (_line: string, _reqId: string, options?: SubmitOptions) => {
      arrive = () => options?.onLateOutcome?.(true);
      return "delivery-unknown" as const;
    });
    return { ...setup(), onSubmitLine, arrive: () => act(async () => arrive()) };
  };

  it("runs the same command again when it is typed again, and leaves the new one alone", async () => {
    const { root, render, onSubmitLine, arrive } = setupLate();
    const type = (text: string) =>
      act(async () => field(root, "Command draft")!.props.onChangeText(text));
    try {
      await render({ onSubmitLine });
      await type("git status");
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      const late = arrive;
      // It ran, as the terminal shows: cleared by hand, then wanted once more.
      await type("");
      await type("git status");
      await late();
      expect(field(root, "Command draft")!.props.value).toBe("git status");
      native.newReqId.mockReset().mockReturnValue("next");
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      expect(onSubmitLine).toHaveBeenCalledTimes(2);
      expect(onSubmitLine.mock.calls[1]!.slice(0, 2)).toEqual(["git status", "next"]);
    } finally {
      native.newReqId.mockReset().mockReturnValue("r1");
      await act(async () => root.unmount());
    }
  });

  it("tries again as a new request once the computer refused it late", async () => {
    const { root, render } = setup();
    let refuse = () => {};
    const onSubmitLine = vi.fn(async (_line: string, _id: string, options?: SubmitOptions) => {
      refuse = () => options?.onLateOutcome?.(false);
      return "delivery-unknown" as const;
    });
    try {
      await render({ onSubmitLine });
      await act(async () => field(root, "Command draft")!.props.onChangeText("make"));
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      await act(async () => refuse());
      expect(field(root, "Command draft")!.props.value).toBe("make");
      native.newReqId.mockReset().mockReturnValue("next");
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      expect(onSubmitLine.mock.calls.at(-1)![1]).toBe("next");
    } finally {
      native.newReqId.mockReset().mockReturnValue("r1");
      await act(async () => root.unmount());
    }
  });

  it("clears the draft, so it isn't sent a second time, and remembers it", async () => {
    const { root, render, onSubmitLine, arrive } = setupLate();
    try {
      await render({ onSubmitLine });
      await act(async () => field(root, "Command draft")!.props.onChangeText("make deploy"));
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      expect(field(root, "Command draft")!.props.value).toBe("make deploy");
      expect(useConnectionsStore.getState().read("f").history).toEqual([]);
      await arrive();
      expect(field(root, "Command draft")!.props.value).toBe("");
      expect(useConnectionsStore.getState().read("f").history).toEqual(["make deploy"]);
      expect(useConnectionsStore.getState().read("f").toast).toBe("Delivered after all.");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps what was typed since, and closes a password that arrived", async () => {
    const { root, render, onSubmitLine, arrive } = setupLate();
    try {
      await render({ onSubmitLine, secretPrompt: true });
      await act(async () => field(root, "Command draft")!.props.onChangeText("one"));
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      await act(async () => field(root, "Command draft")!.props.onChangeText("one more"));
      await arrive();
      expect(field(root, "Command draft")!.props.value).toBe("one more");
      await act(async () => pressable(root, "Type password securely")[0]!.props.onPress());
      await act(async () => field(root, "Secret input")!.props.onChangeText("fixture"));
      await act(async () => pressable(root, "Send secret")[0]!.props.onPress());
      expect(field(root, "Secret input")).toBeDefined();
      await arrive();
      expect(field(root, "Secret input")).toBeUndefined();
      expect(useConnectionsStore.getState().read("f").history).toEqual(["one"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps the screen private for a password that lands after the field moved on", async () => {
    const { root, render, onSubmitLine, arrive } = setupLate();
    const onSecretSent = vi.fn();
    try {
      await render({ onSubmitLine, secretPrompt: true, onSecretSent });
      await act(async () => pressable(root, "Type password securely")[0]!.props.onPress());
      await act(async () => field(root, "Secret input")!.props.onChangeText("fixture"));
      await act(async () => pressable(root, "Send secret")[0]!.props.onPress());
      await act(async () => field(root, "Secret input")!.props.onChangeText("fixture two"));
      onSecretSent.mockClear();
      await arrive();
      expect(onSecretSent).toHaveBeenCalledOnce();
      // What is being typed now is another password: it stays, in its own field.
      expect(field(root, "Secret input")!.props.value).toBe("fixture two");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("remembers a command that lands after another was sent", async () => {
    const { root, render, onSubmitLine, arrive } = setupLate();
    try {
      await render({ onSubmitLine });
      await act(async () => field(root, "Command draft")!.props.onChangeText("one"));
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      const first = onSubmitLine.mock.calls[0]![2]!;
      native.newReqId.mockReset().mockReturnValue("next");
      await act(async () => field(root, "Command draft")!.props.onChangeText("two"));
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      await act(async () => first.onLateOutcome?.(true));
      expect(useConnectionsStore.getState().read("f").history).toEqual(["one"]);
      expect(field(root, "Command draft")!.props.value).toBe("two");
      await arrive();
      expect(field(root, "Command draft")!.props.value).toBe("");
    } finally {
      native.newReqId.mockReset().mockReturnValue("r1");
      await act(async () => root.unmount());
    }
  });
});

describe("a draft left behind", () => {
  const type = (root: Root, text: string) =>
    act(async () => field(root, "Command draft")!.props.onChangeText(text));
  const leave = (root: Root) => act(async () => root.unmount());

  it("is still there on coming back, for its own session only", async () => {
    const a = setup();
    await a.render();
    await type(a.root, "half a tho");
    await leave(a.root);
    const b = setup();
    await b.render({ sessionId: "tmux:b" });
    expect(field(b.root, "Command draft")!.props.value).toBe("");
    await leave(b.root);
    const again = setup();
    await again.render();
    expect(field(again.root, "Command draft")!.props.value).toBe("half a tho");
    await type(again.root, "");
    await leave(again.root);
    expect(useDrafts.getState().entries).toEqual({});
  });

  it("must not run twice when it was sent, left unconfirmed, and sent again", async () => {
    const onSubmitLine = vi.fn(async () => "delivery-unknown" as const);
    const a = setup();
    await a.render({ onSubmitLine });
    await type(a.root, "make deploy");
    await act(async () => pressable(a.root, "Send")[0]!.props.onPress());
    await leave(a.root);
    native.newReqId.mockReset().mockReturnValue("next");
    try {
      const b = setup();
      await b.render({ onSubmitLine });
      await act(async () => pressable(b.root, "Send")[0]!.props.onPress());
      const ids = () => (onSubmitLine.mock.calls as unknown[][]).map((call) => call[1]);
      expect(ids()).toEqual(["r1", "r1"]);
      // Changed and typed again, it is a new line to run.
      await type(b.root, "make");
      await type(b.root, "make deploy");
      await act(async () => pressable(b.root, "Send")[0]!.props.onPress());
      expect(ids()).toEqual(["r1", "r1", "next"]);
      await leave(b.root);
    } finally {
      native.newReqId.mockReset().mockReturnValue("r1");
    }
  });

  it("goes from the screen opened since, once the computer says it arrived", async () => {
    let arrive: (accepted: boolean) => void = () => {};
    const onSubmitLine = vi.fn(async (_line: string, _id: string, options?: SubmitOptions) => {
      arrive = (accepted) => options?.onLateOutcome?.(accepted);
      return "delivery-unknown" as const;
    });
    const a = setup();
    await a.render({ onSubmitLine });
    await type(a.root, "make deploy");
    await act(async () => pressable(a.root, "Send")[0]!.props.onPress());
    await leave(a.root);
    const b = setup();
    await b.render({ onSubmitLine });
    expect(field(b.root, "Command draft")!.props.value).toBe("make deploy");
    await act(async () => arrive(true));
    expect(field(b.root, "Command draft")!.props.value).toBe("");
    await leave(b.root);
  });

  it("must not keep a password", async () => {
    const a = setup();
    await a.render({ secretPrompt: true });
    await act(async () => pressable(a.root, "Type password securely")[0]!.props.onPress());
    await act(async () => field(a.root, "Secret input")!.props.onChangeText("hunter2"));
    await leave(a.root);
    expect(JSON.stringify(useDrafts.getState().entries)).not.toContain("hunter2");
  });
});

describe("waiting for you", () => {
  it("holds the draft field, the keys row, paste and Send until answered in the terminal", async () => {
    const { root, render } = setup();
    const onSubmitLine = vi.fn(async () => true as const);
    try {
      await render({ onSubmitLine, agent: { kind: "claude" } });
      await act(async () => field(root, "Command draft")!.props.onChangeText("draft"));
      await render({
        onSubmitLine,
        agent: { kind: "claude" },
        holdReason: "Answer the question above",
      });
      const draft = field(root, "Command draft")!;
      expect(draft.props.editable).toBe(false);
      expect(draft.props.placeholder).toBe("Answer the question above");
      expect(draft.props.value).toBe("draft");
      expect(pressable(root, "Send")[0]!.props.disabled).toBe(true);
      await act(async () => pressable(root, "Send")[0]!.props.onPress());
      expect(onSubmitLine).not.toHaveBeenCalled();
      expect(pressable(root, "Escape")[0]!.props.disabled).toBe(true);
      expect(pressable(root, "Arrow down")[0]!.props.disabled).toBe(true);
      // Released once the agent stops waiting.
      await render({ onSubmitLine, agent: { kind: "claude" }, holdReason: null });
      expect(field(root, "Command draft")!.props.editable).toBe(true);
      expect(field(root, "Command draft")!.props.placeholder).toBe("Message Claude…");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("input from Chat", () => {
  it("never types a draft by Tab completion, which can't name the conversation on screen", async () => {
    const { root, render } = setup();
    // The computer answers slowly, as when input waits behind earlier input in its queue.
    native.request.mockImplementationOnce((message: { reqId: string }) => {
      native.log.push(message);
      return new Promise(() => {});
    });
    try {
      await render({
        terminalControls: undefined,
        onTerminalInput: undefined,
        onSubmitLine: vi.fn(async () => true as const),
        agent: { kind: "claude" },
        receipts: true,
        chatInput: true,
        alternateScreen: true,
        liveKeysAllowed: true,
      });
      await act(async () => field(root, "Command draft")!.props.onChangeText("fix the bu"));
      await act(async () => pressable(root, "Tab")[0]!.props.onPress());
      // Only the Tab key itself goes, never the draft as unchecked text.
      expect(native.log).toEqual([expect.objectContaining({ type: "input.key", key: "tab" })]);
      expect(field(root, "Command draft")!.props.value).toBe("fix the bu");
      // Live keys would type each key unchecked too: not offered in Chat.
      expect(pressable(root, "Live keys")).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("Secret input outside the bar", () => {
  it("says when Secret input opens, closes and sends, so the screen above can stay private", async () => {
    const { root, render } = setup();
    const onSecretChange = vi.fn();
    const onSecretSent = vi.fn();
    try {
      await render({
        onSubmitLine: vi.fn(async () => true as const),
        secretPrompt: true,
        onSecretChange,
        onSecretSent,
      });
      expect(onSecretChange).toHaveBeenLastCalledWith(false);
      await act(async () => pressable(root, "Type password securely")[0]!.props.onPress());
      expect(onSecretChange).toHaveBeenLastCalledWith(true);
      await act(async () => field(root, "Secret input")!.props.onChangeText("hunter2"));
      await act(async () => pressable(root, "Send secret")[0]!.props.onPress());
      expect(onSecretSent).toHaveBeenCalled();
      expect(onSecretChange).toHaveBeenLastCalledWith(false);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("keys row beside the waiting card", () => {
  it("is hidden while Chat's waiting card offers Esc and the terminal itself", async () => {
    const { root, render } = setup();
    try {
      await render({ agent: { kind: "claude" }, holdReason: "Answer the question above" });
      expect(pressable(root, "Escape")).toHaveLength(1);
      await render({
        agent: { kind: "claude" },
        holdReason: "Answer the question above",
        hideKeys: true,
      });
      expect(pressable(root, "Escape")).toHaveLength(0);
      expect(pressable(root, "Arrow down")).toHaveLength(0);
      expect(field(root, "Command draft")!.props.placeholder).toBe("Answer the question above");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("held composer placeholder", () => {
  it("stays on one line, so a long reason ends in an ellipsis instead of wrapping", async () => {
    const { root, render } = setup();
    try {
      await render({ agent: { kind: "claude" } });
      expect(field(root, "Command draft")!.props.multiline).toBe(true);
      await render({ agent: { kind: "claude" }, holdReason: "Opening Claude’s chat…" });
      const draft = field(root, "Command draft")!;
      expect(draft.props.multiline).toBe(false);
      expect(draft.props.numberOfLines).toBe(1);
      expect(draft.props.placeholder).toBe("Opening Claude’s chat…");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
