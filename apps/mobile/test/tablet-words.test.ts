import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { describe, expect, it, vi } from "vitest";

vi.mock("expo-device", () => ({
  deviceName: "Test iPad",
  brand: "Apple",
  deviceType: 2,
  DeviceType: { TABLET: 2 },
}));
vi.mock("react-native", () => ({ Text: "Text", View: "View" }));

const { TerminalSetupNotice } = await import("../src/ui/TerminalSetupNotice");
const { noDesktopSessionText } = await import("../src/util/backends");

const words = (node: { children: unknown[] }): string =>
  node.children
    .map((child) => (typeof child === "string" ? child : words(child as { children: unknown[] })))
    .join(" ");

describe("on an iPad", () => {
  it("says iPad, not phone, in the notice about a terminal that needs a step", async () => {
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(TerminalSetupNotice, {
          setup: [{ name: "iterm2", connected: false, issue: "api-off" }],
        }),
      ),
    );
    const text = words(root.container as never);
    expect(text).toContain("Your iPad can't see iTerm2 yet.");
    expect(text).not.toMatch(/phone/i);
    await act(async () => root.unmount());
  });

  it("says iPad when a Mac has no terminal it can use, and when Linux can't open one", async () => {
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(TerminalSetupNotice, {
          setup: [
            { name: "iterm2", connected: false, issue: "not-installed" },
            { name: "tmux", connected: false, issue: "not-installed" },
            { name: "herdr", connected: false, issue: "not-installed" },
          ],
        }),
      ),
    );
    const text = words(root.container as never);
    expect(text).toContain("from your iPad,");
    expect(text).not.toMatch(/phone/i);
    expect(noDesktopSessionText([{ name: "tmux", connected: true }])).toContain("from your iPad");
    await act(async () => root.unmount());
  });
});
