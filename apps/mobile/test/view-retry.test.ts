import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VIEW_RETRY_DELAYS_MS, ViewRetries } from "../src/net/view-retry";

describe("the wait before a view subscribes again", () => {
  const owner = { token: {}, connection: {}, generation: 1 };
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("waits longer after each try, up to the longest wait, and shortest again once reset", () => {
    const retries = new ViewRetries();
    const fire = vi.fn();
    for (const delay of [...VIEW_RETRY_DELAYS_MS, VIEW_RETRY_DELAYS_MS.at(-1)!]) {
      retries.schedule(owner, fire);
      expect(retries.waiting).toBe(true);
      vi.advanceTimersByTime(delay - 1);
      expect(fire).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(fire).toHaveBeenCalledTimes(1);
      expect(retries.waiting).toBe(false);
      fire.mockClear();
      retries.spend(owner);
    }
    retries.reset(owner);
    retries.schedule(owner, fire);
    vi.advanceTimersByTime(VIEW_RETRY_DELAYS_MS[0]!);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it("keeps one wait at a time", () => {
    const retries = new ViewRetries();
    const fire = vi.fn();
    retries.schedule(owner, fire);
    retries.schedule(owner, fire);
    vi.runAllTimers();
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it("starts afresh for another handshake, dropping the wait of the last", () => {
    const retries = new ViewRetries();
    const fire = vi.fn();
    retries.spend(owner);
    retries.spend(owner);
    retries.schedule(owner, fire);
    const next = { ...owner, generation: 2 };
    expect(retries.isFor(next)).toBe(false);
    const again = vi.fn();
    retries.schedule(next, again);
    expect(retries.isFor(next)).toBe(true);
    vi.advanceTimersByTime(VIEW_RETRY_DELAYS_MS[0]!);
    expect(again).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(fire).not.toHaveBeenCalled();
  });

  it("fires nothing once forgotten or told to stop waiting", () => {
    const retries = new ViewRetries();
    const fire = vi.fn();
    retries.schedule(owner, fire);
    retries.clearTimer();
    expect(retries.started).toBe(true);
    retries.schedule(owner, fire);
    retries.forget();
    expect(retries.started).toBe(false);
    vi.runAllTimers();
    expect(fire).not.toHaveBeenCalled();
  });
});
