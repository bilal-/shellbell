import { beforeEach, expect, it, vi } from "vitest";

const kv = vi.hoisted(() => ({ read: (): string | null => null, write: vi.fn() }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => kv.read(), setItemSync: kv.write },
}));

import { useComputersStore } from "../src/store/computers";

beforeEach(() => {
  useComputersStore.setState({ computers: [], hydrated: false });
  kv.write.mockClear();
});

it("doesn't write over saved computers it couldn't read", () => {
  const mac = { fp: "f1", name: "Mac" };
  const linux = { fp: "f2", name: "Linux" };
  kv.read = () => {
    throw new Error("database is locked");
  };
  const store = () => useComputersStore.getState();
  store().hydrate();
  // Still unreadable: nothing is paired over the list, or changed in it.
  expect(() => store().add(linux as never)).toThrow("can't be read right now");
  store().update("f1", { name: "Other" });
  store().remove("f1");
  expect(kv.write).not.toHaveBeenCalled();
  // Readable again: the saved one is read first, and the new one joins it.
  kv.read = () => JSON.stringify([mac]);
  store().add(linux as never);
  expect(store().computers).toEqual([mac, linux]);
  expect(JSON.parse(kv.write.mock.calls[0]![1])).toEqual([mac, linux]);
});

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
