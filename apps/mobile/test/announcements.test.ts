import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationRow } from "../src/conversation/conversation-rows";

const native = vi.hoisted(() => ({ said: [] as string[], os: "ios" }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItemSync: () => undefined },
}));
vi.mock("react-native", () => ({
  useWindowDimensions: () => ({ width: 400, height: 800, scale: 2, fontScale: 1 }),
  Platform: {
    get OS() {
      return native.os;
    },
  },
  AccessibilityInfo: {
    announceForAccessibilityWithOptions: (text: string) => native.said.push(text),
    addEventListener: () => ({ remove() {} }),
    isScreenReaderEnabled: async () => false,
  },
  Pressable: "Pressable",
  View: "View",
  Text: "Text",
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));

const { Toast } = await import("../src/ui/Toast");
const { LiveText } = await import("../src/ui/LiveText");
const { useReplyAnnouncement } = await import("../src/conversation/useReplyAnnouncement");

const row = (kind: string, key: string, text = "") =>
  ({ kind, key, entry: { id: key, text } }) as unknown as ConversationRow;
const Replies = (props: { rows: ConversationRow[]; working: boolean; away?: boolean }) => {
  useReplyAnnouncement(
    props.rows,
    { working: props.working, idle: !props.working, away: props.away ?? false },
    "Claude",
  );
  return null;
};

beforeEach(() => {
  native.said = [];
  native.os = "ios";
});

describe("announcements", () => {
  it("says a toast on iOS, and leaves it to the live region on Android", async () => {
    for (const os of ["ios", "android"]) {
      native.os = os;
      const root = createRoot();
      await act(async () => root.render(createElement(Toast, { text: "Not sent", onDone() {} })));
      await act(async () => root.unmount());
    }
    expect(native.said).toEqual(["Not sent"]);
  });

  it("says a status when it appears and when it changes, not when it is drawn again", async () => {
    const root = createRoot();
    for (const status of ["Copied", "Copied", "Could not copy"])
      await act(async () => root.render(createElement(LiveText, null, status)));
    expect(native.said).toEqual(["Copied", "Could not copy"]);
    // Android reads the live region itself.
    const text = root.container.queryAll((node) => node.type === "Text")[0]!;
    expect(text.props.accessibilityLiveRegion).toBe("polite");
    await act(async () => root.unmount());
  });

  it("only says that there is a reply to an owner reading further up", async () => {
    const root = createRoot();
    const old = [row("assistant", "a1", "Old answer")];
    const show = (working: boolean, rows: ConversationRow[]) =>
      act(async () => root.render(createElement(Replies, { working, rows, away: true })));
    await show(false, old);
    await show(true, old);
    await show(false, [row("assistant", "a2", "A long new answer"), ...old]);
    expect(native.said).toEqual(["Claude replied, further down"]);
    await act(async () => root.unmount());
  });

  it("says the reply once, when the turn is over and its record is here", async () => {
    const root = createRoot();
    const show = (working: boolean, rows: ConversationRow[]) =>
      act(async () => root.render(createElement(Replies, { working, rows })));
    const old = [row("assistant", "a1", "Old answer")];
    await show(false, old);
    expect(native.said).toEqual([]);
    await show(true, old);
    const looking = [row("assistant", "a2", "Looking"), row("user", "u2", "Fix it"), ...old];
    await show(true, looking);
    // Idle on screen before the closing reply is recorded: nothing older is read as the answer.
    await show(false, [row("work", "w2"), ...looking]);
    expect(native.said).toEqual([]);
    const done = [
      row("notice", "n2", "Worked for 9s"),
      row("assistant", "a3", "**Done**, in `x.ts`"),
      row("work", "w2"),
      ...looking,
    ];
    await show(false, done);
    await show(false, [...done]);
    expect(native.said).toEqual(["Claude replied: Done, in x.ts"]);
    await act(async () => root.unmount());
  });

  it("says a reply that had already begun when Chat was opened", async () => {
    const root = createRoot();
    const show = (working: boolean, text: string) =>
      act(async () =>
        root.render(
          createElement(Replies, {
            working,
            rows: [row("assistant", "a2", text), row("user", "u2", "Fix it")],
          }),
        ),
      );
    await show(true, "Fix");
    await show(true, "Fixed the");
    await show(false, "Fixed the test");
    expect(native.said).toEqual(["Claude replied: Fixed the test"]);
    await act(async () => root.unmount());
  });

  it("does not repeat an old answer while the whole new turn is still to be recorded", async () => {
    const root = createRoot();
    const rows = [row("assistant", "a1", "Old answer")];
    for (const working of [true, false])
      await act(async () => root.render(createElement(Replies, { working, rows })));
    expect(native.said).toEqual([]);
    await act(async () => root.unmount());
  });
});
