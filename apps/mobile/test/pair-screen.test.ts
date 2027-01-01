import {
  encodeQr,
  fingerprint,
  generateIdentity,
  randomBytes,
  toBase64Url,
} from "@shellbell/protocol";
import { act, createElement, type Ref } from "react";
import { createRoot } from "test-renderer";
import { beforeEach, expect, it, vi } from "vitest";
import PairScreen from "../app/pair";
import { hasAcceptedRelay } from "../src/store/consent";
import { consentStorage, resetConsentStorage } from "./helpers/consent-storage";

vi.mock("expo-sqlite/kv-store", async () => ({
  default: (await import("./helpers/consent-storage")).consentStorage,
}));

import { PairingError, type PairingResult, type runPairing } from "../src/net/pairing";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal("__DEV__", false);
const flow = vi.hoisted(() => ({
  pause: vi.fn().mockResolvedValue(undefined),
  run: vi.fn(),
  add: vi.fn(),
  save: vi.fn(),
  replace: vi.fn(),
  haptic: vi.fn(),
  alert: vi.fn(),
  permission: { granted: true, canAskAgain: true },
  unreadable: false,
  refresh: vi.fn().mockResolvedValue(undefined),
  identity: vi.fn(),
  parse: vi.fn(),
  clipboard: vi.fn(async () => ""),
}));
vi.mock("expo-clipboard", () => ({ getStringAsync: flow.clipboard }));
vi.mock("expo-camera", async () => {
  const { createElement, useImperativeHandle } = await import("react");
  return {
    CameraView: ({ ref, ...props }: { ref?: Ref<unknown> }) => {
      useImperativeHandle(ref, () => ({ pausePreview: flow.pause }));
      return createElement("CameraView", props);
    },
    useCameraPermissions: () => [flow.permission, vi.fn(), flow.refresh],
  };
});
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "1.1.0" } } }));
vi.mock("expo-device", () => ({
  deviceName: "Demo phone",
  brand: "Google",
  deviceType: 1,
  DeviceType: { TABLET: 2 },
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: flow.haptic,
  selectionAsync: flow.haptic,
  NotificationFeedbackType: { Success: "success" },
}));
vi.mock("expo-router", () => ({ useRouter: () => ({ replace: flow.replace }) }));
const spoken = vi.hoisted(() => ({ os: "android", said: [] as string[] }));
vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  useWindowDimensions: () => ({ width: 1280, height: 800 }),
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  ActivityIndicator: "ActivityIndicator",
  Alert: { alert: flow.alert },
  Platform: {
    get OS() {
      return spoken.os;
    },
  },
  AccessibilityInfo: {
    announceForAccessibilityWithOptions: (text: string) => spoken.said.push(text),
  },
  Linking: {},
  AppState: { addEventListener: () => ({ remove: vi.fn() }) },
}));
vi.mock("../src/identity/keys", () => ({
  loadOrCreateIdentity: flow.identity,
  savePairSecret: flow.save,
}));
vi.mock("../src/net/pairing", async (original) => {
  const actual = await original<typeof import("../src/net/pairing")>();
  flow.parse.mockImplementation(actual.parsePairingQr);
  return { ...actual, runPairing: flow.run, parsePairingQr: flow.parse };
});
vi.mock("../src/notifications", () => ({
  notificationsAllowed: vi.fn(async () => false),
  registerPushTokenWhenConnected: vi.fn(),
  requestPermissionOnce: vi.fn(),
}));
vi.mock("../src/store/computers", () => {
  const state = {
    add: flow.add,
    computers: [{ fp: "already-paired-other-computer" }],
    known: (): { fp: string }[] => {
      if (flow.unreadable) throw new Error("Saved computers can't be read right now. Try again.");
      return state.computers;
    },
  };
  return {
    useComputersStore: Object.assign(
      (selector: (value: typeof state) => unknown) => selector(state),
      { getState: () => state },
    ),
  };
});

beforeEach(() => {
  resetConsentStorage();
  vi.clearAllMocks();
  flow.save.mockResolvedValue(undefined);
  flow.identity.mockResolvedValue({ identity: {}, fp: "phone" });
  flow.parse.mockClear();
  flow.haptic.mockResolvedValue(undefined);
  flow.clipboard.mockResolvedValue("");
  flow.permission = { granted: true, canAskAgain: true };
  flow.run.mockImplementation(
    (options: Parameters<typeof runPairing>[0]) =>
      new Promise((_resolve, reject) => {
        // As the real one: a request the computer was asked to approve has been sent.
        let sent = false;
        const report = options.onProgress;
        options.onProgress = (progress) => {
          sent ||= progress === "awaiting-approval";
          report?.(progress);
        };
        options.signal?.addEventListener(
          "abort",
          () => reject(new PairingError("cancelled", sent)),
          { once: true },
        );
      }),
  );
});

function qr(relay = "wss://relay.shellbell.dev") {
  const computer = generateIdentity();
  const fp = fingerprint(computer.ed25519.pub);
  return {
    fp,
    data: encodeQr({
      v: 1,
      r: relay,
      c: fp,
      e: toBase64Url(computer.ed25519.pub),
      n: "Demo Computer",
      p: toBase64Url(randomBytes(16)),
      g: toBase64Url(randomBytes(16)),
    }),
  };
}
function text(root: ReturnType<typeof createRoot>) {
  return root.container
    .queryAll((node) => node.type === "Text")
    .map((node) => [node.props.children].flat().join(""))
    .join(" ");
}
function button(root: ReturnType<typeof createRoot>, label: string) {
  const found = root.container
    .queryAll((node) => node.type === "Pressable")
    .find((node) => node.props.children.props.children === label);
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}
async function scan(root: ReturnType<typeof createRoot>, data: string) {
  await act(async () =>
    root.container
      .queryAll((node) => node.type === "CameraView")[0]!
      .props.onBarcodeScanned({ data }),
  );
}

function camera(root: ReturnType<typeof createRoot>) {
  return root.container.queryAll((node) => node.type === "CameraView")[0];
}
async function press(root: ReturnType<typeof createRoot>, label: string) {
  await act(async () => {
    button(root, label).props.onPress();
  });
}
async function render() {
  const root = createRoot();
  await act(async () => root.render(createElement(PairScreen)));
  return root;
}
const paired = (fp: string) =>
  ({
    computerFp: fp,
    computerName: "Demo Computer",
    accent: "emerald",
    relayUrl: "wss://relay.shellbell.dev",
    secret: {},
  }) as PairingResult;

it("pairs from a pasted code when the camera is refused, as from a scanned one", async () => {
  flow.permission = { granted: false, canAskAgain: false };
  const code = qr();
  flow.run.mockResolvedValue(paired(code.fp));
  const root = await render();
  try {
    expect(camera(root)).toBeUndefined();
    expect(flow.clipboard).not.toHaveBeenCalled();
    // Nothing useful copied yet: said so, and the button stays.
    flow.clipboard.mockResolvedValue("https://example.com/not-a-code");
    await press(root, "Paste code instead");
    expect(text(root)).toContain("The clipboard doesn't hold a Shellbell pairing code");
    spoken.said = [];
    await press(root, "Paste code instead");
    expect(flow.clipboard).toHaveBeenCalledTimes(2);
    // Said again though the words on screen are the same, and on Android too.
    expect(spoken.said).toEqual([
      "The clipboard doesn't hold a Shellbell pairing code. Copy the code on your computer, then paste again.",
    ]);
    // As a terminal 40 columns wide hands it over: wrapped, and indented.
    const wrapped = code.data.replace(/(.{40})/g, "$1\n  ");
    flow.clipboard.mockResolvedValue(`  ${wrapped}\n`);
    await press(root, "Paste code instead");
    expect(text(root)).toContain("Demo Computer");
    // Nothing but the owner says where a pasted code came from.
    expect(text(root)).toContain("You pasted this code");
    // The card came up without a camera to point: TalkBack is told which computer, and the warning.
    expect(spoken.said.at(-1)).toMatch(
      /^Code read for Demo Computer\. Fingerprint .*You pasted this code/,
    );
    expect(text(root)).not.toContain("The clipboard doesn't hold");
    expect(flow.run).not.toHaveBeenCalled();
    await press(root, "Pair computer");
    expect(flow.run.mock.calls[0]![0].qr.c).toBe(code.fp);
    expect(flow.replace).toHaveBeenCalledWith(`/c/${code.fp}`);
  } finally {
    await act(async () => root.unmount());
  }
});

it("offers a paste beside the camera, and wherever the next step would be the camera", async () => {
  const root = await render();
  try {
    expect(camera(root)).toBeDefined();
    const old = JSON.parse(qr().data) as Record<string, unknown>;
    flow.clipboard.mockResolvedValue(
      JSON.stringify({ ...old, x: Math.floor(Date.now() / 1000) - 3600 }),
    );
    await press(root, "Paste code instead");
    expect(text(root)).toContain("This code is no longer active");
    // A phone that can't scan isn't sent back to the camera for the new code.
    const code = qr();
    flow.clipboard.mockResolvedValue(code.data);
    await press(root, "Paste code instead");
    expect(text(root)).toContain("Pair computer");
    // The camera's frames are ignored from here, as after a scan.
    expect(camera(root)).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("lets the camera's code stand when it is read while the clipboard is still being fetched", async () => {
  const root = await render();
  try {
    let hand!: (value: string) => void;
    flow.clipboard.mockReturnValue(new Promise<string>((resolve) => (hand = resolve)));
    await press(root, "Paste code instead");
    await scan(root, qr().data);
    expect(text(root)).toContain("Pair computer");
    expect(text(root)).not.toContain("You pasted this code");
    await act(async () => hand("not a code"));
    expect(text(root)).toContain("Pair computer");
    expect(text(root)).not.toContain("The clipboard doesn't hold");
    // In the very same moment too: another computer's code from the clipboard doesn't take over.
    await press(root, "Scan a different code");
    flow.clipboard.mockReturnValue(new Promise<string>((resolve) => (hand = resolve)));
    await press(root, "Paste code instead");
    const other = JSON.parse(qr().data) as Record<string, unknown>;
    await act(async () => {
      root.container
        .queryAll((node) => node.type === "CameraView")[0]!
        .props.onBarcodeScanned({ data: qr().data });
      hand(JSON.stringify({ ...other, n: "Another Computer" }));
    });
    expect(text(root)).toContain("Demo Computer");
    expect(text(root)).not.toContain("Another Computer");
  } finally {
    await act(async () => root.unmount());
  }
});

it("frames the code with a square that fits a tablet held sideways", async () => {
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(PairScreen)));
    // Drawn once its room is measured; here there is plenty.
    await act(async () =>
      root.container
        .queryAll((node) => node.props.testID === "scan-frame-room")[0]!
        .props.onLayout({ nativeEvent: { layout: { height: 500 } } }),
    );
    const frame = root.container.queryAll(
      (node) => node.type === "View" && node.props.style?.borderWidth === 3,
    )[0]!;
    expect(frame.props.style).toMatchObject({ width: 300, height: 300 });
    expect(text(root)).toContain("No code yet?");
  } finally {
    await act(async () => root.unmount());
  }
});

it("turns the camera off once a code is read, and counts Pair computer as relay consent", async () => {
  const root = await render();
  try {
    const code = qr("wss://private.example.com");
    await scan(root, code.data);
    expect(camera(root)).toBeUndefined();
    expect(text(root)).toContain("Demo Computer");
    expect(text(root)).toContain("wss://private.example.com");
    expect(text(root)).toContain("may log or retain it");
    // Heard before Pair computer can be pressed: pressing it is the consent.
    expect(spoken.said.at(-1)).toMatch(
      /^Code read for Demo Computer\. Fingerprint .*a relay that isn’t Shellbell’s\. Read the notice/,
    );
    expect(flow.run).not.toHaveBeenCalled();
    await press(root, "Pair computer");
    // The card already showed the relay notice, so no second prompt.
    expect(flow.alert).not.toHaveBeenCalled();
    expect(hasAcceptedRelay("wss://private.example.com")).toBe(true);
    expect(flow.run).toHaveBeenCalledTimes(1);
    expect(text(root)).toContain("Connecting to your computer");
    await act(async () => flow.run.mock.calls[0]![0].onProgress("awaiting-approval"));
    expect(text(root)).toContain("Waiting for your computer to approve");
    expect(text(root)).toContain("Approve this phone on Demo Computer");
    // TalkBack hears it too, with no region around the steps to read it.
    expect(spoken.os).toBe("android");
    expect(spoken.said.at(-1)).toBe(
      "Waiting for your computer to approve. Approve this phone on Demo Computer. Keep this screen open.",
    );
    expect(text(root)).toContain("Allow only if your computer shows the same fingerprint");
    await press(root, "Stop");
    expect(text(root)).toContain("Stopped waiting on this phone");
    expect(text(root)).toContain("Decline the request on your computer");
    expect(camera(root)).toBeUndefined();
    await press(root, "Scan again");
    expect(camera(root)).toBeDefined();
    await scan(root, code.data);
    expect(text(root)).toContain("Pair computer");
    expect(flow.run).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("tells VoiceOver each step, since the screen moves on without a tap", async () => {
  spoken.os = "ios";
  spoken.said = [];
  const root = await render();
  try {
    await scan(root, "not a code");
    await scan(root, qr().data);
    await press(root, "Pair computer");
    await act(async () => flow.run.mock.calls[0]![0].onProgress("awaiting-approval"));
    // Each line of the fingerprint card is its own stop: the letters, then what to do with them.
    const labelled = root.container.queryAll(
      (node) => node.type === "Text" && /^(\w )+\w$/.test(node.props.accessibilityLabel ?? ""),
    );
    expect(labelled).toHaveLength(1);
    expect(
      root.container.queryAll((node) => node.type === "View" && node.props.accessible),
    ).toEqual([]);
    // Stop is not inside something read out afresh at every step.
    expect(
      root.container.queryAll(
        (node) =>
          node.props.accessibilityLiveRegion &&
          node.queryAll((inner) => inner.props.accessibilityRole === "button").length > 0,
      ),
    ).toEqual([]);
    await press(root, "Stop");
    expect(spoken.said.slice(0, 4)).toEqual([
      "That isn't a Shellbell pairing code.",
      expect.stringMatching(/^Code read for Demo Computer\. Fingerprint (\w ){7}\w\.$/),
      "Connecting to your computer…",
      "Waiting for your computer to approve. Approve this phone on Demo Computer. Keep this screen open.",
    ]);
    expect(spoken.said).toHaveLength(5);
    expect(spoken.said[4]).toMatch(/^Stopped waiting on this phone/);
  } finally {
    spoken.os = "android";
    await act(async () => root.unmount());
  }
});

it("cancels a pending connection when the pairing screen closes", async () => {
  const root = await render();
  await scan(root, qr().data);
  await press(root, "Pair computer");
  const signal = flow.run.mock.calls[0]![0].signal as AbortSignal;
  await act(async () => root.unmount());
  expect(signal.aborted).toBe(true);
  expect(flow.save).not.toHaveBeenCalled();
  expect(flow.replace).not.toHaveBeenCalled();
});

it("does not connect when the relay choice can't be saved", async () => {
  const root = await render();
  try {
    await scan(root, qr("wss://private.example.com").data);
    consentStorage.setItemSync.mockImplementation(() => {
      throw new Error("locked");
    });
    await press(root, "Pair computer");
    expect(text(root)).toContain("Could not save your relay choice");
    expect(flow.run).not.toHaveBeenCalled();
    expect(hasAcceptedRelay("wss://private.example.com")).toBe(false);
    expect(button(root, "Pair computer")).toBeDefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps a pasted code's warning on its card through a failed try and a relay choice that won't save", async () => {
  flow.run.mockRejectedValue(new PairingError("no-agent"));
  const root = await render();
  try {
    flow.clipboard.mockResolvedValue(qr("wss://private.example.com").data);
    await press(root, "Paste code instead");
    await press(root, "Pair computer");
    expect(text(root)).toContain("Your computer isn't connected to Shellbell right now");
    consentStorage.setItemSync.mockImplementation(() => {
      throw new Error("locked");
    });
    await press(root, "Try again");
    expect(text(root)).toContain("Could not save your relay choice");
    expect(text(root)).toContain("You pasted this code");
  } finally {
    consentStorage.setItemSync.mockReset();
    await act(async () => root.unmount());
  }
});

it("keeps a completed pairing when success vibration is unavailable", async () => {
  const code = qr();
  flow.haptic.mockRejectedValue(new Error("no vibrator"));
  flow.run.mockResolvedValue(paired(code.fp));
  const root = await render();
  try {
    await scan(root, code.data);
    await press(root, "Pair computer");
    expect(flow.save).toHaveBeenCalledTimes(1);
    expect(flow.add).toHaveBeenCalledTimes(1);
    expect(flow.replace).toHaveBeenCalledWith(`/c/${code.fp}`);
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps scanning past a code that isn't a pairing code, without reacting to it again", async () => {
  const root = await render();
  try {
    await scan(root, "https://example.com");
    expect(camera(root)).toBeDefined();
    expect(text(root)).toContain("That isn't a Shellbell pairing code");
    expect(flow.haptic).not.toHaveBeenCalled();
    await scan(root, "https://example.com");
    await scan(root, "https://example.com");
    expect(camera(root)).toBeDefined();
    // The same wrong code, held in view, is read once.
    expect(flow.parse).toHaveBeenCalledTimes(1);
    await scan(root, qr().data);
    expect(flow.parse).toHaveBeenCalledTimes(2);
    expect(camera(root)).toBeUndefined();
    expect(text(root)).toContain("Pair computer");
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps the paste button on a short screen: the words scroll and the frame gives way", async () => {
  const root = await render();
  try {
    const find = (id: string) => root.container.queryAll((node) => node.props.testID === id)[0];
    const within = (node: ReturnType<typeof find>, words: string) =>
      (node?.queryAll((inner) => inner.type === "Text") ?? []).some((inner) =>
        inner.children.some((child) => typeof child === "string" && child.includes(words)),
      );
    // The words are what scrolls; the button is outside them and doesn't shrink.
    expect(find("scan-words")!.type).toBe("ScrollView");
    expect(within(find("scan-words"), "Point at the QR code")).toBe(true);
    expect(within(find("scan-words"), "Paste code instead")).toBe(false);
    const room = (height: number) =>
      act(async () =>
        find("scan-frame-room")!.props.onLayout({ nativeEvent: { layout: { height } } }),
      );
    // Not drawn until its room is known, so it can't flash over the words.
    expect(find("scan-frame")).toBeUndefined();
    await room(900);
    const full = find("scan-frame")!.props.style.height;
    await room(130.6);
    expect(find("scan-frame")!.props.style).toMatchObject({ width: 130, height: 130 });
    // No room worth a frame: the camera still reads a code anywhere in view.
    await room(40);
    expect(find("scan-frame")).toBeUndefined();
    expect(camera(root)).toBeDefined();
    await room(900);
    expect(find("scan-frame")!.props.style.height).toBe(full);
  } finally {
    await act(async () => root.unmount());
  }
});

it("catches a code past its closing time before connecting", async () => {
  const root = await render();
  try {
    const code = JSON.parse(qr().data) as Record<string, unknown>;
    await scan(root, JSON.stringify({ ...code, x: Math.floor(Date.now() / 1000) - 3600 }));
    expect(text(root)).toContain("This code is no longer active");
    expect(text(root)).toContain("shellbell pair");
    expect(flow.run).not.toHaveBeenCalled();
    await press(root, "Scan new code");
    expect(camera(root)).toBeDefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("asks nothing of the computer while this phone's saved computers can't be read", async () => {
  const root = await render();
  flow.unreadable = true;
  try {
    // It may be paired already, with a key that pairing again would write over.
    await scan(root, qr().data);
    expect(text(root)).toContain("saved computers");
    expect(text(root)).toContain("Nothing was sent to your computer.");
    expect(flow.run).not.toHaveBeenCalled();
    expect(flow.save).not.toHaveBeenCalled();
  } finally {
    flow.unreadable = false;
    await act(async () => root.unmount());
  }
});

it("opens a computer this phone already paired", async () => {
  const root = await render();
  try {
    const code = qr();
    const { useComputersStore } = await import("../src/store/computers");
    useComputersStore.getState().computers.push({ fp: code.fp } as never);
    await scan(root, code.data);
    expect(text(root)).toContain("You already paired this computer");
    await press(root, "Open it");
    expect(flow.replace).toHaveBeenCalledWith(`/c/${code.fp}`);
    expect(flow.run).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("doesn't count tries made while this phone was offline against the computer's two", async () => {
  // Offline twice, then online with the computer not there: its first such answer.
  flow.run
    .mockRejectedValueOnce(new PairingError("relay", false))
    .mockRejectedValueOnce(new PairingError("relay", false))
    .mockRejectedValueOnce(new PairingError("relay", false))
    .mockRejectedValue(new PairingError("no-agent"));
  const root = await render();
  try {
    await scan(root, qr().data);
    await press(root, "Pair computer");
    await press(root, "Try again");
    await press(root, "Try again");
    await press(root, "Try again");
    expect(text(root)).toContain("Your computer isn't connected to Shellbell right now");
    expect(text(root)).toContain("This code works again");
    await press(root, "Try again");
    await press(root, "Try again");
    expect(text(root)).toContain("make a new code");
    expect(() => button(root, "Try again")).toThrow();
  } finally {
    await act(async () => root.unmount());
  }
});

it("says both warnings whole for a pasted code on another relay, under the longest name", async () => {
  const { PASTED_SHORT, OTHER_RELAY } = await import("../app/pair");
  const said = `Code read for ${"N".repeat(40)}. Fingerprint a b c d e f g h. ${OTHER_RELAY} ${PASTED_SHORT}`;
  expect(said.length).toBeLessThanOrEqual(300);
});

it("tries the same code again twice while the computer is offline, then asks for a new code", async () => {
  flow.run.mockRejectedValue(new PairingError("no-agent"));
  const root = await render();
  try {
    await scan(root, qr().data);
    await press(root, "Pair computer");
    expect(text(root)).toContain("Your computer isn't connected to Shellbell right now");
    await press(root, "Try again");
    await press(root, "Try again");
    expect(flow.run).toHaveBeenCalledTimes(3);
    expect(() => button(root, "Try again")).toThrow();
    await press(root, "Scan new code");
    expect(camera(root)).toBeDefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("asks before the system does on the first computer, and Not now leaves the system unasked", async () => {
  const { useComputersStore } = await import("../src/store/computers");
  const { notificationsAllowed, registerPushTokenWhenConnected, requestPermissionOnce } =
    await import("../src/notifications");
  const { computers } = useComputersStore.getState();
  const others = computers.splice(0);
  const code = qr();
  flow.run.mockResolvedValue(paired(code.fp));
  flow.alert.mockImplementation((_title, _body, buttons: { text: string; onPress(): void }[]) =>
    buttons.find((button) => button.text === "Not now")?.onPress(),
  );
  const root = await render();
  try {
    await scan(root, code.data);
    await press(root, "Pair computer");
    expect(flow.alert).toHaveBeenCalledTimes(1);
    expect(flow.alert.mock.calls[0]![0]).toBe("Turn on notifications?");
    expect(requestPermissionOnce).not.toHaveBeenCalled();
    expect(flow.replace).toHaveBeenCalledWith(`/c/${code.fp}`);
    // Already allowed, as when pairing again: there is nothing to ask, so nothing to decline.
    flow.alert.mockClear();
    vi.mocked(notificationsAllowed).mockResolvedValue(true);
    vi.mocked(requestPermissionOnce).mockResolvedValue(true);
    await act(async () => root.unmount());
    const again = await render();
    try {
      const second = qr();
      flow.run.mockResolvedValue(paired(second.fp));
      await scan(again, second.data);
      await press(again, "Pair computer");
      expect(flow.alert).not.toHaveBeenCalled();
      expect(registerPushTokenWhenConnected).toHaveBeenCalledExactlyOnceWith(second.fp);
    } finally {
      await act(async () => again.unmount());
    }
  } finally {
    vi.mocked(notificationsAllowed).mockResolvedValue(false);
    computers.push(...others);
    await act(async () => root.unmount());
  }
});

it("never retries once the request may still be waiting on the computer", async () => {
  flow.run.mockRejectedValue(new PairingError("relay", true));
  const root = await render();
  try {
    await scan(root, qr().data);
    await press(root, "Pair computer");
    expect(text(root)).toContain("The connection dropped while waiting for your computer");
    expect(text(root)).toContain("decline it there.");
    expect(() => button(root, "Try again")).toThrow();
    expect(button(root, "Scan new code")).toBeDefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("saves an approved pairing again without a new request", async () => {
  const code = qr();
  flow.run.mockResolvedValue(paired(code.fp));
  flow.save.mockRejectedValueOnce(new Error("keystore busy"));
  const root = await render();
  try {
    await scan(root, code.data);
    await press(root, "Pair computer");
    expect(text(root)).toContain("Couldn't save this computer");
    await press(root, "Try saving again");
    expect(flow.run).toHaveBeenCalledTimes(1);
    expect(flow.save).toHaveBeenCalledTimes(2);
    expect(flow.replace).toHaveBeenCalledWith(`/c/${code.fp}`);
  } finally {
    await act(async () => root.unmount());
  }
});

it("offers to start the camera again when it fails", async () => {
  const root = await render();
  try {
    await act(async () => camera(root)!.props.onMountError({ message: "busy" }));
    expect(text(root)).toContain("The camera couldn't start");
    await press(root, "Try again");
    expect(camera(root)).toBeDefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("explains a busy pairing prompt as well as a full paired-device list", async () => {
  flow.run.mockRejectedValue(new PairingError("too-many"));
  const root = await render();
  try {
    await scan(root, qr().data);
    await press(root, "Pair computer");
    expect(text(root)).toContain("Decline any waiting request on your computer");
    expect(text(root)).toContain("remove a device you no longer use there");
  } finally {
    await act(async () => root.unmount());
  }
});

it("stops at once while this phone's identity is still loading", async () => {
  flow.identity.mockReturnValue(new Promise(() => {}));
  const root = await render();
  try {
    await scan(root, qr().data);
    await press(root, "Pair computer");
    await press(root, "Stop");
    // Nothing reached the computer: no request to decline there, and the code still works.
    expect(text(root)).toContain("Nothing was sent to your computer.");
    expect(text(root)).not.toContain("Decline");
    expect(flow.run).not.toHaveBeenCalled();
    flow.identity.mockResolvedValue({ identity: {}, fp: "phone" });
    await press(root, "Try again");
    expect(flow.run).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("drops an attempt when a different code is chosen before the screen changes", async () => {
  const code = qr();
  let finish!: (result: PairingResult) => void;
  flow.run.mockReturnValue(
    new Promise<PairingResult>((resolve) => {
      finish = resolve;
    }),
  );
  const root = await render();
  try {
    await scan(root, code.data);
    const pairButton = button(root, "Pair computer");
    const different = button(root, "Scan a different code");
    await act(async () => {
      pairButton.props.onPress();
      different.props.onPress();
    });
    // The attempt started by the first press is aborted, so pairing never starts.
    expect(flow.run).not.toHaveBeenCalled();
    await act(async () => finish?.(paired(code.fp)));
    expect(flow.save).not.toHaveBeenCalled();
    expect(camera(root)).toBeDefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("saves only once when Try saving again is pressed twice", async () => {
  const code = qr();
  flow.run.mockResolvedValue(paired(code.fp));
  flow.save.mockRejectedValueOnce(new Error("keystore busy"));
  const root = await render();
  try {
    await scan(root, code.data);
    await press(root, "Pair computer");
    const again = button(root, "Try saving again");
    await act(async () => {
      again.props.onPress();
      again.props.onPress();
    });
    expect(flow.save).toHaveBeenCalledTimes(2);
    expect(flow.replace).toHaveBeenCalledWith(`/c/${code.fp}`);
    expect(text(root)).not.toContain("You already paired this computer");
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps counting retries when the same code is scanned again", async () => {
  flow.run.mockRejectedValue(new PairingError("no-agent"));
  const code = qr();
  const root = await render();
  try {
    await scan(root, code.data);
    await press(root, "Pair computer");
    await press(root, "Try again");
    await press(root, "Try again");
    await press(root, "Scan new code");
    await scan(root, code.data);
    await press(root, "Pair computer");
    expect(flow.run).toHaveBeenCalledTimes(4);
    expect(() => button(root, "Try again")).toThrow();
  } finally {
    await act(async () => root.unmount());
  }
});

it("spends no retry on a double tap that started nothing", async () => {
  let fail!: () => void;
  flow.run.mockRejectedValueOnce(new PairingError("no-agent"));
  flow.run.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      fail = () => reject(new PairingError("no-agent"));
    }),
  );
  const root = await render();
  try {
    await scan(root, qr().data);
    await press(root, "Pair computer");
    const again = button(root, "Try again");
    await act(async () => {
      again.props.onPress();
      again.props.onPress();
    });
    expect(flow.run).toHaveBeenCalledTimes(2);
    await act(async () => fail());
    // One retry was used, so one is left.
    expect(button(root, "Try again")).toBeDefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("counts the wait for a code from when the camera may run", async () => {
  vi.useFakeTimers();
  flow.permission = { granted: false, canAskAgain: true };
  const root = await render();
  try {
    await act(async () => vi.advanceTimersByTime(60_000));
    flow.permission = { granted: true, canAskAgain: true };
    await act(async () => root.render(createElement(PairScreen)));
    expect(text(root)).toContain("Point at the QR code");
    await act(async () => vi.advanceTimersByTime(20_000));
    expect(text(root)).toContain("Google Play services");
  } finally {
    flow.permission = { granted: true, canAskAgain: true };
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it("offers another code when the computer can't be reached or is paired already", async () => {
  const root = await render();
  try {
    flow.run.mockRejectedValueOnce(new PairingError("no-agent"));
    await scan(root, qr().data);
    await press(root, "Pair computer");
    expect(button(root, "Try again")).toBeDefined();
    await press(root, "Scan a different code");
    const known = qr();
    const { useComputersStore } = await import("../src/store/computers");
    const { computers } = useComputersStore.getState();
    computers.push({ fp: known.fp } as never);
    try {
      await scan(root, known.data);
      expect(button(root, "Open it")).toBeDefined();
      await press(root, "Scan a different code");
      expect(camera(root)).toBeDefined();
    } finally {
      computers.pop();
    }
  } finally {
    await act(async () => root.unmount());
  }
});

it("suggests checking Google Play services when the camera reads nothing for a while", async () => {
  vi.useFakeTimers();
  const root = await render();
  try {
    expect(text(root)).toContain("Point at the QR code");
    await act(async () => vi.advanceTimersByTime(20_000));
    expect(text(root)).toContain("Google Play services");
    expect(text(root)).toContain("No code yet?");
    // Any code read, even a wrong one, shows the camera works.
    await scan(root, "https://example.com");
    expect(text(root)).not.toContain("Google Play services");
    expect(text(root)).toContain("isn't a Shellbell pairing code");
    expect(text(root)).toContain("No code yet?");
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});
