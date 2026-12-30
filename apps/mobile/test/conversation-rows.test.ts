import type { ConversationWireEntry } from "@shellbell/protocol";
import { describe, expect, it } from "vitest";
import {
  CHECKLIST_KEY,
  cardQuestion,
  conversationRows,
  runningJobs,
  stepState,
  stepWaiting,
  workTitle,
} from "../src/conversation/conversation-rows";
import { markdownBlocks, markdownInline } from "../src/conversation/markdown";

let next = 0;
const entry = (
  kind: ConversationWireEntry["kind"],
  text: string,
  extra: Partial<ConversationWireEntry> = {},
): ConversationWireEntry => ({ id: String(++next).padStart(22, "0"), kind, text, ...extra });
const call = (text: string) => entry("tool-call", text, { detail: `${text} args` });
const result = (failed = false) =>
  entry("tool-result", failed ? "Tool error" : "Tool result", { detail: "output" });

describe("conversation rows", () => {
  it("collapses the steps between messages into one work row", () => {
    const rows = conversationRows([
      entry("user", "Fix the build"),
      call("Bash · pnpm test"),
      result(true),
      call("Read · src/a.ts"),
      result(),
      call("Bash · pnpm test"),
      result(),
      entry("assistant", "Fixed."),
    ]);
    expect(rows.map((row) => row.kind)).toEqual(["user", "work", "assistant"]);
    const work = rows[1]!;
    if (work.kind !== "work") throw new Error(work.kind);
    expect(work.title).toBe("Ran 2 commands, read 1 file");
    expect(work.failed).toBe(1);
    expect(work.steps.map((step) => [step.call?.text, step.result?.detail])).toEqual([
      ["Bash · pnpm test", "output"],
      ["Read · src/a.ts", "output"],
      ["Bash · pnpm test", "output"],
    ]);
  });

  it("counts a step the owner declined apart from failures, and shows what they said instead", () => {
    const declined = entry("tool-result", "Declined", { declined: true, detail: "rejected" });
    const rows = conversationRows([
      entry("user", "Clean up"),
      call("Bash · ls"),
      result(),
      call("Bash · rm -rf build"),
      declined,
      entry("user", "Keep the build folder", { declined: true }),
      entry("assistant", "OK."),
    ]);
    expect(rows.map((row) => row.kind)).toEqual(["user", "work", "user", "assistant"]);
    const work = rows[1]!;
    if (work.kind !== "work") throw new Error(work.kind);
    expect(work.title).toBe("Ran 1 command");
    expect(work).toMatchObject({ failed: 0, declined: 1 });
    expect(work.steps[1]).toMatchObject({ failed: false, declined: true });
    expect(stepState(work.steps[1]!, { working: false, idle: true, settled: true })).toBe(
      "declined",
    );
    expect(rows[2]).toMatchObject({ kind: "user", entry: { declined: true } });
    // Nothing ran when every step was declined.
    expect(workTitle([work.steps[1]!])).toBe("Nothing ran");
    // Must not fire: an error is still failed, never declined.
    const error = conversationRows([call("Bash · x"), result(true)])[0]!;
    if (error.kind !== "work") throw new Error(error.kind);
    expect(error).toMatchObject({ failed: 1, declined: 0 });
    expect(error.steps[0]?.declined).toBeUndefined();
    // A Codex one-line step the owner declined.
    const codex = conversationRows([entry("group", "Shell · rm x", { declined: true })])[0]!;
    if (codex.kind !== "work") throw new Error(codex.kind);
    expect(codex).toMatchObject({ failed: 0, declined: 1 });
  });

  it("shows a message the agent took mid-turn as the owner's, between its work rows", () => {
    // Claude Code takes a message typed while it works between two tool calls.
    const rows = conversationRows([
      entry("user", "Fix the build"),
      call("Bash · pnpm test"),
      result(),
      entry("user", "Also run lint"),
      call("Bash · pnpm lint"),
      result(),
      entry("status", "Message from another agent"),
      entry("status", "Interrupted"),
      entry("assistant", "Done."),
    ]);
    expect(rows.map((row) => row.kind)).toEqual([
      "user",
      "work",
      "user",
      "work",
      "notice",
      "notice",
      "assistant",
    ]);
  });

  it("hands back the same row for what a new step in the same turn didn't change", () => {
    // One long turn under a single prompt, as an agent working on its own runs.
    const turn = [
      entry("user", "Fix the build"),
      call("Bash · pnpm test"),
      result(),
      entry("assistant", "Tests pass; reading the config."),
      call("Read · a.ts"),
    ];
    const before = conversationRows(turn);
    const after = conversationRows([...turn, result()], before);
    expect(after.map((row) => row.kind)).toEqual(["user", "work", "assistant", "work"]);
    // A list draws a row again only when it is given another one.
    for (const at of [0, 1, 2]) expect(after[at]).toBe(before[at]);
    // The step that got its result is a new row, and so is one a later page adds steps to.
    expect(after[3]).not.toBe(before[3]);
    const older = conversationRows([call("Read · b.ts"), result(), ...turn.slice(1)], before);
    expect(older[0]).not.toBe(before[1]);
    expect(older[0]).toMatchObject({ kind: "work", title: "Read 1 file, ran 1 command" });
  });

  it("hands back the same steps in a card that gains one", () => {
    const turn = [
      entry("user", "Fix the build"),
      call("Read · a.ts"),
      result(),
      call("Read · b.ts"),
    ];
    const before = conversationRows(turn);
    const after = conversationRows([...turn, result(), call("Bash · pnpm test")], before);
    const steps = (rows: typeof before) => {
      const row = rows[1]!;
      return row.kind === "work" ? row.steps : [];
    };
    expect(steps(after)).toHaveLength(3);
    // The step that stands as it did isn't drawn again; the one that got its result is.
    expect(steps(after)[0]).toBe(steps(before)[0]);
    expect(steps(after)[1]).not.toBe(steps(before)[1]);
  });

  it("keeps a work row's key when an older page adds earlier steps to it", () => {
    const earlier = [call("Read · a.ts"), result()];
    const shown = [call("Bash · pnpm test"), result(), entry("assistant", "Done.")];
    const before = conversationRows(shown);
    const after = conversationRows([...earlier, ...shown], before);
    expect(after[0]!.kind).toBe("work");
    expect(after[0]!.key).toBe(before[0]!.key);
    // A stretch that shares no step with the last rows gets a key of its own.
    const other = conversationRows([call("Edit · b.ts"), result()], before);
    expect(other[0]!.key).not.toBe(before[0]!.key);
    // A message now splitting the stretch: only one of the two rows keeps the key.
    const split = conversationRows(
      [shown[0]!, entry("assistant", "Between"), shown[1]!],
      conversationRows([shown[0]!, shown[1]!]),
    );
    expect(new Set(split.map((row) => row.key)).size).toBe(split.length);
  });

  it("leaves the newer card its key when an older page takes one of its steps", () => {
    const pair = (text: string, link: string) => [
      { ...call(text), link },
      { ...result(), link },
    ];
    const [c1, r1] = pair("Read · a.ts", "one");
    const [c2, r2] = pair("Bash · pnpm test", "two");
    const said = entry("assistant", "Between");
    const before = conversationRows([said, r1!, c2!, r2!]);
    const card = before.find((row) => row.kind === "work")!;
    const after = conversationRows([c1!, said, r1!, c2!, r2!], before);
    expect(after.map((row) => row.kind)).toEqual(["work", "assistant", "work"]);
    expect(after[2]!.key).toBe(card.key);
  });

  it("never gives two rows one key, after a prepend and then a message between steps", () => {
    const a = [call("Read · a.ts"), result()];
    const b = [call("Bash · pnpm test"), result()];
    const first = conversationRows(b);
    const prepended = conversationRows([...a, ...b], first);
    const split = conversationRows([...a, entry("assistant", "Between"), ...b], prepended);
    expect(new Set(split.map((row) => row.key)).size).toBe(split.length);
  });

  it("never gives two rows one key across a long run of prepends, splits and drops", () => {
    const [a, b, c] = [call("A"), call("B"), call("C")];
    const [u, v, m, n] = [
      entry("user", "u"),
      entry("assistant", "v"),
      entry("assistant", "m"),
      entry("assistant", "n"),
    ];
    let rows = conversationRows([u, v, b]);
    for (const entries of [
      [u, v, a, b],
      [u, v, a, m, b],
      [u, v, a, m, c, b],
      [a, m, c, b],
      [a, m, c, n, b],
    ]) {
      rows = conversationRows(entries, rows);
      expect(new Set(rows.map((row) => row.key)).size, JSON.stringify(rows.map((r) => r.key))).toBe(
        rows.length,
      );
    }
  });

  it("keeps a card's key when an older page brings in the call of its first result", () => {
    const c = call("Bash · pnpm test");
    const r = entry("tool-result", "Tool result", { detail: "output" });
    const later = [entry("assistant", "Done.")];
    // The page starts at the result; its call is still above.
    const before = conversationRows([r, ...later]);
    const after = conversationRows([c, r, ...later], before);
    expect(after[0]!.key).toBe(before[0]!.key);
  });

  it("answers parallel calls in order and keeps a step still running", () => {
    const rows = conversationRows([call("Read · a"), call("Read · b"), result(), call("Grep · x")]);
    if (rows[0]?.kind !== "work") throw new Error("no work row");
    expect(rows[0].steps.map((step) => [step.call?.text, !!step.result])).toEqual([
      ["Read · a", true],
      ["Read · b", false],
      ["Grep · x", false],
    ]);
    expect(rows[0].title).toBe("Read 2 files, searched once");
  });

  it("keeps the oldest work row's key when older messages load above it", () => {
    const work = [call("Bash · one"), result()];
    const before = conversationRows(work)[0]!;
    const after = conversationRows([entry("user", "Earlier"), ...work])[1]!;
    expect(after.key).toBe(before.key);
  });

  it("keeps a work row's key while live steps are added", () => {
    const reply = entry("assistant", "Checking");
    const first = [reply, call("Bash · one"), result()];
    const before = conversationRows(first)[1]!;
    const after = conversationRows([...first, call("Bash · two"), result()])[1]!;
    expect(after.key).toBe(before.key);
    expect(
      conversationRows([...first, entry("assistant", "Done"), call("Read · a")])[3]!.key,
    ).not.toBe(before.key);
  });

  it("shows compaction as its own row and other status as notices", () => {
    const rows = conversationRows([
      entry("group", "Conversation summary", { detail: "Summary" }),
      entry("status", "Non-text content omitted"),
      entry("group", "Subagent activity"),
    ]);
    expect(rows.map((row) => row.kind)).toEqual(["summary", "notice", "work"]);
    expect(
      workTitle([
        {
          key: "a",
          call: rows[2]!.kind === "work" ? rows[2]!.steps[0]!.call : null,
          result: null,
          failed: false,
        },
      ]),
    ).toBe("Ran 1 subagent");
  });
});

it("names the steps each agent's tools stand for", () => {
  const title = (...names: string[]) => {
    const row = conversationRows(names.flatMap((name) => [call(`${name} · x`), result()]))[0];
    return row?.kind === "work" ? row.title : "";
  };
  expect(title("BashOutput", "KillShell", "write_stdin", "command_status")).toBe("Ran 4 commands");
  expect(title("multi_replace_file_content", "Write to file")).toBe("Edited 2 files");
  expect(title("search_web", "read_url_content")).toBe("Looked up 2 pages");
  const background = conversationRows([entry("group", "Background task · Build finished")])[0];
  expect(background).toMatchObject({ title: "Ran 1 background task" });
});

it("names Antigravity's tools like the others", () => {
  const rows = conversationRows([
    call("Read file · a.md"),
    result(),
    call("Run command · make test"),
    result(),
    call("Grep search · TODO"),
    result(),
    // A list of steps it couldn't read as a checklist stays a step.
    call("Update steps"),
    result(),
  ]);
  expect(rows[0]).toMatchObject({
    title: "Read 1 file, ran 1 command, searched once, updated the plan",
  });
});

describe("reply Markdown", () => {
  it("draws a divider for ---, but not under a paragraph line", () => {
    expect(markdownBlocks("One\n\n---\n\nTwo").map((block) => block.kind)).toEqual([
      "paragraph",
      "rule",
      "paragraph",
    ]);
    expect(markdownBlocks("One\n---").map((block) => block.kind)).toEqual(["paragraph"]);
  });

  it("reads the blocks agent replies use", () => {
    const blocks = markdownBlocks(
      [
        "## Plan",
        "",
        "Two steps:",
        "",
        "1. Build",
        "2. Test it",
        "   with care",
        "",
        "- nested",
        "  - item",
        "",
        "> quoted",
        "",
        "```ts",
        "const a = 1;",
        "```",
        "```",
        "unfinished",
      ].join("\n"),
    );
    expect(blocks.map((block) => block.kind)).toEqual([
      "heading",
      "paragraph",
      "list",
      "list",
      "quote",
      "code",
      "code",
    ]);
    expect(blocks[2]).toMatchObject({
      ordered: true,
      items: [
        { marker: "1.", inline: [{ text: "Build" }] },
        { marker: "2.", inline: [{ text: "Test it with care" }] },
      ],
    });
    expect(blocks[3]).toMatchObject({ items: [{ depth: 0 }, { depth: 1 }] });
    expect(blocks[5]).toEqual({ kind: "code", language: "ts", text: "const a = 1;", open: false });
    expect(blocks[6]).toMatchObject({ text: "unfinished", open: true });
  });

  it("keeps only http links and never reads HTML or images", () => {
    expect(
      markdownInline(
        "Run `pnpm test`, **then** see [docs](https://x.dev) or [x](javascript:alert(1)) ![i](https://x.dev/i.png) <b>hi</b> *done*",
      ),
    ).toEqual([
      { kind: "text", text: "Run " },
      { kind: "code", text: "pnpm test" },
      { kind: "text", text: ", " },
      { kind: "bold", text: "then" },
      { kind: "text", text: " see " },
      { kind: "link", text: "docs", url: "https://x.dev" },
      { kind: "text", text: " or [x](javascript:alert(1)) !" },
      { kind: "link", text: "i", url: "https://x.dev/i.png" },
      { kind: "text", text: " <b>hi</b> " },
      { kind: "italic", text: "done" },
    ]);
  });

  it("leaves snake_case and multiplication alone", () => {
    expect(markdownInline("use snake_case_name and 2*3*4")).toEqual([
      { kind: "text", text: "use snake_case_name and 2*3*4" },
    ]);
  });
});

describe("steps without a result", () => {
  it("leaves one-line work out of call pairing and never calls it waiting", () => {
    const rows = conversationRows([
      entry("group", "Web search", { collapsed: true }),
      call("Bash · make"),
      result(),
    ]);
    if (rows[0]?.kind !== "work") throw new Error("no work row");
    const [search, make] = rows[0].steps;
    expect(search).toMatchObject({ result: null });
    expect(stepWaiting(search!)).toBe(false);
    expect(make?.result?.detail).toBe("output");
    expect(stepWaiting(make!)).toBe(false);
    const pending = conversationRows([call("Read · a")])[0];
    if (pending?.kind !== "work") throw new Error("no work row");
    expect(stepWaiting(pending.steps[0]!)).toBe(true);
  });
});

describe("reply Markdown as agents write it", () => {
  it("starts a list right under a paragraph line", () => {
    expect(markdownBlocks("Changes:\n- a\n- b").map((block) => block.kind)).toEqual([
      "paragraph",
      "list",
    ]);
    expect(markdownBlocks("Steps:\n1. one\n2. two")[1]).toMatchObject({
      kind: "list",
      ordered: true,
    });
    // A number mid-sentence that doesn't start at 1 stays part of the paragraph.
    expect(markdownBlocks("We shipped in\n2024. It went well.").map((b) => b.kind)).toEqual([
      "paragraph",
    ]);
  });

  it("keeps a code block inside a list item as code", () => {
    const blocks = markdownBlocks("1. Run:\n   ```bash\n   make test\n   ```\n2. Done");
    expect(blocks.map((block) => block.kind)).toEqual(["list", "code", "list"]);
    expect(blocks[1]).toMatchObject({ kind: "code", language: "bash", text: "make test" });
  });

  it("reads a code block under a multi-digit or nested item as code", () => {
    const blocks = markdownBlocks("10. Run:\n    ```bash\n    make test\n    ```\n11. Done");
    expect(blocks.map((block) => block.kind)).toEqual(["list", "code", "list"]);
    expect(blocks[1]).toMatchObject({ text: "make test" });
    expect(blocks[2]).toMatchObject({ items: [{ marker: "11." }] });
  });

  it("keeps inline code in triple backticks as text", () => {
    const blocks = markdownBlocks("- item\n  ```inline code```\nordinary paragraph\n\nmore prose");
    expect(blocks.map((block) => block.kind)).toEqual(["list", "paragraph", "paragraph"]);
    expect(markdownBlocks("```inline```")[0]).toMatchObject({ kind: "paragraph" });
    expect(markdownBlocks("~~~ js\ncode\n~~~")[0]).toMatchObject({ kind: "code", text: "code" });
  });

  it("reads task list items as done or pending, not literal brackets", () => {
    const [list] = markdownBlocks(
      "- [x] 1. Add comment\n- [ ] 2. Run `ls`\n* [X] done\n- []  empty",
    );
    expect(list).toMatchObject({
      kind: "list",
      items: [
        { marker: "•", task: "done", inline: [{ kind: "text", text: "1. Add comment" }] },
        {
          marker: "•",
          task: "open",
          inline: [{ kind: "text", text: "2. Run " }, { kind: "code" }],
        },
        { task: "done", inline: [{ text: "done" }] },
        { task: "open", inline: [{ text: "empty" }] },
      ],
    });
    // A numbered task keeps its number in the text, as the box takes the marker's place.
    expect(markdownBlocks("1. [x] first\n2. [ ] second")[0]).toMatchObject({
      items: [
        { task: "done", inline: [{ text: "1. first" }] },
        { task: "open", inline: [{ text: "2. second" }] },
      ],
    });
    // Task lines without a bullet are a list too, even straight under a paragraph line.
    expect(markdownBlocks("Plan:\n[x] 1. Add\n[ ] 2. Run")).toMatchObject([
      { kind: "paragraph" },
      { kind: "list", items: [{ task: "done" }, { task: "open" }] },
    ]);
    // Brackets that aren't a box stay text.
    expect(markdownBlocks("- [link] here")[0]).toMatchObject({
      items: [{ inline: [{ text: "[link] here" }] }],
    });
    expect(
      (markdownBlocks("- plain")[0] as unknown as { items: object[] }).items[0],
    ).not.toHaveProperty("task");
  });

  it("reads a long fence-like line in linear time", () => {
    const line = `\`\`\`${"a".repeat(40_000)}\``;
    const start = performance.now();
    expect(markdownBlocks(line)[0]).toMatchObject({ kind: "paragraph" });
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("reads a long run of brackets in linear time", () => {
    const text = "[".repeat(40_000);
    const start = performance.now();
    expect(markdownInline(text)).toEqual([{ kind: "text", text }]);
    expect(performance.now() - start).toBeLessThan(100);
  });
});

it("reads inline code, italics and links inside bold text", async () => {
  const { markdownInline } = await import("../src/conversation/markdown");
  expect(markdownInline("**Protocol v1 says `draft: true`**, still")).toEqual([
    { kind: "bold", text: "Protocol v1 says " },
    { kind: "code", text: "draft: true", strong: true },
    { kind: "text", text: ", still" },
  ]);
  expect(
    markdownInline(
      "- [f1.ts](file:///tmp/p/f1.ts): one, [b.ts](src/b.ts#L3) and [x](javascript:void)",
    ),
  ).toEqual([
    { kind: "text", text: "- " },
    { kind: "file", text: "f1.ts", target: "file:///tmp/p/f1.ts" },
    { kind: "text", text: ": one, " },
    { kind: "file", text: "b.ts", target: "src/b.ts#L3" },
    { kind: "text", text: " and [x](javascript:void)" },
  ]);
  // A route's own brackets and groups are in the path.
  expect(
    markdownInline("[file.tsx](apps/mobile/app/c/[fp]/file.tsx) and [x](app/(tabs)/x.tsx:3)"),
  ).toEqual([
    { kind: "file", text: "file.tsx", target: "apps/mobile/app/c/[fp]/file.tsx" },
    { kind: "text", text: " and " },
    { kind: "file", text: "x", target: "app/(tabs)/x.tsx:3" },
  ]);
  // Must not fire: an indexed call in prose is code, not a link.
  expect(markdownInline("call handlers[type](event) or fns[0](arg)")).toEqual([
    { kind: "text", text: "call handlers[type](event) or fns[0](arg)" },
  ]);
  // Must not fire: a bracket that closes nothing is no part of a path.
  expect(markdownInline("[a](src/[x.ts)")).toEqual([{ kind: "text", text: "[a](src/[x.ts)" }]);
  expect(markdownInline("__see [docs](https://a.dev) and *this*__")).toEqual([
    { kind: "bold", text: "see " },
    { kind: "link", text: "docs", url: "https://a.dev", strong: true },
    { kind: "bold", text: " and " },
    { kind: "italic", text: "this", strong: true },
  ]);
});

describe("step kinds and diffs", () => {
  const call = (text: string) => ({ id: "1".padStart(22, "0"), kind: "tool-call" as const, text });
  it("names each step's kind from its tool, across agents", async () => {
    const { stepKind } = await import("../src/conversation/conversation-rows");
    expect(stepKind(call("Bash · npm test"))).toBe("run");
    expect(stepKind(call("exec_command · ls"))).toBe("run");
    expect(stepKind(call("Read · src/a.ts"))).toBe("read");
    expect(stepKind(call("Edit · src/a.ts"))).toBe("edit");
    expect(stepKind(call("apply_patch · 2 files"))).toBe("edit");
    expect(stepKind(call("Grep · TODO"))).toBe("search");
    expect(stepKind(call("WebFetch · example.com"))).toBe("web");
    expect(stepKind(call("Task · review"))).toBe("other");
    expect(stepKind(null)).toBe("other");
  });

  it("treats a detail as a diff only when it reads as one", async () => {
    const { isDiff } = await import("../src/conversation/conversation-rows");
    expect(isDiff("-  const a = 1;\n+  const a = 2;", "edit")).toBe(true);
    expect(isDiff("@@ -1 +1 @@\n-old\n+new", "run")).toBe(true);
    expect(isDiff("- a list item\n- another", "run")).toBe(false);
    expect(isDiff("no changes here", "edit")).toBe(false);
    expect(isDiff(undefined, "edit")).toBe(false);
  });
});

describe("terminal parity rows", () => {
  const todo = (done: number, total: number) =>
    entry("tool-call", `Todos · ${done} of ${total} done`, {
      style: "checklist",
      detail: Array.from({ length: total }, (_, i) => `${i < done ? "✔" : "□"} Item ${i}`).join(
        "\n",
      ),
    });

  it("shows the newest checklist once, after the work that set it, keeping its step paired", () => {
    const first = todo(0, 2);
    const rows = conversationRows([
      first,
      result(),
      entry("assistant", "Working on it"),
      call("Bash · ls"),
      todo(1, 2),
      result(),
      result(),
      entry("assistant", "Done"),
    ]);
    // The list's own step leaves the work row, and only the newest list shows.
    expect(rows.map((row) => row.kind)).toEqual(["assistant", "work", "checklist", "assistant"]);
    const checklist = rows[2]!;
    expect(checklist.kind === "checklist" && checklist.entry.text).toBe("Todos · 1 of 2 done");
    // One key for the conversation's one list, whichever update it shows.
    expect(checklist.key).toBe(CHECKLIST_KEY);
    expect(conversationRows([first, result()])[0]!.key).toBe(CHECKLIST_KEY);
    // Its result paired with it, so the Bash step still has its own and nothing shows as running.
    const work = rows[1]!;
    expect(work.kind === "work" && work.steps.every((step) => step.result)).toBe(true);
    expect(first.style).toBe("checklist");
  });

  it("shows no card once the agent clears its list", () => {
    const rows = conversationRows([
      todo(1, 2),
      result(),
      entry("tool-call", "Todos · cleared", { style: "checklist", detail: "" }),
      result(),
    ]);
    expect(rows).toEqual([]);
  });

  it("shows a plan as its own row and errors as failed notices or steps", () => {
    const rows = conversationRows([
      entry("plan", "# Plan"),
      entry("status", "API Error: 529", { failed: true }),
      call("Bash · x"),
      entry("tool-result", "Tool error", { failed: true }),
    ]);
    expect(rows.map((row) => row.kind)).toEqual(["plan", "notice", "work"]);
    expect(rows[2]).toMatchObject({ failed: 1 });
  });

  it("names thinking steps", () => {
    const rows = conversationRows([entry("group", "Thinking"), call("Bash · ls"), result()]);
    expect(rows[0]).toMatchObject({ kind: "work", title: "Thought, ran 1 command" });
  });

  it("lets thinking with its own summary stand alone, as agy's terminal shows it", () => {
    const rows = conversationRows([
      call("Run command · ls"),
      result(),
      entry("group", "Thinking · 7.1s · Weighing the parser"),
      call("Run command · npm test"),
      result(),
    ]);
    expect(rows.map((row) => (row.kind === "work" ? row.steps.length : row.kind))).toEqual([
      1, 1, 1,
    ]);
    expect(rows[1]).toMatchObject({ kind: "work", title: "Thought" });
    // Plain `Thinking`, as Claude's records have it, still counts in its card.
    const plain = conversationRows([call("Bash · ls"), result(), entry("group", "Thinking")]);
    expect(plain).toHaveLength(1);
  });

  it("counts a diff's added and removed lines", async () => {
    const { diffCounts } = await import("../src/conversation/conversation-rows");
    expect(diffCounts("Edit · a.ts · +2 −1")).toEqual({
      title: "Edit · a.ts",
      added: 2,
      removed: 1,
    });
    expect(diffCounts("Write · a.ts · +12")).toEqual({ title: "Write · a.ts", added: 12 });
    expect(diffCounts("Bash · echo +1")).toBeNull();
  });
});

describe("Codex script steps", () => {
  const step = (text: string, extra: Partial<ConversationWireEntry> = {}) =>
    entry("group", text, { collapsed: true, ...extra });

  it("names and counts one-line steps by their tool, and marks failed ones", () => {
    const rows = conversationRows([
      step("Read · a.ts, b.ts"),
      step("Search · foo in src"),
      step("List · src"),
      step("Shell · pnpm test", { failed: true, detail: "1 failed\n\nExit code 1" }),
      step("Edit · src/a.ts (+1 −1)", { detail: "-old\n+new" }),
      step("Add · src/b.ts (+2)"),
      step("Web search · codex"),
      step("View image · /tmp/a.png"),
      step("Agent message · /root/a → /root"),
      step("Agent finished · /root/a"),
    ]);
    const work = rows[0];
    if (work?.kind !== "work") throw new Error("no work row");
    expect(work.title).toBe(
      "Read 1 file, searched 2 times, ran 1 command, edited 2 files, looked up 1 page, viewed 1 image, 1 agent message, 1 agent finished",
    );
    expect(work.failed).toBe(1);
    expect(work.steps[3]).toMatchObject({ failed: true });
  });

  it("names a spawned or messaged agent as a subagent step, not every message", () => {
    const rows = conversationRows([
      call("Agent · review"),
      result(),
      call("Message agent · /root/review"),
      result(),
    ]);
    expect(rows[0]).toMatchObject({ title: "Ran 1 subagent, messaged 1 agent" });
  });

  it("shows only the newest plan, after the work around it, its result paired with it", () => {
    const plan = (detail: string) =>
      entry("tool-call", "Updated Plan", { detail, style: "checklist" });
    const rows = conversationRows([
      plan("◐ Read\n□ Fix"),
      result(),
      entry("assistant", "Reading"),
      call("Bash · make"),
      plan("✔ Read\n◐ Fix"),
      entry("tool-result", "Tool result", { detail: "make output" }),
      entry("tool-result", "Tool result", { detail: "Plan updated" }),
      // A plan its tool rejected stays a failed step and never replaces the last one.
      plan("✔ Read\n? Bad"),
      result(true),
      entry("assistant", "Done"),
    ]);
    expect(rows.map((row) => row.kind)).toEqual(["assistant", "work", "checklist", "assistant"]);
    expect(rows[2]).toMatchObject({ entry: { detail: "✔ Read\n◐ Fix" } });
    if (rows[1]?.kind !== "work") throw new Error("no work row");
    expect(rows[1].steps.map((item) => [item.call?.text, item.result?.detail])).toEqual([
      ["Bash · make", "make output"],
      ["Updated Plan", "output"],
    ]);
    expect(rows[1].failed).toBe(1);
  });

  it("marks an error notice", () => {
    const rows = conversationRows([entry("status", "Usage limit reached", { failed: true })]);
    expect(rows[0]).toMatchObject({ kind: "notice", entry: { failed: true } });
  });
});

describe("questions on the agent's menu", () => {
  const ask = (text: string) =>
    entry("question", text, { reply: "menu", options: ["Red", "Blue"] });
  it("show what the owner chose, from the question tool's result, not as a work row", () => {
    const rows = conversationRows([
      ask("Which colour do you prefer?"),
      ask('Which "fruits"?'),
      entry("tool-result", "Tool result", {
        detail:
          'User has answered your questions: "Which colour do you prefer?"="Red", "Which \\"fruits\\"?"="Apple, Cherry". You can now continue.',
      }),
      entry("assistant", "Red it is."),
    ]);
    expect(rows.map((row) => row.kind)).toEqual(["question", "question", "assistant"]);
    expect(rows.map((row) => (row.kind === "question" ? row.answer : null))).toEqual([
      "Red",
      "Apple, Cherry",
      null,
    ]);
  });

  it("say so when the question was dismissed", () => {
    const rows = conversationRows([
      ask("Which colour?"),
      entry("tool-result", "Tool error", {
        detail: "The user doesn't want to proceed with this tool use.",
      }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "question", answer: "Not answered" });
  });

  it("leave another tool's result, finishing first, as a work step", () => {
    const rows = conversationRows([ask("Which colour?"), result(), result(true)]);
    expect(rows.map((row) => row.kind)).toEqual(["question", "work"]);
    expect(rows[0]).not.toHaveProperty("answer");
  });

  it("stay unanswered while no result has come, and leave other results alone", () => {
    const open = conversationRows([ask("Which colour?")]);
    expect(open[0]).toMatchObject({ kind: "question" });
    expect(open[0]).not.toHaveProperty("answer");
    // A question Codex answers by the next message takes no tool result.
    const rows = conversationRows([
      entry("question", "Pick", { reply: "message", options: ["a"] }),
      result(),
    ]);
    expect(rows.map((row) => row.kind)).toEqual(["question", "work"]);
  });

  it("find the question the waiting card shows: the newest unanswered one, by its words", () => {
    const older = ask("Which database should we use?");
    const newer = ask("Which framework should we use for the new dashboard?");
    const rows = conversationRows([older, entry("assistant", "One more thing."), newer]).reverse();
    // The terminal wraps the question across rows, under the dialog's own header.
    expect(
      cardQuestion(rows, "☐ Framework\nWhich framework should we use for the new\ndashboard?"),
    ).toBe(newer.id);
    // Only its last row on screen is still that question.
    expect(cardQuestion(rows, "for the new dashboard?")).toBe(newer.id);
  });

  it("find none when the waiting card asks something else", () => {
    const older = ask("Which database should we use?");
    const newer = ask("Which framework should we use?");
    const rows = conversationRows([older, newer]).reverse();
    // Must not fire: a permission dialog, the older question, no words, or no card at all.
    expect(cardQuestion(rows, "Bash command\nmake test\nDo you want to proceed?")).toBeNull();
    expect(cardQuestion(rows, "Which database should we use?")).toBeNull();
    expect(cardQuestion(rows, "use?")).toBeNull();
    expect(cardQuestion(rows, "")).toBeNull();
    expect(cardQuestion(rows, null)).toBeNull();
    // An answered question is not on the card, whatever the card says.
    const answered = conversationRows([
      newer,
      entry("tool-result", "Tool result", {
        detail: 'User has answered your questions: "Which framework should we use?"="Red".',
      }),
    ]).reverse();
    expect(cardQuestion(answered, "Which framework should we use?")).toBeNull();
  });
});

describe("step title cuts", () => {
  it("splits a file's title into tool, folders and name", async () => {
    const { titleCut } = await import("../src/conversation/conversation-rows");
    expect(titleCut("Read file · src/votes/legislators_237yr.py", "read")).toEqual({
      kind: "path",
      tool: "Read file",
      folder: "src/votes/",
      file: "legislators_237yr.py",
    });
    expect(titleCut("Edit file · /abs/dir/a.ts · +3 −1", "edit")).toEqual({
      kind: "path",
      tool: "Edit file",
      folder: "/abs/dir/",
      file: "a.ts",
    });
  });

  it("keeps the start of anything else, a command on two lines", async () => {
    const { titleCut } = await import("../src/conversation/conversation-rows");
    // A command with a path in it is still a command.
    expect(titleCut('Run command · git ls-files "src/*lda_bill*"', "run")).toEqual({
      kind: "text",
      lines: 2,
    });
    // No folder, a folder alone, a trailing slash, a summary that isn't one path, other kinds.
    for (const [title, kind] of [
      ["Read · f22.ts", "read"],
      ["Read · /", "read"],
      ["List · src/", "read"],
      ["Read file · Read the parser · src/a.ts", "read"],
      ["Read", "read"],
      ["Search · src/a/b", "search"],
      ["Thinking · 7.1s · Weighing src/a.ts", "other"],
    ] as const)
      expect(titleCut(title, kind)).toEqual({ kind: "text", lines: 1 });
  });
});

describe("running, background and missing results", () => {
  const work = (rows: ReturnType<typeof conversationRows>, index = 0) => {
    const row = rows.filter((r) => r.kind === "work")[index];
    if (row?.kind !== "work") throw new Error("no work row");
    return row;
  };
  const state = (
    rows: ReturnType<typeof conversationRows>,
    turn: { working: boolean; idle: boolean },
    index = 0,
  ) => {
    const row = work(rows, index);
    return row.steps.map((step) => stepState(step, { ...turn, settled: row.settled }));
  };
  const working = { working: true, idle: false };
  const idle = { working: false, idle: true };
  const unknown = { working: false, idle: false };

  it("puts each result under the call it names, whatever order parallel calls end in", () => {
    const rows = conversationRows([
      entry("tool-call", "Agent · first", { link: "linkAAAAAAAA" }),
      entry("tool-call", "Agent · second", { link: "linkBBBBBBBB" }),
      entry("tool-result", "Done (2 tool uses · 1k tokens · 3s)", { link: "linkBBBBBBBB" }),
    ]);
    const row = work(rows);
    expect(row.steps.map((step) => [step.call?.text, step.result?.text ?? null])).toEqual([
      ["Agent · first", null],
      ["Agent · second", "Done (2 tool uses · 1k tokens · 3s)"],
    ]);
    // The first subagent still runs while the agent works; the second is done.
    expect(state(rows, working)).toEqual(["running", "done"]);
  });

  it("pairs a result with its call across the agent's text between parallel calls", () => {
    const rows = conversationRows([
      entry("tool-call", "Agent · a", { link: "linkAAAAAAAA" }),
      entry("assistant", "Started a; starting b."),
      entry("tool-call", "Agent · b", { link: "linkBBBBBBBB" }),
      entry("tool-result", "Done a", { link: "linkAAAAAAAA" }),
      entry("tool-result", "Done b", { link: "linkBBBBBBBB" }),
    ]);
    const first = work(rows, 0);
    const second = work(rows, 1);
    expect(first.steps.map((s) => s.result?.text)).toEqual(["Done a"]);
    expect(second.steps.map((s) => [s.call?.text, s.result?.text])).toEqual([
      ["Agent · b", "Done b"],
    ]);
    expect(state(rows, idle, 0)).toEqual(["done"]);
    expect(state(rows, idle, 1)).toEqual(["done"]);
  });

  it("never pairs a result with a call that names another, and answers unnamed ones in order", () => {
    const rows = conversationRows([
      entry("tool-call", "Read · a", { link: "linkAAAAAAAA" }),
      entry("tool-call", "Read · b", { link: "linkBBBBBBBB" }),
      entry("tool-result", "Tool result", { link: "linkCCCCCCCC" }),
    ]);
    expect(work(rows).steps.map((step) => [!!step.call, !!step.result])).toEqual([
      [true, false],
      [true, false],
      [false, true],
    ]);
    const plain = conversationRows([call("Read · a"), call("Read · b"), result()]);
    expect(work(plain).steps.map((step) => !!step.result)).toEqual([true, false]);
  });

  it("never shows a finished command as running, working or not", () => {
    const rows = conversationRows([call("Bash · sleep 3"), result()]);
    for (const turn of [working, idle, unknown]) expect(state(rows, turn)).toEqual(["done"]);
  });

  it("says a call has no result once the agent is idle, and runs only while it works", () => {
    const rows = conversationRows([entry("user", "go"), call("Bash · sleep 300")]);
    expect(state(rows, working)).toEqual(["running"]);
    expect(state(rows, idle)).toEqual(["none"]);
    // Neither known, such as while it waits on a permission prompt: no claim either way.
    expect(state(rows, unknown)).toEqual(["pending"]);
  });

  it("says a call has no result once the turn moved on, even while a new one works", () => {
    for (const end of [
      entry("user", "next"),
      entry("status", "Interrupted"),
      entry("status", "Worked for 2s"),
    ]) {
      const rows = conversationRows([call("Bash · sleep 300"), end]);
      expect(work(rows).settled).toBe(true);
      expect(state(rows, working)).toEqual(["none"]);
    }
    // The agent's own words, or a notice, don't end its turn: a call before them still runs.
    for (const after of [entry("assistant", "Meanwhile…"), entry("status", "Background done")]) {
      const rows = conversationRows([call("Bash · sleep 300"), after]);
      expect(state(rows, working)).toEqual(["running"]);
    }
  });

  it("shows work sent to the background as running there until its end is seen", () => {
    const start = [
      entry("tool-call", "Bash · sleep 8; echo bg-done", { link: "linkAAAAAAAA", at: 5 }),
      entry("tool-result", "Running in the background", {
        link: "linkAAAAAAAA",
        job: "jobAAAAAAAAA",
        jobState: "started",
      }),
      entry("assistant", "Started it."),
    ];
    const running = conversationRows(start);
    expect(work(running).steps[0]?.job).toBe("running");
    expect(work(running).background).toBe(1);
    // Still running in the background after the turn ends: not "no result", not done.
    expect(state(running, idle)).toEqual(["background"]);
    expect(runningJobs(start)).toBe(1);

    const done = [
      ...start,
      entry("status", 'Background command "Sleep" completed (exit code 0)', {
        job: "jobAAAAAAAAA",
        jobState: "finished",
      }),
    ];
    const finished = conversationRows(done);
    expect(work(finished).steps[0]?.job).toBe("finished");
    expect(state(finished, working)).toEqual(["done"]);
    expect(runningJobs(done)).toBe(0);

    const failedRows = conversationRows([
      ...start,
      entry("status", "Background command failed", { job: "jobAAAAAAAAA", jobState: "failed" }),
    ]);
    expect(work(failedRows).steps[0]).toMatchObject({ job: "failed", failed: true });
    expect(work(failedRows).failed).toBe(1);
  });

  it("lets a job's own step say it stopped, such as a cancelled schedule", () => {
    const row = work(
      conversationRows([
        entry("tool-call", "Schedule · cron (every 20 minutes)"),
        entry("tool-result", "Tool result", { job: "jobAAAAAAAAA", jobState: "stopped" }),
      ]),
    );
    expect(row.steps[0]?.job).toBe("stopped");
    expect(row.title).toBe("Scheduled 1 job");
  });

  it("ends a job its stop call stopped, without marking the stop call itself", () => {
    const entries = [
      call("Bash · sleep 120"),
      entry("tool-result", "Running in the background", {
        job: "jobAAAAAAAAA",
        jobState: "started",
      }),
      call("TaskStop · bcu77fsl5"),
      entry("tool-result", "Tool result", { job: "jobAAAAAAAAA", jobState: "stopped" }),
    ];
    const row = work(conversationRows(entries));
    expect(row.steps.map((step) => step.job ?? null)).toEqual(["stopped", null]);
    expect(row.title).toBe("Ran 1 command, managed 1 background task");
    expect(runningJobs(entries)).toBe(0);
  });
});

describe("rows rebuilt as a chat grows", () => {
  /** A small seeded generator, so a failure repeats. */
  const random = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const someEntry = (n: number, next: () => number): ConversationWireEntry => {
    const pick = Math.floor(next() * 10);
    const link = `l${Math.floor(next() * 12)}`;
    const job = `j${Math.floor(next() * 5)}`;
    const id = `e${n}`;
    if (pick < 2) return { id, kind: "user", text: `Ask ${n}` };
    if (pick < 4) return { id, kind: "assistant", text: `Reply ${n}` };
    if (pick === 4)
      return {
        id,
        kind: "tool-call",
        text: "Plan",
        style: "checklist",
        detail: next() < 0.2 ? "" : `x ${n}`,
      };
    if (pick === 5) return { id, kind: "group", text: "Thought for 3s" };
    if (pick < 8) return { id, kind: "tool-call", text: "Bash", ...(next() < 0.8 && { link }) };
    const state = (["started", "completed", "failed", "stopped"] as const)[Math.floor(next() * 4)]!;
    return {
      id,
      kind: "tool-result",
      text: "ok",
      ...(next() < 0.8 && { link }),
      ...(next() < 0.4 && { job, jobState: state }),
    } as ConversationWireEntry;
  };

  it("gives the same rows as building the whole chat afresh, however it changed", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const next = random(seed);
      let n = 0;
      let entries: ConversationWireEntry[] = [];
      let rows = conversationRows(entries);
      for (let step = 0; step < 40; step++) {
        const fresh = () =>
          Array.from({ length: 1 + Math.floor(next() * 4) }, () => someEntry(n++, next));
        const change = next();
        if (change < 0.6) entries = [...entries, ...fresh()];
        else if (change < 0.8 && entries.length)
          entries = [...entries.slice(0, -1), { ...entries.at(-1)!, text: `Edited ${step}` }];
        else if (change < 0.9) entries = [...fresh(), ...entries];
        else entries = entries.slice(0, Math.floor(entries.length * next()));
        // The same history without the shortcut: `previous` given as rows it knows nothing about.
        const whole = conversationRows(entries, [...rows]);
        rows = conversationRows(entries, rows);
        expect(rows, `seed ${seed}, step ${step}`).toEqual(whole);
        expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
      }
    }
  });

  it("keeps the very rows of finished turns while a reply is written", () => {
    const done = Array.from({ length: 40 }, (_, n): ConversationWireEntry[] => [
      { id: `u${n}`, kind: "user", text: "Ask" },
      { id: `c${n}`, kind: "tool-call", text: "Bash", link: `k${n}` },
      { id: `r${n}`, kind: "tool-result", text: "ok", link: `k${n}` },
    ]).flat();
    const before = conversationRows([...done, { id: "a", kind: "assistant", text: "Wri" }]);
    const after = conversationRows(
      [...done, { id: "a", kind: "assistant", text: "Written" }],
      before,
    );
    const last = after.findLastIndex((row) => row.kind === "user");
    for (let i = 0; i < last; i++) expect(after[i]).toBe(before[i]);
    expect(after.at(-1)).toMatchObject({ entry: { text: "Written" } });
  });
});

it("reads code indented under a list item, after a blank line and after more code", () => {
  const blocks = markdownBlocks(
    "- one\n\n    ```\n    a\n    ```\n\n    ```\n    b\n    ```\nback",
  );
  expect(blocks.map((block) => (block.kind === "code" ? block.text : block.kind))).toEqual([
    "list",
    "a",
    "b",
    "paragraph",
  ]);
  // Back at the margin the list is over, and such an indent means nothing again.
  expect(markdownBlocks("- one\n\nwords\n\n    ```\n    a").some((b) => b.kind === "code")).toBe(
    false,
  );
});

it("ends a list at code on the margin", () => {
  const source = "- item\n\n```\na\n```\n\n    ```words\n    more";
  expect(markdownBlocks(source).map((block) => block.kind)).toEqual(["list", "code", "paragraph"]);
});

it("reads a heading's words without the marks that close it", () => {
  const text = (source: string) => {
    const [block] = markdownBlocks(source);
    return block?.kind === "heading" ? block.inline.map((part) => part.text).join("") : null;
  };
  expect(text("## Title ##  ")).toBe("Title");
  expect(text("# a # b")).toBe("a # b");
});

it.each([
  ["a heading", `# a${" ".repeat(50_000)}b`],
  ["a heading's marks", `# a${"#".repeat(100_000)}b`],
  ["a table's rule", `| a\n---${" ".repeat(100_000)}x`],
  ["a wrapped item", `- a\n${"  x\n".repeat(50_000)}`],
])("stays quick on a long line in %s", (_, source) => {
  const start = performance.now();
  markdownBlocks(source);
  expect(performance.now() - start).toBeLessThan(1500);
});
