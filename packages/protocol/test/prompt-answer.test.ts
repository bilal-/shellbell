import { readFileSync } from "node:fs";
import { join } from "node:path";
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
      { kind: "instead", digit: "3", text: "use HEAD instead" },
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

/**
 * Claude Code 2.1.353's permission taller than the screen, as captured in a plain pty: the end of
 * the command, the choices, "↑ 26 more lines", and its hint. Tab on No turns the No row into the
 * agent's own field ("No, and tell Claude what to do differently", then the words typed) and
 * drops "tab to amend" from the hint; a digit typed then goes into the field.
 */
class FakeTallPermission {
  highlight = 0;
  amending: string | null = null;
  keys: string[] = [];
  answered: { option: number; text?: string } | null = null;
  readonly labels = ["Yes", "Yes, and don't ask again for touch commands", "No"];
  get rows(): string[] {
    if (this.answered) return ["⏺ Ok", "", RULE, "❯ ", RULE];
    const rows = Array.from({ length: 20 }, (_, i) => ` │ touch out-${i + 21}.txt`);
    rows.push("╌".repeat(100), "", " Do you want to proceed?");
    this.labels.forEach((label, i) => {
      const shown =
        i === 2 && this.amending !== null
          ? this.amending
            ? `No, ${this.amending}`
            : "No, and tell Claude what to do differently"
          : label;
      rows.push(` ${i === this.highlight ? "❯ " : "  "}${i + 1}. ${shown}`);
    });
    rows.push(" ↑ 26 more lines");
    rows.push(
      this.amending === null
        ? " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel"
        : " ctrl+x r to report unwanted prompt · esc to cancel",
    );
    return rows;
  }
  dialog = () => promptDialog(textScreen(this.rows))!;
  io = {
    send: async (keys: string) => {
      this.keys.push(keys);
      if (this.amending !== null) {
        if (keys.startsWith("\x1b[200~")) this.amending += keys.slice(6, -6);
        else if (keys === "\r") this.answered = { option: 2, text: this.amending };
        else if (keys !== "\t") this.amending += keys;
        return;
      }
      if (keys === KEY_DOWN) this.highlight = Math.min(2, this.highlight + 1);
      else if (keys === KEY_UP) this.highlight = Math.max(0, this.highlight - 1);
      else if (keys === "\t" && this.highlight === 2) this.amending = "";
      else if (keys === "\r") this.answered = { option: this.highlight };
      else if (/^[1-3]$/.test(keys)) this.answered = { option: Number(keys) - 1 };
    },
    read: async () => textScreen(this.rows),
  };
}

describe("a permission taller than the screen, answered from the phone", () => {
  it("takes a digit, like one that fits", async () => {
    const fake = new FakeTallPermission();
    expect(fake.dialog().hiddenAbove).toBe(26);
    await typeAnswer(fake.dialog(), { kind: "choose", digit: "1" }, fake.io);
    expect(fake.keys).toEqual(["1"]);
    expect(fake.answered).toEqual({ option: 0 });
  });

  it("says No with the owner's words in the field Tab opens, then Enter", async () => {
    const fake = new FakeTallPermission();
    await typeAnswer(
      fake.dialog(),
      { kind: "amend", digit: "3", text: "use one touch per file" },
      fake.io,
      { pollMs: 1 },
    );
    expect(fake.keys).toEqual([
      KEY_DOWN,
      KEY_DOWN,
      "\t",
      pastedAnswer("use one touch per file"),
      "\r",
    ]);
    expect(fake.answered).toEqual({ option: 2, text: "use one touch per file" });
  });

  it("takes only Esc while the field is open in the terminal, where a digit would be typed", async () => {
    const fake = new FakeTallPermission();
    fake.highlight = 2;
    fake.amending = "";
    const dialog = fake.dialog();
    expect(dialog.editing).toBe(true);
    expect(answerFits(dialog, { kind: "choose", digit: "1" })).toBe(false);
    expect(answerFits(dialog, { kind: "amend", digit: "3", text: "x" })).toBe(false);
    await expect(typeAnswer(dialog, { kind: "choose", digit: "1" }, fake.io)).rejects.toMatchObject(
      { typed: false, message: "answer-does-not-fit" },
    );
    expect(fake.keys).toEqual([]);
    expect(answerFits(dialog, { kind: "esc" })).toBe(true);
  });
});

/** Claude Code 2.1.353's plan approval: its third choice is a field for what to change. */
class FakePlan {
  highlight = 0;
  typed = "";
  keys: string[] = [];
  answered: { option: number; text?: string } | null = null;
  readonly labels = ["Yes, and use auto mode", "Yes, manually approve edits"];
  get rows(): string[] {
    if (this.answered) return ["⏺ Ok", "", RULE, "❯ ", RULE];
    const rows = [
      "  ╌".padEnd(60, "╌"),
      "   1. Append total() to data.py.",
      "   2. Verify it prints 1830.",
      "  ╌".padEnd(60, "╌"),
      "",
      `  ${RULE.slice(0, 96)}`,
      "   Would you like to proceed?",
      "",
    ];
    [...this.labels, this.typed || "Tell Claude what to change"].forEach((label, i) => {
      rows.push(`   ${i === this.highlight ? "❯ " : "  "}${i + 1}. ${label}`);
    });
    rows.push("        shift+tab to approve with this feedback", "");
    rows.push("   ctrl+g to edit in VS Code · …plan-file.md · esc to cancel");
    return rows;
  }
  dialog = () => promptDialog(textScreen(this.rows))!;
  io = {
    send: async (keys: string) => {
      this.keys.push(keys);
      if (keys === KEY_DOWN) this.highlight = Math.min(2, this.highlight + 1);
      else if (keys === KEY_UP) this.highlight = Math.max(0, this.highlight - 1);
      else if (keys.startsWith("\x1b[200~") && this.highlight === 2)
        this.typed += keys.slice(6, -6);
      else if (keys === "\r")
        this.answered = { option: this.highlight, ...(this.typed && { text: this.typed }) };
      else if (/^[1-3]$/.test(keys) && this.highlight !== 2)
        this.answered = { option: Number(keys) - 1 };
    },
    read: async () => textScreen(this.rows),
  };
}

describe("a plan approved from the phone", () => {
  it("approves with the chosen Yes's digit", async () => {
    const fake = new FakePlan();
    expect(fake.dialog().kind).toBe("plan");
    await typeAnswer(fake.dialog(), { kind: "choose", digit: "2" }, fake.io);
    expect(fake.answered).toEqual({ option: 1 });
  });

  it("keeps planning with the owner's words: down to the field, the words, Enter", async () => {
    const fake = new FakePlan();
    await typeAnswer(
      fake.dialog(),
      { kind: "text", digit: "3", text: "also add a test" },
      fake.io,
      { pollMs: 1 },
    );
    expect(fake.keys).toEqual([KEY_DOWN, KEY_DOWN, pastedAnswer("also add a test"), "\r"]);
    expect(fake.answered).toEqual({ option: 2, text: "also add a test" });
  });

  it("takes no digit for the field, which would only type it there", () => {
    expect(answerFits(new FakePlan().dialog(), { kind: "choose", digit: "3" })).toBe(false);
  });
});

/** Claude Code 2.1.353's trust prompt: two choices with no digits, the highlight and Enter. */
class FakeTrust {
  highlight = 0;
  keys: string[] = [];
  answered: number | null = null;
  get rows(): string[] {
    if (this.answered !== null) return ["Claude Code v2.1.353", "", RULE, "❯ ", RULE];
    return [
      RULE,
      " Trust this folder?",
      "",
      " /tmp/sb-fixture/project",
      "",
      " Files here can run code without asking. Learn more",
      "",
      ` ${this.highlight === 0 ? "❯ " : "  "}No, exit`,
      ` ${this.highlight === 1 ? "❯ " : "  "}Yes, I trust this folder`,
      "",
      " enter to confirm · esc to cancel",
    ];
  }
  dialog = () => promptDialog(textScreen(this.rows))!;
  io = {
    send: async (keys: string) => {
      this.keys.push(keys);
      if (keys === KEY_DOWN) this.highlight = Math.min(1, this.highlight + 1);
      else if (keys === KEY_UP) this.highlight = Math.max(0, this.highlight - 1);
      else if (keys === "\r") this.answered = this.highlight;
    },
    read: async () => textScreen(this.rows),
  };
}

describe("a trust prompt without digits, answered from the phone", () => {
  it("moves the highlight to Yes, then Enter", async () => {
    const fake = new FakeTrust();
    await typeAnswer(fake.dialog(), { kind: "choose", digit: "2" }, fake.io, { pollMs: 1 });
    expect(fake.keys).toEqual([KEY_DOWN, "\r"]);
    expect(fake.answered).toBe(1);
  });

  it("presses only Enter for the highlighted No", async () => {
    const fake = new FakeTrust();
    await typeAnswer(fake.dialog(), { kind: "choose", digit: "1" }, fake.io, { pollMs: 1 });
    expect(fake.keys).toEqual(["\r"]);
    expect(fake.answered).toBe(0);
  });

  it("never presses Enter when the highlight doesn't move", async () => {
    const fake = new FakeTrust();
    const send = fake.io.send;
    fake.io.send = async (keys) => (keys === KEY_DOWN ? void fake.keys.push(keys) : send(keys));
    await expect(
      typeAnswer(fake.dialog(), { kind: "choose", digit: "2" }, fake.io, {
        pollMs: 1,
        settleMs: 20,
      }),
    ).rejects.toMatchObject({ typed: true, message: "highlight-stuck" });
    expect(fake.keys).not.toContain("\r");
  });
});

/**
 * A shell's y/n prompt, as bash's `read` draws it in a plain pty: a line prompt echoes the key
 * and waits for Enter; a one-key prompt (`read -n1`) echoes it and moves on at once.
 */
class FakeYesNo {
  typed = "";
  keys: string[] = [];
  done: string | null = null;
  constructor(readonly oneKey: boolean) {}
  get rows(): string[] {
    const prompt = this.oneKey ? "Delete the backup too? (y/n) " : "Overwrite them? [y/N] ";
    const rows = ["$ ./replace.sh", "Found 3 files that would be replaced:", "  out-01.txt"];
    rows.push(`${prompt}${this.typed}`);
    if (this.done !== null) rows.push(`answer: ${this.done}`, "$ ");
    return rows;
  }
  io = {
    send: async (keys: string) => {
      this.keys.push(keys);
      if (this.done !== null) return;
      if (keys === "\r") this.done = this.typed;
      else {
        this.typed += keys;
        if (this.oneKey) this.done = this.typed;
      }
    },
    read: async () => {
      const rows = this.rows;
      return { ...textScreen(rows), cursor: { x: 0, y: rows.length - 1 } };
    },
  };
  dialog = () => promptDialog(textScreen(this.rows))!;
}

describe("a y/n prompt answered from the phone", () => {
  it("types y, then Enter once the line prompt shows it", async () => {
    const fake = new FakeYesNo(false);
    expect(fake.dialog().kind).toBe("yes-no");
    await typeAnswer(fake.dialog(), { kind: "choose", digit: "1" }, fake.io, {
      pollMs: 1,
      echoMs: 5,
    });
    expect(fake.keys).toEqual(["y", "\r"]);
    expect(fake.done).toBe("y");
  });

  it("types n alone on a prompt that takes one key and moves on", async () => {
    const fake = new FakeYesNo(true);
    await typeAnswer(fake.dialog(), { kind: "choose", digit: "2" }, fake.io, {
      pollMs: 1,
      echoMs: 5,
    });
    expect(fake.keys).toEqual(["n"]);
  });

  it("presses no Enter when the key never shows", async () => {
    const fake = new FakeYesNo(false);
    const send = fake.io.send;
    fake.io.send = async (keys) => (keys === "y" ? void fake.keys.push(keys) : send(keys));
    await typeAnswer(fake.dialog(), { kind: "choose", digit: "1" }, fake.io, {
      pollMs: 1,
      settleMs: 20,
      echoMs: 5,
    });
    expect(fake.keys).toEqual(["y"]);
  });

  it("takes only Yes, No or Esc", () => {
    const dialog = new FakeYesNo(false).dialog();
    expect(answerFits(dialog, { kind: "choose", digit: "3" })).toBe(false);
    expect(answerFits(dialog, { kind: "text", digit: "1", text: "yes" })).toBe(false);
    expect(answerFits(dialog, { kind: "esc" })).toBe(true);
  });
});

/** A Codex screen from the fixtures, with the cursor where Codex puts it: on its last `›` row. */
function codexScreen(name: string, typed = ""): PromptScreen {
  const rows = readFileSync(join(import.meta.dirname, "fixtures/prompt-screens", name), "utf8")
    .replace(/\n$/, "")
    .split("\n");
  let y = rows.length - 1;
  while (y > 0 && !/^\s*›/.test(rows[y]!)) y--;
  if (typed) rows[y] = `› ${typed}`;
  return { cursor: { x: 2, y }, lines: rows.map((t) => ({ r: t ? [{ t }] : [] })) };
}

/**
 * A stand-in for Codex 0.173's command approval: Esc cancels it, and some reads later its
 * message prompt is back, where pasted words show and Enter sends them.
 */
class FakeCodex {
  keys: string[] = [];
  state: "dialog" | "closing" | "prompt" | "sent" = "dialog";
  closingReads: number;
  typed = "";
  sent: string | null = null;
  constructor(closingReads = 3) {
    this.closingReads = closingReads;
  }
  screen = (): PromptScreen => {
    if (this.state === "dialog") return codexScreen("codex-0.173-exec-curl.txt");
    if (this.state === "closing") {
      // Codex redraws for a moment: the dialog is going, the prompt not back yet.
      if (--this.closingReads <= 0) this.state = "prompt";
      return codexScreen("codex-0.173-exec-curl-cancelled.txt", "");
    }
    return codexScreen("codex-0.173-exec-curl-cancelled.txt", this.typed);
  };
  dialog = () => promptDialog(codexScreen("codex-0.173-exec-curl.txt"))!;
  /** Whether Codex still runs; each proof asked for is counted. */
  running = true;
  proofs = 0;
  io = {
    agentStillThere: async () => {
      this.proofs++;
      return this.running;
    },
    send: async (keys: string) => {
      this.keys.push(keys);
      if (keys === "\x1b" && this.state === "dialog") this.state = "closing";
      else if (keys.startsWith("\x1b[200~") && this.state === "prompt")
        this.typed += keys.slice(6, -6);
      else if (keys === "\r" && this.state === "prompt") {
        this.sent = this.typed;
        this.state = "sent";
      }
    },
    read: async () => {
      const screen = this.screen();
      // While closing, the cursor is not yet in the prompt.
      return this.state === "closing" ? { ...screen, cursor: { x: 0, y: 0 } } : screen;
    },
  };
}

describe("Codex's No, and tell Codex what to do differently", () => {
  it("reads the curl approval with its No that cancels", () => {
    const dialog = promptDialog(codexScreen("codex-0.173-exec-curl.txt"))!;
    expect(dialog.kind).toBe("permission");
    expect(dialog.options.map((o) => [o.label, o.role])).toEqual([
      ["Yes, proceed", "primary"],
      [
        "Yes, and don't ask again for commands that start with `curl -sI https://example.com`",
        "allow-more",
      ],
      ["No, and tell Codex what to do differently", "deny-feedback"],
    ]);
    expect(dialog.amend).toBeUndefined();
  });

  it("presses Esc, waits for the message prompt, then sends the words as a message", async () => {
    const fake = new FakeCodex();
    await typeAnswer(
      fake.dialog(),
      { kind: "instead", digit: "3", text: "Use HEAD with\nwget instead" },
      fake.io,
      { pollMs: 1, settleMs: 200 },
    );
    expect(fake.keys).toEqual(["\x1b", pastedAnswer("Use HEAD with wget instead"), "\r"]);
    expect(fake.sent).toBe("Use HEAD with wget instead");
  });

  it("types no words when the message prompt never comes back", async () => {
    const fake = new FakeCodex(Number.POSITIVE_INFINITY);
    await expect(
      typeAnswer(fake.dialog(), { kind: "instead", digit: "3", text: "stop" }, fake.io, {
        pollMs: 1,
        settleMs: 20,
        promptMs: 30,
      }),
    ).rejects.toMatchObject({ typed: true, message: "prompt-not-back" });
    expect(fake.keys).toEqual(["\x1b"]);
  });

  it("doesn't press Enter when the words show only outside the message prompt", async () => {
    const fake = new FakeCodex();
    const read = fake.io.read;
    const send = fake.io.send;
    let pasted = false;
    // The paste is lost, but the agent prints a line holding the same short word above the prompt.
    fake.io.send = async (keys: string) => {
      if (keys.startsWith("\x1b[200~")) {
        pasted = true;
        fake.keys.push(keys);
        return;
      }
      await send(keys);
    };
    fake.io.read = async () => {
      const screen = await read();
      if (!pasted || !screen) return screen;
      const lines = [...screen.lines];
      lines.splice(screen.cursor.y - 1, 0, { r: [{ t: "• no changes were made" }] });
      return { ...screen, lines, cursor: { ...screen.cursor, y: screen.cursor.y + 1 } };
    };
    await expect(
      typeAnswer(fake.dialog(), { kind: "instead", digit: "3", text: "no" }, fake.io, {
        pollMs: 1,
        settleMs: 30,
      }),
    ).rejects.toMatchObject({ message: "text-not-shown" });
    expect(fake.keys).not.toContain("\r");
  });

  it("presses nothing when the dialog changed before Esc", async () => {
    const fake = new FakeCodex();
    const start = fake.dialog();
    // Another command's approval came up in its place.
    const other = codexScreen("codex-0.173-exec-curl.txt");
    fake.io.read = async () => ({
      ...other,
      lines: other.lines.map((line) => ({
        r: line.r.map((run) => ({ ...run, t: run.t.replace("$ curl", "$ rm -rf build; curl") })),
      })),
    });
    await expect(
      typeAnswer(start, { kind: "instead", digit: "3", text: "stop" }, fake.io, {
        pollMs: 1,
        settleMs: 20,
      }),
    ).rejects.toMatchObject({ typed: false, message: "prompt-changed" });
    expect(fake.keys).toEqual([]);
  });

  it("proves Codex still runs before the words and again before Enter", async () => {
    const fake = new FakeCodex();
    await typeAnswer(fake.dialog(), { kind: "instead", digit: "3", text: "stop" }, fake.io, {
      pollMs: 1,
      settleMs: 200,
    });
    expect(fake.proofs).toBe(2);
  });

  it("types no words when Codex quit after Esc", async () => {
    const fake = new FakeCodex();
    const send = fake.io.send;
    fake.io.send = async (keys: string) => {
      await send(keys);
      if (keys === "\x1b") fake.running = false;
    };
    await expect(
      typeAnswer(fake.dialog(), { kind: "instead", digit: "3", text: "rm -rf build" }, fake.io, {
        pollMs: 1,
        settleMs: 200,
      }),
    ).rejects.toMatchObject({ typed: true, message: "agent-gone" });
    expect(fake.keys).toEqual(["\x1b"]);
  });

  it("doesn't press Enter when Codex quit while the words were pasted", async () => {
    const fake = new FakeCodex();
    const send = fake.io.send;
    fake.io.send = async (keys: string) => {
      await send(keys);
      if (keys.startsWith("\x1b[200~")) fake.running = false;
    };
    await expect(
      typeAnswer(fake.dialog(), { kind: "instead", digit: "3", text: "stop" }, fake.io, {
        pollMs: 1,
        settleMs: 200,
      }),
    ).rejects.toMatchObject({ message: "agent-gone" });
    expect(fake.keys).not.toContain("\r");
  });

  it("types nothing at all without a way to prove the agent still runs", async () => {
    const fake = new FakeCodex();
    const { agentStillThere: _, ...io } = fake.io;
    await expect(
      typeAnswer(fake.dialog(), { kind: "instead", digit: "3", text: "stop" }, io, {
        pollMs: 1,
        settleMs: 20,
      }),
    ).rejects.toMatchObject({ typed: false, message: "agent-unproved" });
    expect(fake.keys).toEqual([]);
  });

  // A shell's prompt after the agent quit: the cursor sits after a marker an agent also uses.
  for (const [name, rows] of [
    ["a ❯ prompt", ["Codex exited.", "", "~/project main", "❯ "]],
    ["a > prompt", ["Codex exited.", "", "> "]],
    ["a › prompt with no status line", ["Codex exited.", "", "› ", ""]],
    ["a ❯ prompt under a rule only", ["─".repeat(40), "❯ ", ""]],
  ] as const) {
    it(`doesn't take ${name} for the message prompt`, async () => {
      const fake = new FakeCodex();
      const read = fake.io.read;
      let esc = false;
      const send = fake.io.send;
      fake.io.send = async (keys: string) => {
        await send(keys);
        if (keys === "\x1b") esc = true;
      };
      fake.io.read = async () => {
        if (!esc) return read();
        const y = rows.findIndex((r) => /^[›❯>]/.test(r));
        return { cursor: { x: 2, y }, lines: rows.map((t) => ({ r: t ? [{ t }] : [] })) };
      };
      await expect(
        typeAnswer(fake.dialog(), { kind: "instead", digit: "3", text: "stop" }, fake.io, {
          pollMs: 1,
          settleMs: 20,
          promptMs: 30,
        }),
      ).rejects.toMatchObject({ message: "prompt-not-back" });
      expect(fake.keys).toEqual(["\x1b"]);
    });
  }

  it("takes Claude Code's message prompt between its rules", async () => {
    const fake = new FakeCodex();
    const read = fake.io.read;
    const send = fake.io.send;
    let esc = false;
    let typed = "";
    fake.io.send = async (keys: string) => {
      await send(keys);
      if (keys === "\x1b") esc = true;
      else if (keys.startsWith("\x1b[200~")) typed = keys.slice(6, -6);
    };
    fake.io.read = async () => {
      if (!esc) return read();
      const rows = [
        "⏺ Stopped.",
        "",
        "─".repeat(40),
        `❯ ${typed}`,
        "─".repeat(40),
        "  ? for shortcuts",
      ];
      return { cursor: { x: 2, y: 3 }, lines: rows.map((t) => ({ r: t ? [{ t }] : [] })) };
    };
    await typeAnswer(fake.dialog(), { kind: "instead", digit: "3", text: "stop" }, fake.io, {
      pollMs: 1,
      settleMs: 50,
    });
    expect(fake.keys).toEqual(["\x1b", pastedAnswer("stop"), "\r"]);
  });

  it("fits only a No that goes on to say what to do, without a field of its own", () => {
    const dialog = promptDialog(codexScreen("codex-0.173-exec-curl.txt"))!;
    expect(answerFits(dialog, { kind: "instead", digit: "3", text: "x" })).toBe(true);
    expect(answerFits(dialog, { kind: "instead", digit: "1", text: "x" })).toBe(false);
    expect(answerFits(dialog, { kind: "instead", digit: "3", text: " \n " })).toBe(false);
    // Claude Code's No takes the words in its own field: Tab to amend, not this.
    expect(answerFits({ ...dialog, amend: true }, { kind: "instead", digit: "3", text: "x" })).toBe(
      false,
    );
    // An empty box is a plain Esc.
    expect(answerFits(dialog, { kind: "esc" })).toBe(true);
  });

  it("must not read a Codex message that mentions (esc) as a dialog", () => {
    expect(promptDialog(codexScreen("codex-0.173-reply-esc-mention.txt"))).toBeNull();
    expect(promptDialog(codexScreen("codex-0.173-exec-curl-cancelled.txt"))).toBeNull();
  });
});

describe("answer findings from review, each on a synthetic screen", () => {
  it("presses Enter on a (yes/no) line prompt that echoes the word a key at a time", async () => {
    let typed = "";
    let pending = "";
    const keys: string[] = [];
    let done: string | null = null;
    const rows = () => [
      "$ ssh build-01",
      "The host's key is not known.",
      `Continue connecting (yes/no)? ${typed}`,
      ...(done === null ? [] : ["$ "]),
    ];
    const io = {
      send: async (k: string) => {
        keys.push(k);
        if (k === "\r") done = typed;
        else pending += k;
      },
      read: async () => {
        // The terminal shows one more echoed key per read.
        if (pending) {
          typed += pending[0];
          pending = pending.slice(1);
        }
        const r = rows();
        return { ...textScreen(r), cursor: { x: 0, y: done === null ? 2 : 3 } };
      },
    };
    const dialog = promptDialog(textScreen(rows()))!;
    expect(dialog.reply).toEqual({ yes: "yes", no: "no" });
    await typeAnswer(dialog, { kind: "choose", digit: "1" }, io, { pollMs: 1, echoMs: 5 });
    expect(keys).toEqual(["yes", "\r"]);
    expect(done).toBe("yes");
  });

  it("types nothing on a y/n prompt gone before the reply, where a shell now waits", async () => {
    const fake = new FakeYesNo(false);
    const dialog = fake.dialog();
    const keys: string[] = [];
    const io = {
      send: async (k: string) => void keys.push(k),
      read: async () => textScreen(["$ ./replace.sh", "answer: n", "$ "]),
    };
    await expect(
      typeAnswer(dialog, { kind: "choose", digit: "1" }, io, { pollMs: 1, settleMs: 20 }),
    ).rejects.toMatchObject({ typed: false, message: "prompt-changed" });
    expect(keys).toEqual([]);
  });

  for (const hides of [true, false])
    it(`says No with words that wrap the field ${hides ? "as the dialog hides one more row above" : "but presses no Enter once its rows change otherwise"}`, async () => {
      const fake = new FakeTallPermission();
      const words = "use one touch per file and keep every name exactly as listed";
      const rows = Object.getOwnPropertyDescriptor(FakeTallPermission.prototype, "rows")!.get!;
      Object.defineProperty(fake, "rows", {
        get(this: FakeTallPermission) {
          const drawn: string[] = rows.call(this);
          if (this.answered || this.amending === null || this.amending.length <= 30) return drawn;
          // The No row wraps: the terminal keeps the dialog's height by hiding one more row.
          const at = drawn.findIndex((r) => r.startsWith(" ❯ 3. No, "));
          const shown = drawn[at]!;
          drawn.splice(at, 1, shown.slice(0, 36), `      ${shown.slice(36)}`);
          drawn.shift();
          if (hides) drawn[drawn.indexOf(" ↑ 26 more lines")] = " ↑ 27 more lines";
          return drawn;
        },
      });
      const typing = typeAnswer(
        fake.dialog(),
        { kind: "amend", digit: "3", text: words },
        fake.io,
        {
          pollMs: 1,
          settleMs: 100,
        },
      );
      if (hides) {
        await typing;
        expect(fake.answered).toEqual({ option: 2, text: words });
      } else {
        await expect(typing).rejects.toMatchObject({ typed: true, message: "text-not-shown" });
        expect(fake.keys).not.toContain("\r");
      }
    });
});
