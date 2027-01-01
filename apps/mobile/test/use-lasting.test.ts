import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const app = vi.hoisted(() => ({
  state: "active",
  listeners: new Set<(state: string) => void>(),
}));
vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return app.state;
    },
    addEventListener: (_: string, listener: (state: string) => void) => {
      app.listeners.add(listener);
      return { remove: () => app.listeners.delete(listener) };
    },
  },
}));
const { PAUSE_SHOWN_MS, useLasting } = await import("../src/ui/useLasting");

let shown = false;
function Probe({ active }: { active: boolean }) {
  shown = useLasting(active);
  return null;
}
async function mount(first: boolean) {
  const root = createRoot();
  const set = (active: boolean) =>
    act(async () => void root.render(createElement(Probe, { active })));
  await set(first);
  return { set, close: () => act(async () => root.unmount()) };
}
const pass = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
const appState = (state: string) =>
  act(async () => {
    app.state = state;
    for (const listener of app.listeners) listener(state);
  });

beforeEach(() => {
  app.state = "active";
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

it("says nothing about a pause that ends in time, and shows one that lasts", async () => {
  const m = await mount(false);
  await m.set(true);
  await pass(PAUSE_SHOWN_MS - 1);
  expect(shown).toBe(false);
  await m.set(false);
  await m.set(true);
  await pass(PAUSE_SHOWN_MS - 1);
  expect(shown).toBe(false);
  await pass(1);
  expect(shown).toBe(true);
  await m.set(false);
  expect(shown).toBe(false);
  await m.close();
  expect(app.listeners.size).toBe(0);
});

it("counts from the return for a route lost in the background", async () => {
  const m = await mount(false);
  await appState("background");
  await m.set(true);
  await pass(60_000);
  await appState("active");
  expect(shown).toBe(false);
  await pass(PAUSE_SHOWN_MS - 1);
  expect(shown).toBe(false);
  await pass(1);
  expect(shown).toBe(true);
  // Control Center and the like leave it as it is.
  await appState("inactive");
  await appState("active");
  expect(shown).toBe(true);
  await m.close();
});

it("shows at once what is already so when the screen opens", async () => {
  const m = await mount(true);
  expect(shown).toBe(true);
  await m.close();
});
