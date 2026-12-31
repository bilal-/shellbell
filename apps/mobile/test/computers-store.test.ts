import { beforeEach, expect, it, vi } from "vitest";

const kv = vi.hoisted(() => ({ read: (): string | null => null }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => kv.read(), setItemSync() {} },
}));

import { useComputersStore } from "../src/store/computers";

beforeEach(() => useComputersStore.setState({ computers: [], hydrated: false }));

it("reads the saved computers", () => {
  kv.read = () => JSON.stringify([{ fp: "f1", name: "Mac" }]);
  useComputersStore.getState().hydrate();
  expect(useComputersStore.getState()).toMatchObject({
    computers: [{ fp: "f1", name: "Mac" }],
    hydrated: true,
  });
});

const unreadable: [string, () => string | null][] = [
  [
    "storage that can't be read",
    () => {
      throw new Error("database is locked");
    },
  ],
  ["words that aren't a list", () => "{not json"],
  ["something other than a list", () => "null"],
];
it.each(unreadable)("opens with no computers on %s, instead of never opening", (_, read) => {
  kv.read = read;
  useComputersStore.getState().hydrate();
  expect(useComputersStore.getState()).toMatchObject({ computers: [], hydrated: true });
});
