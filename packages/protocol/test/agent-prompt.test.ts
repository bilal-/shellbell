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
    for (const vector of vectors.filter((v) => v.evidence === null))
      expect(promptDialog(vector.screen), vector.name).toBeNull();
  });

  it("answers the y/n prompts the waiting check reads with Yes and No", () => {
    for (const vector of vectors.filter((v) => v.evidence === "yes-no"))
      expect(promptDialog(vector.screen)?.kind, vector.name).toBe("yes-no");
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

describe("Claude Code 2.1.353's dialogs taller than the screen, captured in a plain pty", () => {
  it("reads every choice of a Bash permission whose command runs off the top", () => {
    const tall = screen("claude-2.1.353-bash-tall.txt");
    const dialog = promptDialog(tall)!;
    expect(dialog.kind).toBe("permission");
    expect(dialog.hiddenAbove).toBe(26);
    expect(dialog.options.map((o) => [o.digit, o.role])).toEqual([
      ["1", "primary"],
      ["2", "allow-more"],
      ["3", "allow-more"],
      ["4", "deny"],
    ]);
    expect(dialog.amend).toBe(true);
    // The end of the command shows, and how much is cut off is part of what must match.
    expect(dialog.body).toContain("touch out-40.txt");
    expect(dialog.body.at(-1)).toBe("Do you want to proceed?");
    expect(dialog.key).toContain("↑ 26 more lines");
    expect(promptEvidence(blockedPrompt(tall))).toBe("menu");
  });

  it("doesn't let a command with a different cut-off length match", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/claude-2.1.353-bash-tall.txt"),
      "utf8",
    );
    const other = promptDialog(textScreen(text.replace("↑ 26 more lines", "↑ 27 more lines")))!;
    expect(other.key).not.toBe(promptDialog(textScreen(text))!.key);
  });

  it("reads the same dialog on a 13-row screen, and a big Edit diff", () => {
    expect(promptDialog(screen("claude-2.1.353-bash-tall-13rows.txt"))?.options).toHaveLength(4);
    const edit = promptDialog(screen("claude-2.1.353-edit-tall.txt"))!;
    expect(edit.kind).toBe("permission");
    expect(edit.body.at(-1)).toBe("Do you want to make this edit to data.py?");
    expect(edit.hiddenAbove).toBe(72);
    expect(edit.options.map((o) => o.label)).toEqual([
      "Yes",
      "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this\nsession (shift+tab)",
      "No",
    ]);
  });

  it.each([
    "claude-2.1.353-bash-tall-cut-11rows.txt",
    "claude-2.1.353-bash-tall-cut-10rows.txt",
    "claude-2.1.353-bash-tall-cut-9rows.txt",
  ])("offers no choices when some are cut off below (%s), but says it waits", (name) => {
    const cut = screen(name);
    expect(promptDialog(cut)).toBeNull();
    const prompt = blockedPrompt(cut);
    expect(prompt.options).toBeNull();
    expect(prompt.clipped).toBe(true);
    expect(promptEvidence(prompt)).toBe("menu");
    expect(prompt.question).toBe("Do you want to proceed?");
  });
});

describe("Claude Code 2.1.353's No, and tell Claude what to do differently", () => {
  it("reads No highlighted, with Tab to amend, as answerable", () => {
    const dialog = promptDialog(screen("claude-2.1.353-bash-tall-no-highlighted.txt"))!;
    expect(dialog.highlighted).toBe(3);
    expect(dialog.amend).toBe(true);
    expect(dialog.editing).toBeUndefined();
  });

  it("reads the field Tab opens, empty and with words, as the agent's own field", () => {
    const open = promptDialog(screen("claude-2.1.353-bash-tall-amend-open.txt"))!;
    expect(open.options[3]).toMatchObject({
      label: "No, and tell Claude what to do differently",
      role: "deny-feedback",
    });
    expect(open.editing).toBe(true);
    expect(open.amend).toBeUndefined();
    const typed = promptDialog(screen("claude-2.1.353-bash-tall-amend-typed.txt"))!;
    expect(typed.options[3]!.label).toBe("No, use one touch per file instead");
    expect(typed.editing).toBe(true);
    // The same question as before Tab: an answer typed into it is still matched.
    expect(typed.body).toEqual(open.body);
  });

  it("doesn't read Codex's own No, and tell Codex as a field being typed in", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/codex-0.172.0-exec.txt"),
      "utf8",
    )
      .replace("› 1. Yes, proceed", "  1. Yes, proceed")
      .replace("  3. No, and tell", "› 3. No, and tell");
    const dialog = promptDialog(textScreen(text))!;
    expect(dialog.highlighted).toBe(2);
    expect(dialog.editing).toBeUndefined();
  });

  it("finds no prompt once the denied dialog is gone and the composer is back", () => {
    const after = screen("claude-2.1.353-bash-denied-scrollback.txt");
    expect(promptDialog(after)).toBeNull();
    expect(promptEvidence(blockedPrompt(after))).toBeNull();
  });
});

describe("Claude Code 2.1.353's plan approval", () => {
  it("reads its three choices, the last a field for what to change", () => {
    const plan = screen("claude-2.1.353-plan.txt");
    const dialog = promptDialog(plan)!;
    expect(dialog.kind).toBe("plan");
    expect(dialog.body).toEqual(["Would you like to proceed?"]);
    expect(dialog.options.map((o) => [o.label, o.description, o.role])).toEqual([
      ["Yes, and use auto mode", undefined, "primary"],
      ["Yes, manually approve edits", undefined, "allow-more"],
      ["Tell Claude what to change", "shift+tab to approve with this feedback", "free-text"],
    ]);
    expect(dialog.highlighted).toBe(0);
    // The end of the plan is part of what must match, so another plan can't take the answer.
    expect(dialog.key).toContain("1830.");
    expect(blockedPrompt(plan).question).toBe("Would you like to proceed?");
  });

  it("keeps the field's role while it is highlighted and holds the owner's words", () => {
    const highlighted = promptDialog(screen("claude-2.1.353-plan-feedback-highlighted.txt"))!;
    expect(highlighted.highlighted).toBe(2);
    expect(highlighted.options[2]!.role).toBe("free-text");
    const typed = promptDialog(screen("claude-2.1.353-plan-feedback-typed.txt"))!;
    expect(typed.options[2]).toMatchObject({ label: "also add a test", role: "free-text" });
    expect(typed.kind).toBe("plan");
    // Words already in the field are the terminal's: more from the phone would join them.
    expect(typed.editing).toBe(true);
    expect(highlighted.editing).toBeUndefined();
  });

  it("reads it on a short screen, where the plan runs off the top", () => {
    const dialog = promptDialog(screen("claude-2.1.353-plan-20rows.txt"))!;
    expect(dialog.kind).toBe("plan");
    expect(dialog.options).toHaveLength(3);
  });

  it("doesn't read the plan's own numbered steps as a menu", () => {
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/claude-2.1.353-plan-20rows.txt"),
      "utf8",
    );
    const steps = text.slice(0, text.indexOf("  ────"));
    expect(promptDialog(textScreen(steps))).toBeNull();
    expect(promptEvidence(blockedPrompt(textScreen(steps)))).toBeNull();
  });
});

describe("yes or no", () => {
  it("reads Claude Code 2.1.353's trust prompt, whose choices have no digits", () => {
    const trust = screen("claude-2.1.353-trust.txt");
    const dialog = promptDialog(trust)!;
    expect(dialog.kind).toBe("trust");
    expect(dialog.unnumbered).toBe(true);
    expect(dialog.options.map((o) => [o.digit, o.label, o.role])).toEqual([
      ["1", "No, exit", "deny"],
      ["2", "Yes, I trust this folder", "primary"],
    ]);
    expect(dialog.highlighted).toBe(0);
    expect(dialog.body[0]).toBe("Trust this folder?");
    const prompt = blockedPrompt(trust);
    expect(promptEvidence(prompt)).toBe("menu");
    expect(prompt.trust).toBe("Trust this folder?");
    expect(promptDialog(screen("claude-2.1.353-trust-yes-highlighted.txt"))!.highlighted).toBe(1);
  });

  it("reads a shell's [y/N] line prompt and a one-key (y/n) prompt on the cursor row", () => {
    const line = promptDialog(screen("bash-shell-yn-line.txt"))!;
    expect(line.kind).toBe("yes-no");
    expect(line.body).toEqual([
      "Found 3 files that would be replaced:",
      "out-01.txt",
      "out-02.txt",
      "Overwrite them? [y/N]",
    ]);
    expect(line.options.map((o) => [o.label, o.role])).toEqual([
      ["Yes", "primary"],
      ["No", "deny"],
    ]);
    expect(line.reply).toEqual({ yes: "y", no: "n" });
    expect(promptDialog(screen("bash-shell-yn-key.txt"))!.body.at(-1)).toBe(
      "Delete the backup too? (y/n)",
    );
  });

  it("finds nothing once the prompt is answered, or above the cursor", () => {
    expect(promptDialog(screen("bash-shell-yn-line-typed.txt"))).toBeNull();
    expect(promptDialog(screen("bash-shell-yn-key-done.txt"))).toBeNull();
    const text = readFileSync(
      join(import.meta.dirname, "fixtures/prompt-screens/bash-shell-yn-line.txt"),
      "utf8",
    );
    expect(promptDialog(textScreen(`${text}\nmore output`))).toBeNull();
  });

  it("finds nothing in the agent's composer holding the owner's own [y/N]", () => {
    for (const composer of ["❯ should I delete it? [y/N]", "› ok? (y/n)"]) {
      const typed = textScreen(["⏺ Done.", "", "─".repeat(60), composer].join("\n"));
      expect(promptDialog(typed)).toBeNull();
      expect(promptEvidence(blockedPrompt(typed))).toBeNull();
    }
  });
});

describe("screens that must not raise a card", () => {
  it.each([
    "claude-2.1.353-user-numbered-list.txt",
    "claude-2.1.353-reply-checklist.txt",
    "codex-0.173-reply-numbered-list.txt",
    "codex-0.173-user-numbered-list.txt",
    "claude-2.1.353-bash-denied-scrollback.txt",
  ])("%s", (name) => {
    expect(promptDialog(screen(name))).toBeNull();
    expect(promptEvidence(blockedPrompt(screen(name)))).toBeNull();
  });

  it("a reply's numbered list with the cursor in the composer below it", () => {
    const reply = [
      "⏺ Here are the steps:",
      "  1. Install it",
      "  2. Run it",
      "",
      "─".repeat(60),
      "❯ 1. and then?",
      "─".repeat(60),
    ].join("\n");
    expect(promptDialog(screenAt(reply, 5))).toBeNull();
    expect(promptEvidence(blockedPrompt(screenAt(reply, 5)))).toBeNull();
  });
});

function screenAt(text: string, y: number): PromptScreen {
  return { ...textScreen(text), cursor: { x: 0, y } };
}

describe("reader findings from review, each on a synthetic screen", () => {
  const fixtureText = (name: string) =>
    readFileSync(join(import.meta.dirname, "fixtures/prompt-screens", name), "utf8").replace(
      /\n+$/,
      "",
    );

  it("keeps the plan's field open while its words hold a double space", () => {
    const text = fixtureText("claude-2.1.353-plan-feedback-typed.txt").replace(
      "❯ 3. also add a test",
      "❯ 3. Fix the totals.  Then add a test",
    );
    const dialog = promptDialog(textScreen(text))!;
    expect(dialog.kind).toBe("plan");
    expect(dialog.options[2]!.role).toBe("free-text");
    expect(dialog.editing).toBe(true);
  });

  it("finds no y/n prompt in a wrapped draft in the agent's composer", () => {
    for (const marker of ["❯", "›"]) {
      const draft = textScreen(
        [
          "⏺ Done.",
          "",
          "─".repeat(60),
          `${marker} Update the deploy script so that it asks`,
          "  Continue? [y/N]",
        ].join("\n"),
      );
      expect(promptDialog(draft)).toBeNull();
      expect(promptEvidence(blockedPrompt(draft))).toBeNull();
    }
  });

  it("still reads a program's y/n prompt under output quoted with >", () => {
    const quoted = textScreen(
      ["$ ./replace.sh", "> out-01.txt exists", "Overwrite it? [y/N]"].join("\n"),
    );
    expect(promptDialog(quoted)?.kind).toBe("yes-no");
    expect(promptEvidence(blockedPrompt(quoted))).toBe("yes-no");
  });

  it("raises no trust card for a trust prompt already answered above the composer", () => {
    const answered = textScreen(
      [fixtureText("claude-2.1.353-trust.txt"), "", "─".repeat(100), "❯ ", "─".repeat(100)].join(
        "\n",
      ),
    );
    expect(promptDialog(answered)).toBeNull();
    expect(promptEvidence(blockedPrompt(answered))).toBeNull();
  });

  it("reads the trust prompt of an agent started from a shell whose prompt is ❯", () => {
    const launched = textScreen(`❯ claude\n${fixtureText("claude-2.1.353-trust.txt")}`);
    const dialog = promptDialog(launched)!;
    expect(dialog?.kind).toBe("trust");
    expect(dialog.options.map((o) => o.label)).toEqual(["No, exit", "Yes, I trust this folder"]);
    const prompt = blockedPrompt(launched);
    expect(promptEvidence(prompt)).toBe("menu");
    expect(prompt.options?.map((o) => o.label)).toEqual(["No, exit", "Yes, I trust this folder"]);
  });

  it("reads Codex's wrapped No by its (esc) hint on the row it wraps to", () => {
    const narrow = fixtureText("codex-0.173-exec-curl.txt")
      .replace("› 1. Yes, proceed (y)", "  1. Yes, proceed (y)")
      .replace(
        "  3. No, and tell Codex what to do differently (esc)",
        "› 3. No, and tell Codex what to do\n     differently (esc)",
      );
    const dialog = promptDialog(textScreen(narrow))!;
    expect(dialog.highlighted).toBe(2);
    expect(dialog.options[2]).toMatchObject({
      label: "No, and tell Codex what to do\ndifferently",
      role: "deny-feedback",
    });
    expect(dialog.editing).toBeUndefined();
  });
});

it("sees no question while a password is asked for", () => {
  const menu = readFileSync(
    join(import.meta.dirname, "fixtures/prompt-screens/claude-2.1.353-bash.txt"),
    "utf8",
  ).trimEnd();
  expect(promptDialog(textScreen(menu))).not.toBeNull();
  const asks = textScreen(`${menu}\n[sudo] password for me: `);
  expect(promptDialog(asks)).toBeNull();
  // Wherever a program left the cursor.
  expect(promptDialog({ ...asks, cursor: { x: 0, y: 0 } })).toBeNull();
  expect(promptDialog(textScreen("Save password (y/n):"))).toBeNull();
});
