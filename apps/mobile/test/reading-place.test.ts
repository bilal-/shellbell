import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { describe, expect, it } from "vitest";
import {
  newReadingPlace,
  OpenCardsContext,
  openingAt,
  useOpen,
} from "../src/conversation/reading-place";

describe("where a chat's list opens", () => {
  const place = (offset: number, depth: number) => ({ ...newReadingPlace(), offset, depth });

  it("opens where the owner was, drawing the rows that reach there", () => {
    expect(openingAt(place(2400, 30), 64)).toEqual({ offset: 2400, draw: 34 });
  });

  it("opens at the newest row when that is where they were, or the place can't be reached", () => {
    expect(openingAt(newReadingPlace(), 64)).toBeNull();
    expect(openingAt(place(0, 9), 64)).toBeNull();
    // Fewer rows than it took to get there, or too many to draw at once.
    expect(openingAt(place(2400, 30), 20)).toBeNull();
    expect(openingAt(place(90_000, 1000), 5000)).toBeNull();
  });
});

describe("open cards", () => {
  it("stay as the owner left them when the list is made again", async () => {
    const { open: cards } = newReadingPlace();
    const seen: Record<string, boolean> = {};
    const set: Record<string, (open: boolean) => void> = {};
    const Card = ({ id, initially }: { id: string; initially?: boolean }) => {
      const [open, setOpen] = useOpen(id, initially);
      seen[id] = open;
      set[id] = setOpen;
      return null;
    };
    const mount = async () => {
      const root = createRoot();
      await act(async () =>
        root.render(
          createElement(
            OpenCardsContext.Provider,
            { value: cards },
            createElement(Card, { id: "a" }),
            createElement(Card, { id: "b" }),
            createElement(Card, { id: "c", initially: true }),
          ),
        ),
      );
      return root;
    };
    const root = await mount();
    expect(seen).toEqual({ a: false, b: false, c: true });
    await act(async () => set.a!(true));
    await act(async () => root.unmount());
    await mount();
    expect(seen).toEqual({ a: true, b: false, c: true });
  });
});
