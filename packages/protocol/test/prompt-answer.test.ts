import { describe, expect, it } from "vitest";
import { type PromptDialog, type PromptScreen, promptDialog } from "../src/agent-prompt.js";
import { PromptAnswerSchema } from "../src/inner.js";
import {
  answerFits,
  KEY_DOWN,
  KEY_UP,
  type PromptAnswer,
  PromptAnswerError,
  pastedAnswer,
  typeAnswer,
} from "../src/prompt-answer.js";

function textScreen(rows: string[]): PromptScreen {
  return {
    cursor: { x: 0, y: rows.length - 1 },
    lines: rows.map((t) => ({ r: t ? [{ t }] : [] })) as PromptScreen["lines"],
  };
}

const RULE = "─".repeat(100);

/**
 * A stand-in for Claude Code's AskUserQuestion, drawn as 2.1.353 draws it: the keys it is sent
 * move its highlight, tick its boxes, take typed words and answer, as the real one does.
 */
class FakeQuestion {
  highlight = 0;
  checked: boolean[];
  typed = "";
  keys: string[] = [];
  answered: { checked?: boolean[]; option?: number; text?: string } | null = null;
  constructor(
    readonly labels: string[],
    readonly multi: boolean,
  ) {
    this.checked = labels.map(() => false);
  }
  get rows(): string[] {
    if (this.answered) return ["⏺ Thanks", "", "❯ "];
    const rows = [RULE, "  Ask  Colour ✔   Fruits   Submit", "  Which do you like?"];
    this.labels.forEach((label, i) => {
      const mark = i === this.highlight ? "❯ " : "  ";
      const free = label.startsWith("Type something");
      const shown = free && this.typed ? this.typed : label;
      const box = this.multi ? `[${this.checked[i] ? "✔" : " "}] ` : "";
      rows.push(`  ${mark}${i + 1}. ${box}${shown}`);
      if (!free) rows.push(`         ${label}s`);
    });
    if (this.multi)
      // As Claude Code 2.1.353 draws it: the marker sits left of the choices' numbers.
      rows.push(this.highlight === this.labels.length ? "  ❯    Next" : "       Next");
    // As Claude Code 2.1.353 draws it: on the free-text row the hint is about typing.
    rows.push(
      this.labels[this.highlight]?.startsWith("Type something")
        ? "  ↑/↓ to navigate · enter to confirm · ctrl+g to edit in VS Code · esc to cancel"
        : "  ↑/↓ to navigate · space to toggle · esc to cancel",
    );
    return rows;
  }
  screen = () => textScreen(this.rows);
  dialog = () => promptDialog(this.screen())!;
  io = {
    send: async (keys: string) => {
      this.keys.push(keys);
      const last = this.multi ? this.labels.length : this.labels.length - 1;
      const free = this.labels[this.highlight]?.startsWith("Type something");
      if (keys === KEY_DOWN) this.highlight = Math.min(last, this.highlight + 1);
      else if (keys === KEY_UP) this.highlight = Math.max(0, this.highlight - 1);
      else if (keys === " " && this.multi && this.highlight < this.labels.length && !free)
        this.checked[this.highlight] = !this.checked[this.highlight];
      else if (keys.startsWith("\x1b[200~") && free) {
        this.typed += keys.slice(6, -6);
        // As Claude Code 2.1.353 does: words in a multi-select's free-text row tick it.
        if (this.multi) this.checked[this.highlight] = this.typed.length > 0;
      } else if (keys === "\r")
        this.answered = this.multi
          ? { checked: [...this.checked] }
          : { option: this.highlight, text: this.typed };
      else if (/^[1-9]$/.test(keys) && !this.multi) this.answered = { option: Number(keys) - 1 };
    },
    read: async () => this.screen(),
  };
}

const FRUITS = ["Apple", "Banana", "Cherry", "Type something else"];

describe("a multi-select answered from the phone", () => {
  it("ticks exactly the chosen boxes, then presses Next and nothing else", async () => {
    const fake = new FakeQuestion(FRUITS, true);
    await typeAnswer(fake.dialog(), { kind: "multi", digits: ["1", "3"] }, fake.io, {
      pollMs: 1,
    });
    expect(fake.answered).toEqual({ checked: [true, false, true, false] });
    expect(fake.keys).toEqual([" ", KEY_DOWN, KEY_DOWN, " ", KEY_DOWN, KEY_DOWN, "\r"]);
    // Enter is the last key, and the only one.
    expect(fake.keys.filter((k) => k === "\r")).toHaveLength(1);
  });

  it("unticks a box ticked in the terminal that the owner left off", async () => {
    const fake = new FakeQuestion(FRUITS, true);
    fake.checked[1] = true;
    fake.highlight = 2;
    await typeAnswer(fake.dialog(), { kind: "multi", digits: [] }, fake.io, { pollMs: 1 });
    expect(fake.answered).toEqual({ checked: [false, false, false, false] });
    expect(fake.keys[0]).toBe(KEY_UP);
  });

  it("never presses Next when a box doesn't tick", async () => {
    const fake = new FakeQuestion(FRUITS, true);
    const send = fake.io.send;
    fake.io.send = async (keys) => (keys === " " ? void fake.keys.push(keys) : send(keys));
    await expect(
      typeAnswer(fake.dialog(), { kind: "multi", digits: ["2"] }, fake.io, {
        pollMs: 1,
        settleMs: 20,
      }),
    ).rejects.toMatchObject({ typed: true, message: "toggle-failed" });
    expect(fake.keys).not.toContain("\r");
    expect(fake.answered).toBeNull();
  });

  it("stops, without Enter, when another question replaces it midway", async () => {
    const fake = new FakeQuestion(FRUITS, true);
    const start = fake.dialog();
    const send = fake.io.send;
    fake.io.send = async (keys) => {
      await send(keys);
      if (keys === KEY_DOWN) fake.labels[0] = "Pear";
    };
    await expect(
      typeAnswer(start, { kind: "multi", digits: ["3"] }, fake.io, { pollMs: 1, settleMs: 20 }),
    ).rejects.toBeInstanceOf(PromptAnswerError);
    expect(fake.keys).not.toContain("\r");
  });

  it("types the owner's words into Type something else, which ticks it, then Next", async () => {
    const fake = new FakeQuestion(FRUITS, true);
    await typeAnswer(
      fake.dialog(),
      { kind: "multi", digits: ["2"], text: "Mango please" },
      fake.io,
      { pollMs: 1 },
    );
    expect(fake.answered).toEqual({ checked: [false, true, false, true] });
    expect(fake.typed).toBe("Mango please");
    expect(fake.keys).toEqual([
      KEY_DOWN,
      " ",
      KEY_DOWN,
      KEY_DOWN,
      pastedAnswer("Mango please"),
      KEY_DOWN,
      "\r",
    ]);
  });

  it("never presses Next when the words don't tick their row", async () => {
    const fake = new FakeQuestion(FRUITS, true);
    const send = fake.io.send;
    fake.io.send = async (keys) =>
      keys.startsWith("\x1b[200~") ? void fake.keys.push(keys) : send(keys);
    await expect(
      typeAnswer(fake.dialog(), { kind: "multi", digits: [], text: "Mango" }, fake.io, {
        pollMs: 1,
        settleMs: 20,
      }),
    ).rejects.toMatchObject({ typed: true, message: "text-not-shown" });
    expect(fake.keys).not.toContain("\r");
    expect(fake.answered).toBeNull();
  });

  it("only adds words to an empty free-text row", () => {
    const fake = new FakeQuestion(FRUITS, true);
    expect(answerFits(fake.dialog(), { kind: "multi", digits: [], text: "Mango" })).toBe(true);
    expect(answerFits(fake.dialog(), { kind: "multi", digits: [], text: " \n " })).toBe(false);
    fake.checked[3] = true;
    expect(answerFits(fake.dialog(), { kind: "multi", digits: [], text: "Mango" })).toBe(false);
    const single = new FakeQuestion(FRUITS, false);
    expect(answerFits(single.dialog(), { kind: "multi", digits: [], text: "Mango" })).toBe(false);
  });

  it("refuses a digit on a multi-select, where a digit would tick a box", () => {
    const dialog = new FakeQuestion(FRUITS, true).dialog();
    expect(answerFits(dialog, { kind: "choose", digit: "1" })).toBe(false);
    // Nor the box that takes words, nor a box that isn't there.
    expect(answerFits(dialog, { kind: "multi", digits: ["4"] })).toBe(false);
    expect(answerFits(dialog, { kind: "multi", digits: ["7"] })).toBe(false);
    expect(answerFits(dialog, { kind: "multi", digits: ["1", "1"] })).toBe(false);
  });
});

describe("a single choice answered from the phone", () => {
  it("is its digit alone", async () => {
    const fake = new FakeQuestion(FRUITS, false);
    await typeAnswer(fake.dialog(), { kind: "choose", digit: "2" }, fake.io);
    expect(fake.keys).toEqual(["2"]);
    expect(fake.answered).toEqual({ option: 1 });
  });

  it("types the owner's words into Type something else, then Enter", async () => {
    const fake = new FakeQuestion(FRUITS, false);
    await typeAnswer(fake.dialog(), { kind: "text", digit: "4", text: "Mango\nplease" }, fake.io, {
      pollMs: 1,
    });
    expect(fake.keys).toEqual([KEY_DOWN, KEY_DOWN, KEY_DOWN, pastedAnswer("Mango please"), "\r"]);
    expect(fake.answered).toEqual({ option: 3, text: "Mango please" });
  });

  it("doesn't press Enter when the words don't show", async () => {
    const fake = new FakeQuestion(FRUITS, false);
    const send = fake.io.send;
    fake.io.send = async (keys) =>
      keys.startsWith("\x1b[200~") ? void fake.keys.push(keys) : send(keys);
    await expect(
      typeAnswer(fake.dialog(), { kind: "text", digit: "4", text: "Mango" }, fake.io, {
        pollMs: 1,
        settleMs: 20,
      }),
    ).rejects.toMatchObject({ message: "text-not-shown" });
    expect(fake.keys).not.toContain("\r");
  });

  it("doesn't press Enter when the field kept only part of the words", async () => {
    const fake = new FakeQuestion(FRUITS, false);
    const send = fake.io.send;
    fake.io.send = async (keys) =>
      send(keys.startsWith("\x1b[200~") ? `${keys.slice(0, 10)}\x1b[201~` : keys);
    await expect(
      typeAnswer(fake.dialog(), { kind: "text", digit: "4", text: "Mango and kiwi" }, fake.io, {
        pollMs: 1,
        settleMs: 20,
      }),
    ).rejects.toMatchObject({ message: "text-not-shown" });
    expect(fake.keys).not.toContain("\r");
  });

  it("only takes words on the choice that asks for them", () => {
    const dialog = new FakeQuestion(FRUITS, false).dialog();
    expect(answerFits(dialog, { kind: "text", digit: "1", text: "x" })).toBe(false);
    expect(answerFits(dialog, { kind: "choose", digit: "4" })).toBe(false);
    expect(answerFits(dialog, { kind: "text", digit: "4", text: "  " })).toBe(false);
  });
});

/** Claude Code's Bash permission, whose Tab opens a field for words on the highlighted choice. */
class FakePermission {
  highlight = 0;
  amending: string | null = null;
  keys: string[] = [];
  answered: { option: number; text?: string } | null = null;
  readonly labels = ["Yes", "Yes, and always allow access to /tmp from this project", "No"];
  get rows(): string[] {
    if (this.answered) return ["⏺ Ok", "", "❯ "];
    const rows = [RULE, " Bash command", "   touch a.txt", " Do you want to proceed?"];
    this.labels.forEach((label, i) => {
      const words = i === this.highlight && this.amending !== null ? `, ${this.amending}` : "";
      rows.push(` ${i === this.highlight ? "❯ " : "  "}${i + 1}. ${label}${words}`);
    });
    rows.push(" tab to amend · esc to cancel");
    return rows;
  }
  dialog = () => promptDialog(textScreen(this.rows))!;
  io = {
    send: async (keys: string) => {
      this.keys.push(keys);
      if (keys === KEY_DOWN) this.highlight = Math.min(2, this.highlight + 1);
      else if (keys === KEY_UP) this.highlight = Math.max(0, this.highlight - 1);
      else if (keys === "\t") this.amending = "";
      else if (keys.startsWith("\x1b[200~") && this.amending !== null)
        this.amending += keys.slice(6, -6);
      else if (keys === "\r")
        this.answered = {
          option: this.highlight,
          ...(this.amending !== null && { text: this.amending }),
        };
    },
    read: async () => textScreen(this.rows),
  };
}

describe("a permission answered from the phone", () => {
  it("says No with the owner's words: down to No, Tab, the words, Enter", async () => {
    const fake = new FakePermission();
    const dialog = fake.dialog();
    expect(dialog.options.map((o) => o.role)).toEqual(["primary", "allow-more", "deny"]);
    await typeAnswer(dialog, { kind: "amend", digit: "3", text: "use touch -c" }, fake.io, {
      pollMs: 1,
    });
    expect(fake.keys).toEqual([KEY_DOWN, KEY_DOWN, "\t", pastedAnswer("use touch -c"), "\r"]);
    expect(fake.answered).toEqual({ option: 2, text: "use touch -c" });
  });

  it("types no words and no Enter when the permission closes after Tab", async () => {
    const fake = new FakePermission();
    const send = fake.io.send;
    fake.io.send = async (keys) => {
      await send(keys);
      if (keys === "\t") fake.answered = { option: -1 };
    };
    await expect(
      typeAnswer(fake.dialog(), { kind: "amend", digit: "3", text: "stop" }, fake.io, {
        pollMs: 1,
        settleMs: 20,
      }),
    ).rejects.toMatchObject({ typed: true, message: "amend-not-open" });
    expect(fake.keys).toEqual([KEY_DOWN, KEY_DOWN, "\t"]);
  });

  it("never amends a Yes, which would approve", () => {
    const dialog = new FakePermission().dialog();
    expect(answerFits(dialog, { kind: "amend", digit: "1", text: "careful" })).toBe(false);
    const plain: PromptDialog = { ...dialog, amend: undefined };
    expect(answerFits(plain, { kind: "amend", digit: "3", text: "x" })).toBe(false);
  });

  it("answers Esc with Esc alone", async () => {
    const fake = new FakePermission();
    await typeAnswer(fake.dialog(), { kind: "esc" }, fake.io);
    expect(fake.keys).toEqual(["\x1b"]);
  });
});

describe("the answer on the wire", () => {
  it("carries each kind of answer, and nothing that isn't one", () => {
    const answers: PromptAnswer[] = [
      { kind: "choose", digit: "1" },
      { kind: "esc" },
      { kind: "text", digit: "4", text: "Mango" },
      { kind: "amend", digit: "3", text: "no" },
      { kind: "multi", digits: ["1", "3"] },
      { kind: "multi", digits: [] },
      { kind: "multi", digits: ["2"], text: "Mango" },
    ];
    for (const answer of answers) expect(PromptAnswerSchema.parse(answer)).toEqual(answer);
    expect(PromptAnswerSchema.safeParse({ kind: "choose", digit: "0" }).success).toBe(false);
    expect(PromptAnswerSchema.safeParse({ kind: "text", digit: "1", text: "" }).success).toBe(
      false,
    );
    expect(PromptAnswerSchema.safeParse({ kind: "multi", digits: [], text: "" }).success).toBe(
      false,
    );
    expect(PromptAnswerSchema.safeParse({ kind: "keys", keys: "\r" }).success).toBe(false);
  });

  it("pastes the owner's words on one line with no control characters", () => {
    expect(pastedAnswer("a\r\nb\x1b[201~c\x03")).toBe("\x1b[200~a b[201~c\x1b[201~");
  });
});
