import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionOpener } from "../src/notifications/session-opener";

afterEach(() => vi.useRealTimers());

function opener(
  current = () => false,
  instance = (): string | undefined => undefined,
  listed = () => true,
) {
  const navigate = vi.fn();
  const push = vi.fn();
  const terminalReplaced = vi.fn();
  const sessionGone = vi.fn();
  const value = createSessionOpener({
    pairedFps: () => ["f1"],
    navigate,
    push,
    isSessionCurrent: () => current(),
    sessionInstance: () => instance(),
    terminalReplaced,
    isListed: () => listed(),
    sessionGone,
    sessionId: (route) => `tmux:${route}`,
  });
  return { value, navigate, push, terminalReplaced, sessionGone };
}

describe("opening a notification's session", () => {
  it("opens the session once the computer reports it", () => {
    vi.useFakeTimers();
    let ready = false;
    const { value, navigate, push } = opener(() => ready);
    value.open({ computerFp: "f1", sessionRoute: "a" });
    expect(navigate).toHaveBeenCalledWith("/c/f1");
    value.routeChanged("/c/f1");
    ready = true;
    vi.advanceTimersByTime(500);
    expect(push).toHaveBeenCalledExactlyOnceWith("/c/f1/s/a");
  });

  it("stays on the session list when a restarted tmux gave the pane's ID to another", () => {
    const { value, navigate, push, terminalReplaced } = opener(
      () => true,
      () => "tmux-server-912",
    );
    value.open({ computerFp: "f1", sessionRoute: "a", instance: "tmux-server-700" });
    expect(navigate).toHaveBeenCalledWith("/c/f1");
    expect(push).not.toHaveBeenCalled();
    expect(terminalReplaced).toHaveBeenCalledExactlyOnceWith("f1");
  });

  it("waits on the list while the computer doesn't say which server holds the pane", () => {
    vi.useFakeTimers();
    let now: string | undefined;
    const { value, push, terminalReplaced } = opener(
      () => true,
      () => now,
    );
    value.open({ computerFp: "f1", sessionRoute: "a", instance: "tmux-server-700" });
    value.routeChanged("/c/f1");
    vi.advanceTimersByTime(1000);
    expect(push).not.toHaveBeenCalled();
    now = "tmux-server-700";
    vi.advanceTimersByTime(500);
    expect(push).toHaveBeenCalledExactlyOnceWith("/c/f1/s/a");
    expect(terminalReplaced).not.toHaveBeenCalled();
    // A list that never says leaves the phone on the session list.
    const later = opener(() => true);
    later.value.open({ computerFp: "f1", sessionRoute: "a", instance: "tmux-server-700" });
    vi.advanceTimersByTime(20_000);
    expect(later.push).not.toHaveBeenCalled();
  });

  it("stays on the session list when a notification doesn't say which server rang", () => {
    // The relay's plain notification names no server; the pane's ID may be a newer pane's.
    const { value, navigate, push, terminalReplaced } = opener(
      () => true,
      () => "tmux-server-912",
    );
    value.open({ computerFp: "f1", sessionRoute: "a" });
    expect(navigate).toHaveBeenCalledWith("/c/f1");
    expect(push).not.toHaveBeenCalled();
    expect(terminalReplaced).not.toHaveBeenCalled();
  });

  it("opens the pane when its server still runs, or when its terminal never names one", () => {
    for (const [tapped, now] of [
      ["tmux-server-700", "tmux-server-700"],
      [undefined, undefined],
    ] as const) {
      const { value, push, terminalReplaced } = opener(
        () => true,
        () => now,
      );
      value.open({ computerFp: "f1", sessionRoute: "a", ...(tapped && { instance: tapped }) });
      expect(push).toHaveBeenCalledExactlyOnceWith("/c/f1/s/a");
      expect(terminalReplaced).not.toHaveBeenCalled();
    }
  });

  it("does not pull the user back after they leave the computer screen", () => {
    vi.useFakeTimers();
    let ready = false;
    const { value, push } = opener(() => ready);
    value.open({ computerFp: "f1", sessionRoute: "a" });
    value.routeChanged("/c/f1");
    value.routeChanged("/c/f2");
    ready = true;
    vi.advanceTimersByTime(10_000);
    expect(push).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for the computer screen before treating another route as leaving", () => {
    vi.useFakeTimers();
    let ready = false;
    const { value, push } = opener(() => ready);
    value.routeChanged("/settings");
    value.open({ computerFp: "f1", sessionRoute: "a" });
    // A late report of the screen the tap left behind is not the user leaving.
    value.routeChanged("/settings");
    value.routeChanged("/c/f1");
    ready = true;
    vi.advanceTimersByTime(500);
    expect(push).toHaveBeenCalledExactlyOnceWith("/c/f1/s/a");
  });

  it("retires the open when the user leaves a computer screen they were already on", () => {
    vi.useFakeTimers();
    let ready = false;
    const { value, push } = opener(() => ready);
    value.routeChanged("/c/f1");
    value.open({ computerFp: "f1", sessionRoute: "a" });
    value.routeChanged("/");
    ready = true;
    vi.advanceTimersByTime(10_000);
    expect(push).not.toHaveBeenCalled();
  });

  it("waits for a slow connection, then opens the session", () => {
    vi.useFakeTimers();
    let connected = false;
    const { value, push, sessionGone } = opener(
      () => connected,
      () => undefined,
      () => connected,
    );
    value.open({ computerFp: "f1", sessionRoute: "a" });
    value.routeChanged("/c/f1");
    vi.advanceTimersByTime(25_000);
    expect(sessionGone).not.toHaveBeenCalled();
    connected = true;
    vi.advanceTimersByTime(500);
    expect(push).toHaveBeenCalledExactlyOnceWith("/c/f1/s/a");
  });

  it("gives up quietly on a computer that never answers, whose list says why", () => {
    vi.useFakeTimers();
    let connected = false;
    const { value, push, sessionGone } = opener(
      () => connected,
      () => undefined,
      () => connected,
    );
    value.open({ computerFp: "f1", sessionRoute: "a" });
    vi.advanceTimersByTime(61_000);
    expect(vi.getTimerCount()).toBe(0);
    connected = true;
    vi.advanceTimersByTime(5000);
    expect(push).not.toHaveBeenCalled();
    expect(sessionGone).not.toHaveBeenCalled();
  });

  it("stays on the sessions list, and says so, when the session never arrives", () => {
    vi.useFakeTimers();
    const { value, push, sessionGone } = opener();
    value.open({ computerFp: "f1", sessionRoute: "a" });
    vi.advanceTimersByTime(20_000);
    expect(push).not.toHaveBeenCalled();
    expect(sessionGone).toHaveBeenCalledExactlyOnceWith("f1");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores computers that are not paired", () => {
    const { value, navigate } = opener();
    value.open({ computerFp: "other", sessionRoute: "a" });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("gives a new list its own tries when the connection drops while waiting", () => {
    vi.useFakeTimers();
    let current = false;
    let listed = true;
    const { value, push, sessionGone } = opener(
      () => current,
      () => undefined,
      () => listed,
    );
    value.open({ computerFp: "f1", sessionRoute: "a" });
    value.routeChanged("/c/f1");
    vi.advanceTimersByTime(8000);
    listed = false;
    vi.advanceTimersByTime(5000);
    listed = true;
    vi.advanceTimersByTime(5000);
    expect(sessionGone).not.toHaveBeenCalled();
    current = true;
    vi.advanceTimersByTime(500);
    expect(push).toHaveBeenCalledExactlyOnceWith("/c/f1/s/a");
  });
});
