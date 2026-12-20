import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  blockedPrompt,
  type PromptScreen,
  promptDialog,
  promptEvidence,
} from "../src/agent-prompt.js";

/**
 * Screens from Claude Code and Codex prompts, and what they show. The phone's waiting card and
 * the computer's check before input from Chat both read them with this one reader.
 */
const vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures/agent-prompt-vectors.json"), "utf8"),
) as { name: string; screen: PromptScreen; evidence: string | null }[];

describe("agent prompt evidence", () => {
  it.each(vectors)("reads $name", ({ screen, evidence }) => {
    expect(promptEvidence(blockedPrompt(screen))).toBe(evidence);
  });
  it("covers menus, y/n prompts and screens that are neither", () => {
    expect(new Set(vectors.map((vector) => vector.evidence))).toEqual(
      new Set(["menu", "yes-no", null]),
    );
  });
  it("says nothing for no screen", () => {
    expect(promptEvidence(blockedPrompt(undefined))).toBeNull();
  });
});

/** A plain-text screen as a prompt screen, with the cursor on its last row of text. */
function textScreen(text: string): PromptScreen {
  const rows = text.replace(/\n$/, "").split("\n");
  let last = rows.length - 1;
  while (last > 0 && !rows[last]!.trim()) last--;
  return {
    cursor: { x: 0, y: last },
    lines: rows.map((t) => ({ r: t ? [{ t }] : [] })) as PromptScreen["lines"],
  };
}
const screen = (name: string) =>
  textScreen(readFileSync(join(import.meta.dirname, "fixtures/prompt-screens", name), "utf8"));

describe("an agent's whole dialog, for answering it", () => {
  it("reads a multi-select while its free-text row is highlighted (footer says enter to confirm)", () => {
    const dialog = promptDialog(screen("claude-2.1.353-ask-multi-freetext-highlighted.txt"))!;
    expect(dialog.options.map((o) => [o.label, o.checked, o.role])).toEqual([
      ["Apple", true, "choice"],
      ["Banana", false, "choice"],
      ["Cherry", true, "choice"],
      ["Type something else", false, "free-text"],
    ]);
    expect(dialog.highlighted).toBe(3);
    expect(dialog.submit).toBe("Submit");
  });

  it("reads a multi-select while its Submit row is highlighted", () => {
    const dialog = promptDialog(screen("claude-2.1.353-ask-multi-submit-highlighted.txt"))!;
    expect(dialog.options.map((o) => o.checked)).toEqual([true, false, true, false]);
    expect(dialog.highlighted).toBe(4);
    expect(dialog.submit).toBe("Submit");
  });

  it("reads a multi-select whose free-text row holds the owner's words, which tick it", () => {
    const highlighted = promptDialog(screen("claude-2.1.353-ask-multi-freetext-highlighted.txt"))!;
    const dialog = promptDialog(screen("claude-2.1.353-ask-multi-freetext-typed.txt"))!;
    expect(dialog.kind).toBe("question");
    expect(dialog.options.at(-1)).toMatchObject({ label: "Plum tree", checked: true });
    expect(dialog.highlighted).toBe(3);
    expect(dialog.submit).toBe("Submit");
    expect(highlighted.options.at(-1)).toMatchObject({ role: "free-text", checked: false });
  });

  it("doesn't read checkboxes without their menu's hint row", () => {
    const text = readFileSync(
      join(
        import.meta.dirname,
        "fixtures/prompt-screens/claude-2.1.353-ask-multi-freetext-highlighted.txt",
      ),
      "utf8",
    ).replace(/enter to confirm[^\n]*/, "esc to cancel");
    expect(promptDialog(textScreen(text))).toBeNull();
  });

  it("reads Claude Code's Bash dialog from its rule to its last choice", () => {
    const dialog = promptDialog(screen("claude-2.1.332-bash.txt"))!;
    expect(dialog.body[0]).toBe("Bash command");
    expect(dialog.body).toContain("touch second-file.txt");
    expect(dialog.body).toContain("Do you want to proceed?");
    expect(dialog.options.map((o) => o.digit)).toEqual(["1", "2", "3", "4"]);
    expect(dialog.options[3]!.label).toBe("No");
    // The wrapped second choice keeps its whole folder and what it grants.
    expect(dialog.options[1]!.label).toMatch(
      /^Yes, and always allow access to .+-shell\nbell\/.+ from this project$/s,
    );
    expect(dialog.highlighted).toBe(0);
    expect(dialog.key).toContain("touch second-file.txt");
  });

  it("reads Codex's command approval, which has no frame, from after the blank rows", () => {
    const dialog = promptDialog(screen("codex-0.172.0-exec.txt"))!;
    expect(dialog.body[0]).toBe("Would you like to run the following command?");
    expect(dialog.body).toContain("$ touch codex-file.txt");
    expect(dialog.options.map((o) => o.label)).toEqual([
      "Yes, proceed",
      "Yes, and don't ask again for commands that start with `touch codex-file.txt`",
      "No, and tell Codex what to do differently",
    ]);
    expect(dialog.rows.some((row) => row.includes("• Running"))).toBe(false);
  });

  it("tells two commands with the same question and choices apart", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/codex-0.172.0-exec.txt"),
      "utf8",
    );
    const other = promptDialog(
      textScreen(text.replace("$ touch codex-file.txt", "$ rm -rf build")),
    );
    expect(other!.key).not.toBe(promptDialog(textScreen(text))!.key);
  });

  it("keeps the spaces inside a command, so two commands never match", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/codex-0.172.0-exec.txt"),
      "utf8",
    );
    const one = promptDialog(textScreen(text.replace("$ touch codex-file.txt", "$ touch 'a b'")));
    const two = promptDialog(textScreen(text.replace("$ touch codex-file.txt", "$ touch 'a  b'")));
    expect(one!.key).not.toBe(two!.key);
  });

  it("reads Codex's dialog with any number of blank rows above its header", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/codex-0.172.0-exec.txt"),
      "utf8",
    );
    const tight = text.replace(/\n{3,}(\s*Would you like)/, "\n\n$1");
    expect(promptDialog(textScreen(tight))!.body[0]).toBe(
      "Would you like to run the following command?",
    );
  });

  it("reads a command with blank rows inside it whole, from Codex's header", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/codex-0.172.0-exec.txt"),
      "utf8",
    );
    const heredoc = (file: string) =>
      promptDialog(
        textScreen(
          text.replace(
            "  $ touch codex-file.txt",
            `  $ cat <<EOF > ${file}\n\n\n\n  middle\n  EOF`,
          ),
        ),
      )!;
    expect(heredoc("out.txt").body[0]).toBe("Would you like to run the following command?");
    expect(heredoc("out.txt").key).not.toBe(heredoc("other.txt").key);
  });

  it("tells commands apart by their indentation and blank lines", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/codex-0.172.0-exec.txt"),
      "utf8",
    );
    const key = (command: string) =>
      promptDialog(textScreen(text.replace("  $ touch codex-file.txt", command)))!.key;
    expect(key("  $ cat <<EOF\n  a\n  EOF")).not.toBe(key("  $ cat <<EOF\n    a\n  EOF"));
    expect(key("  $ cat <<EOF\n  a\n  EOF")).not.toBe(key("  $ cat <<EOF\n  a\n\n  EOF"));
  });

  it("can't answer when a rule inside the command could pose as the dialog's top", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/claude-2.1.332-bash.txt"),
      "utf8",
    );
    const rule = "─".repeat(60);
    const inside = text.replace(
      "\n touch second-file.txt\n",
      `\n cat <<EOF > out.txt\n${rule}\n EOF\n`,
    );
    expect(promptDialog(textScreen(inside))).toBeNull();
  });

  it("can't answer a menu whose end isn't on screen", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/claude-2.1.332-bash.txt"),
      "utf8",
    );
    const cut = text.slice(0, text.indexOf("   3. Yes"));
    expect(promptDialog(textScreen(cut))).toBeNull();
  });

  it("can't answer a menu once the agent's message prompt is back below it", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/codex-0.172.0-exec.txt"),
      "utf8",
    ).replace(/\n+$/, "");
    expect(promptDialog(textScreen(`${text}\n\n› Type your next message\n`))).toBeNull();
    // An empty prompt row too.
    expect(promptDialog(textScreen(`${text}\n\n❯\n`))).toBeNull();
  });

  it("can't answer a dialog whose start isn't in view", () => {
    const rows = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    expect(
      promptDialog(textScreen([...rows, "Proceed?", "❯ 1. Yes", "  2. No"].join("\n"))),
    ).toBeNull();
  });

  it("can't answer the menus the waiting check can't read", () => {
    for (const vector of vectors.filter((v) => v.evidence !== "menu"))
      expect(promptDialog(vector.screen), vector.name).toBeNull();
  });
});

describe("Codex's list pickers", () => {
  it("reads the rate-limit model picker's three choices and their descriptions", () => {
    const picker = screen("codex-0.173-rate-limit-model.txt");
    const prompt = blockedPrompt(picker);
    expect(promptEvidence(prompt)).toBe("menu");
    expect(prompt.question).toBe("Switch to gpt-6-luna for lower credit usage?");
    expect(prompt.options?.map((o) => o.label)).toEqual([
      "Switch to gpt-6-luna",
      "Keep current model",
      "Keep current model (never show again)",
    ]);
    expect(prompt.options?.[0]?.description).toBe("Fast and affordable model for easier tasks.");
    expect(prompt.options?.[1]?.description).toBeUndefined();

    const dialog = promptDialog(picker)!;
    expect(dialog.body).toEqual([
      "Approaching rate limits",
      "Switch to gpt-6-luna for lower credit usage?",
    ]);
    // Each choice answers with its own digit, the one Codex numbers it with.
    expect(dialog.kind).toBe("menu");
    expect(dialog.options).toEqual([
      {
        digit: "1",
        label: "Switch to gpt-6-luna",
        description: "Fast and affordable model for easier tasks.",
        role: "choice",
      },
      { digit: "2", label: "Keep current model", role: "choice" },
      {
        digit: "3",
        label: "Keep current model (never show again)",
        description: "Hide future rate limit reminders about switching models",
        role: "choice",
      },
    ]);
    expect(dialog.highlighted).toBe(0);
    // The usage-limit error above the picker is not part of what is answered.
    expect(dialog.key).not.toContain("usage limit");
    expect(dialog.key.split("\n")[0]).toBe("  Approaching rate limits");
  });

  it("is not answered without the picker's own hint below it", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/codex-0.173-rate-limit-model.txt"),
      "utf8",
    );
    expect(promptDialog(textScreen(text.replace("enter select · esc back", "Done.")))).toBeNull();
  });

  it("is not answered when its title may start above the screen", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/codex-0.173-rate-limit-model.txt"),
      "utf8",
    );
    const top = text.slice(text.indexOf("  Approaching"));
    expect(promptDialog(textScreen(top))).toBeNull();
  });

  it("finds no prompt in a reply's numbered list", () => {
    const reply = screen("codex-0.173-reply-numbered-list.txt");
    expect(promptEvidence(blockedPrompt(reply))).toBeNull();
    expect(promptDialog(reply)).toBeNull();
  });

  it("finds no prompt in the owner's own numbered message under the composer", () => {
    const sent = screen("codex-0.173-user-numbered-list.txt");
    expect(promptEvidence(blockedPrompt(sent))).toBeNull();
    expect(promptDialog(sent)).toBeNull();
  });
});

describe("Claude Code 2.1.353's dialogs, as captured on a device", () => {
  it("reads the Bash permission as Yes, broader Yeses and No, with Tab to amend", () => {
    const dialog = promptDialog(screen("claude-2.1.353-bash.txt"))!;
    expect(dialog.kind).toBe("permission");
    expect(dialog.body).toEqual([
      "Bash command",
      "Create empty file PERM-TEST-1.txt",
      "touch PERM-TEST-1.txt",
      "Do you want to proceed?",
    ]);
    expect(dialog.options.map((o) => o.role)).toEqual([
      "primary",
      "allow-more",
      "allow-more",
      "deny",
    ]);
    expect(dialog.amend).toBe(true);
    expect(dialog.submit).toBeUndefined();
  });

  it("reads Codex's own No that goes on to say what to do", () => {
    const dialog = promptDialog(screen("codex-0.172.0-exec.txt"))!;
    expect(dialog.kind).toBe("permission");
    expect(dialog.options.map((o) => o.role)).toEqual(["primary", "allow-more", "deny-feedback"]);
    expect(dialog.amend).toBeUndefined();
  });

  it("reads AskUserQuestion's choices with their descriptions apart, and its tabs as steps", () => {
    const dialog = promptDialog(screen("claude-2.1.353-ask.txt"))!;
    expect(dialog.kind).toBe("question");
    expect(dialog.body).toEqual(["Which colour do you prefer: red, green or blue?"]);
    expect(dialog.steps).toEqual([
      { label: "Colour", done: false },
      { label: "Fruits", done: false },
      { label: "Submit", done: false },
    ]);
    expect(dialog.options.map((o) => [o.label, o.description, o.role])).toEqual([
      ["Red", "The colour red", "choice"],
      ["Green", "The colour green", "choice"],
      ["Blue", "The colour blue", "choice"],
      ["Type something else", undefined, "free-text"],
    ]);
    expect(dialog.submit).toBeUndefined();
    expect(dialog.highlighted).toBe(0);
  });

  it("reads a multi-select's boxes, and its Next row as the way on, not a description", () => {
    const dialog = promptDialog(screen("claude-2.1.353-ask-multi.txt"))!;
    expect(dialog.kind).toBe("question");
    expect(dialog.submit).toBe("Next");
    expect(dialog.steps).toEqual([
      { label: "Colour", done: true },
      { label: "Fruits", done: false },
      { label: "Submit", done: false },
    ]);
    expect(dialog.options.map((o) => [o.label, o.description, o.checked, o.role])).toEqual([
      ["Apple", "Apples", false, "choice"],
      ["Banana", "Bananas", false, "choice"],
      ["Cherry", "Cherries", false, "choice"],
      ["Type something else", undefined, false, "free-text"],
    ]);
    // The Next row is part of what must match.
    expect(dialog.key).toContain("Next");
    const prompt = blockedPrompt(screen("claude-2.1.353-ask-multi.txt"));
    expect(promptEvidence(prompt)).toBe("menu");
    expect(prompt.options?.map((o) => o.label)).toEqual([
      "Apple",
      "Banana",
      "Cherry",
      "Type something else",
    ]);
  });

  it("still reads a multi-select while its Next row is highlighted", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/claude-2.1.353-ask-multi.txt"),
      "utf8",
    )
      .replace("  ❯ 1. [ ] Apple", "    1. [✔] Apple")
      .replace("       Next", "     ❯ Next");
    const dialog = promptDialog(textScreen(text))!;
    expect(dialog.highlighted).toBe(4);
    expect(dialog.options[0]!.checked).toBe(true);
    expect(promptEvidence(blockedPrompt(textScreen(text)))).toBe("menu");
  });

  it("finds no prompt in the owner's own numbered message, with the composer below it", () => {
    const sent = screen("claude-2.1.353-user-numbered-list.txt");
    expect(promptEvidence(blockedPrompt(sent))).toBeNull();
    expect(promptDialog(sent)).toBeNull();
  });

  it("finds no prompt in a reply's checklist, which has no highlight", () => {
    const reply = screen("claude-2.1.353-reply-checklist.txt");
    expect(promptEvidence(blockedPrompt(reply))).toBeNull();
    expect(promptDialog(reply)).toBeNull();
  });

  it("doesn't read the owner's own Next, typed under a reply's checklist, as its Next row", () => {
    const text = [
      "─".repeat(60),
      "⏺ Pick some:",
      "  1. [ ] Apple",
      "  2. [ ] Banana",
      "❯ Next",
      "✻ Working…",
      "  space to toggle",
    ].join("\n");
    expect(promptEvidence(blockedPrompt(textScreen(text)))).toBeNull();
    expect(promptDialog(textScreen(text))).toBeNull();
  });

  it("can't answer checkboxes without their Next row or toggle hint in view", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/claude-2.1.353-ask-multi.txt"),
      "utf8",
    );
    // A blank row cuts the Next row off the choices.
    expect(promptDialog(textScreen(text.replace("       Next", "\n       Next")))).toBeNull();
    expect(promptDialog(textScreen(text.replace("space to toggle", "enter to select")))).toBeNull();
  });

  it("doesn't read a Next row under a plain numbered menu", () => {
    const text = [
      "─".repeat(60),
      " Pick one?",
      " ❯ 1. Red",
      "   2. Blue",
      "      Next",
      " esc to cancel",
    ].join("\n");
    const dialog = promptDialog(textScreen(text))!;
    expect(dialog.submit).toBeUndefined();
    expect(dialog.options[1]!.label).toBe("Blue\nNext");
  });
});
