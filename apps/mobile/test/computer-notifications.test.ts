import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { beforeEach, expect, it, vi } from "vitest";
import { ComputerNotifications } from "../src/notifications/ComputerNotifications";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const phone = vi.hoisted(() => ({
  permission: { granted: false, canAskAgain: false },
  request: vi.fn(),
  register: vi.fn().mockResolvedValue(undefined),
  settings: vi.fn().mockResolvedValue(undefined),
  update: vi.fn(),
  computers: [] as { fp: string; pushEnabled: boolean; removing?: boolean }[],
  toggle: vi.fn(),
  foreground: (_state: string) => {},
}));
vi.mock("react-native", () => ({
  AppState: {
    addEventListener: (_event: string, handler: (state: string) => void) => {
      phone.foreground = handler;
      return { remove() {} };
    },
  },
  Linking: { openSettings: phone.settings },
  Pressable: "Pressable",
  Switch: "Switch",
  Text: "Text",
  View: "View",
}));
vi.mock("../src/notifications", () => ({
  expoNotificationsApi: {
    getPermissions: async () => phone.permission,
    requestPermissions: phone.request,
  },
  registerPushTokenWhenConnected: phone.register,
}));
vi.mock("../src/net/manager", () => ({ connectionManager: { notifyPushToggle: phone.toggle } }));
vi.mock("../src/store/computers", () => ({
  useComputersStore: Object.assign(
    (selector: (state: object) => unknown) => selector({ update: phone.update }),
    { getState: () => ({ computers: phone.computers }) },
  ),
}));

beforeEach(() => {
  vi.clearAllMocks();
  phone.computers = [{ fp: "computer", pushEnabled: true }];
});

async function mount(enabled = true) {
  const root = createRoot();
  await act(async () =>
    root.render(createElement(ComputerNotifications, { fp: "computer", enabled })),
  );
  return {
    toggle: () => root.container.queryAll((node) => node.type === "Switch")[0]!,
    button: (label: string) =>
      root.container.queryAll(
        (node) => node.type === "Pressable" && node.props.accessibilityLabel === label,
      )[0],
    unmount: () => act(async () => root.unmount()),
  };
}

it("shows off while the phone blocks notifications, and on once Settings allows them", async () => {
  phone.permission = { granted: false, canAskAgain: false };
  const m = await mount();
  try {
    expect(m.toggle().props.value).toBe(false);
    // Off, its track still shows on the app's black.
    expect(m.toggle().props.trackColor).toEqual({ false: "#4A4A55" });
    await act(async () => m.button("Open Settings")!.props.onPress());
    expect(phone.settings).toHaveBeenCalledOnce();
    expect(phone.request).not.toHaveBeenCalled();
    phone.permission = { granted: true, canAskAgain: true };
    await act(async () => phone.foreground("active"));
    expect(m.toggle().props.value).toBe(true);
    expect(m.button("Open Settings")).toBeUndefined();
  } finally {
    await m.unmount();
  }
});

it("registers every computer that may ring once Settings allows it, and only then", async () => {
  phone.permission = { granted: false, canAskAgain: false };
  phone.computers = [
    { fp: "computer", pushEnabled: true },
    { fp: "other", pushEnabled: true },
    { fp: "quiet", pushEnabled: false },
    { fp: "leaving", pushEnabled: true, removing: true },
  ];
  const m = await mount();
  try {
    await act(async () => phone.foreground("active"));
    expect(phone.register).not.toHaveBeenCalled();
    phone.permission = { granted: true, canAskAgain: true };
    await act(async () => phone.foreground("active"));
    await act(async () => phone.foreground("active"));
    expect(phone.register.mock.calls).toEqual([["computer"], ["other"]]);
  } finally {
    await m.unmount();
  }
});

it("asks the phone when turned on while it can still ask, then registers", async () => {
  phone.permission = { granted: false, canAskAgain: true };
  phone.request.mockResolvedValue({ granted: true, canAskAgain: true });
  const m = await mount();
  try {
    await act(async () => m.toggle().props.onValueChange(true));
    expect(phone.update).toHaveBeenCalledWith("computer", { pushEnabled: true });
    expect(phone.request).toHaveBeenCalledOnce();
    expect(phone.register).toHaveBeenCalledExactlyOnceWith("computer");
    expect(m.toggle().props.value).toBe(true);
  } finally {
    await m.unmount();
  }
});

it("says nothing about the phone when the person turned this computer off", async () => {
  phone.permission = { granted: false, canAskAgain: false };
  const m = await mount(false);
  try {
    expect(m.toggle().props.value).toBe(false);
    expect(m.button("Open Settings")).toBeUndefined();
  } finally {
    await m.unmount();
  }
});
