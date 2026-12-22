import { WEB_FEATURE } from "@shellbell/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  alert: vi.fn(),
  push: vi.fn(),
  enabled: true,
}));
vi.mock("react-native", () => ({ Alert: { alert: state.alert } }));
vi.mock("expo-router", () => ({ router: { push: state.push } }));
vi.mock("../src/web/enabled", () => ({
  get PAGES_ENABLED() {
    return state.enabled;
  },
}));
vi.mock("../src/store/computers", () => ({
  useComputersStore: { getState: () => ({ computers: [{ fp: "computer", name: "Mac" }] }) },
}));
vi.mock("../src/store/connections", () => ({
  useConnectionsStore: {
    getState: () => ({
      byComputer: { computer: { hello: { computerName: "Mac", features: [WEB_FEATURE] } } },
    }),
  },
}));

const { openLocalLink } = await import("../src/web/links");

beforeEach(() => {
  state.alert.mockClear();
  state.push.mockClear();
  state.enabled = true;
});

describe("a tapped link the computer won't open", () => {
  it.each([
    "http://localhost:3000\\reset",
    "http://localhost\\reset",
    "http://example.com@localhost/",
    "http://localhost:0/",
    "http://127.0.0.256/",
    "javascript:alert(1)",
  ])("is refused here, never left to the phone's browser: %s", (url) => {
    for (const enabled of [true, false]) {
      state.alert.mockClear();
      state.enabled = enabled;
      expect(openLocalLink("computer", url)).toBe(true);
      expect(state.alert).toHaveBeenCalledTimes(1);
      expect(state.alert.mock.calls[0]![0]).toBe("Can't open this link");
      expect(state.push).not.toHaveBeenCalled();
    }
  });

  it.each(["https://example.com/a", "http://192.168.1.10:3000/", "http://localhost@example.com/"])(
    "leaves a public address to the browser: %s",
    (url) => {
      expect(openLocalLink("computer", url)).toBe(false);
      expect(state.alert).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["http://127.1:3000/a", "127.0.0.1:3000"],
    ["http://localhost.:5173/", "localhost:5173"],
    ["http://[::ffff:127.0.0.1]:8080/", "127.0.0.1:8080"],
    ["http://127.0.0.2:3000/", "127.0.0.2:3000"],
  ])("asks to open a loopback address on the computer: %s", (url, authority) => {
    expect(openLocalLink("computer", url)).toBe(true);
    expect(state.alert.mock.calls[0]![0]).toBe(`Open ${authority} from Mac?`);
  });

  it("shows the address without bidirectional controls", () => {
    expect(openLocalLink("computer", "http://localhost:3000/\u202eexe.txt")).toBe(true);
    expect(state.alert.mock.calls[0]![1]).toBe("http://localhost:3000/exe.txt");
  });
});
