import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { expect, it, vi } from "vitest";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View" }));

const { Choice } = await import("../src/ui/Choice");

it("offers each way with the current one marked, and takes only a change as a choice", async () => {
  const onChange = vi.fn();
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(Choice, {
        label: "View",
        value: "page",
        onChange,
        options: [
          { value: "page", text: "Rendered" },
          { value: "source", text: "Raw" },
        ],
      }),
    ),
  );
  const group = root.container.queryAll((node) => node.props.accessibilityRole === "radiogroup");
  expect(group[0]!.props.accessibilityLabel).toBe("View");
  const [rendered, raw] = root.container.queryAll((node) => node.type === "Pressable");
  expect(rendered!.props.accessibilityState).toEqual({ checked: true });
  expect(raw!.props.accessibilityState).toEqual({ checked: false });
  // Pressing the one already chosen is not a choice: the screen's own default still stands.
  await act(async () => rendered!.props.onPress());
  expect(onChange).not.toHaveBeenCalled();
  await act(async () => raw!.props.onPress());
  expect(onChange).toHaveBeenCalledExactlyOnceWith("source");
  // In a bar whose height never grows, its words stay on one line and grow only a little.
  for (const text of root.container.queryAll((node) => node.type === "Text")) {
    expect(text.props.numberOfLines).toBe(1);
    expect(text.props.maxFontSizeMultiplier).toBe(1.15);
  }
  // A finger's height around the pill, in a box of its own.
  expect(root.container.queryAll((node) => node.type === "View")[0]!.props.style.minHeight).toBe(
    44,
  );
  await act(async () => root.unmount());
});
