/**
 * The Markdown subset agent replies use: headings, lists, block quotes, code blocks and
 * paragraphs, with inline code, emphasis and links. No HTML and no images; anything else
 * stays as plain text, so nothing an agent writes can load remote content.
 */
/** `strong` marks code, italics or a link inside bold text, such as **run `make`**. */
export type MarkdownInline =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "bold"; readonly text: string }
  | { readonly kind: "code"; readonly text: string; readonly strong?: true }
  | { readonly kind: "italic"; readonly text: string; readonly strong?: true }
  | { readonly kind: "link"; readonly text: string; readonly url: string; readonly strong?: true }
  /** A link to a file on the computer: `target` as written, such as `src/a.ts#L3`. */
  | {
      readonly kind: "file";
      readonly text: string;
      readonly target: string;
      readonly strong?: true;
    };
export type MarkdownBlock =
  | { readonly kind: "paragraph" | "quote"; readonly inline: readonly MarkdownInline[] }
  | { readonly kind: "heading"; readonly level: number; readonly inline: readonly MarkdownInline[] }
  | {
      readonly kind: "list";
      readonly ordered: boolean;
      readonly items: readonly {
        readonly key: string;
        readonly marker: string;
        readonly depth: number;
        /** A task list item, `- [x]` or `- [ ]`: its box replaces the marker. */
        readonly task?: "done" | "open";
        readonly inline: readonly MarkdownInline[];
      }[];
    }
  | { readonly kind: "rule" }
  | {
      readonly kind: "table";
      readonly header: readonly string[];
      readonly rows: readonly (readonly string[])[];
      /** Rows and columns past the limits below, left out of `rows` and `header`. */
      readonly omitted: { readonly rows: number; readonly columns: number };
    }
  | {
      readonly kind: "code";
      readonly language: string;
      readonly text: string;
      readonly open: boolean;
    };

const FENCE_START = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/**
 * A code fence's marker and language. A backtick fence's info string can't contain backticks
 * (CommonMark), so ```inline``` stays inline code. Two simple steps keep long lines linear.
 */
export function fenceOf(line: string): { marker: string; language: string } | null {
  const start = FENCE_START.exec(line);
  if (!start) return null;
  const [, marker, rest] = start as unknown as [string, string, string];
  if (marker[0] === "`" && rest.includes("`")) return null;
  return { marker, language: /^\s*([\w+-]*)/.exec(rest)![1]! };
}
/** Whether `line` ends the code that `marker` began. */
export function closesFence(line: string, marker: string): boolean {
  const mark = line.trim();
  return mark.length >= marker.length && mark === marker[0]!.repeat(mark.length);
}
const HEADING = /^ {0,3}(#{1,6})\s+(.*)$/;
/** A heading's words without its closing `#`s, one step at a time so long lines stay linear. */
function headingText(text: string): string {
  const kept = text.trimEnd();
  let end = kept.length;
  while (kept[end - 1] === "#") end--;
  return kept.slice(0, end).trimEnd();
}
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
/** A task box at the start of an item, `[x]`, `[ ]` or `[]`. */
const TASK = /^\[([ xX]?)\]\s+(.*)$/;
/** A task line without a bullet, such as `[x] 1. Add comment`. */
const TASK_LINE = /^(\s*)\[[ xX]?\]\s+\S/;
/** A list item: a bullet or number, or a bare task box read as a bullet. */
function itemOf(line: string): { indent: string; marker: string; text: string } | null {
  const item = ITEM.exec(line);
  if (item) return { indent: item[1]!, marker: item[2]!, text: item[3]! };
  const task = TASK_LINE.exec(line);
  return task ? { indent: task[1]!, marker: "-", text: line.trimStart() } : null;
}
const INDENTED = /^(?: {4}|\t)/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
// Bounded spans, and no `[` inside a link label, keep long unclosed runs such as `[[[[` linear.
// A file link's target may hold a route's own `[fp]` or `(group)` names, closed, as a path does.
// Right after a name or a bracket, `handlers[type](event)` is code, not a link to a file.
// Code in double backticks may hold a single one. A link may end in a title, which isn't shown.
const INLINE =
  /(?<!`)``(?!`)([^\n]{1,2000}?)(?<!`)``(?!`)|`([^`\n]{1,2000})`|\*\*([^*\n]{1,2000})\*\*|__([^_\n]{1,2000})__|\[([^[\]\n]{1,500})\]\((https?:\/\/[^\s)]{1,2000})(?:[ \t]{1,20}(?:"[^"\n]{0,300}"|'[^'\n]{0,300}'))?\)|(?<![\w)\]])\[([^[\]\n]{1,500})\]\(((?:file:\/\/|(?![a-zA-Z][\w+.-]*:))(?:[\w./~#:+@%-]|\[[\w.@+-]{1,255}\]|\([\w.@+-]{1,255}\)){1,2000})(?:[ \t]{1,20}(?:"[^"\n]{0,300}"|'[^'\n]{0,300}'))?\)|(?<![\w*])\*([^*\n]{1,2000})\*(?![\w*])|(?<![\w_])_([^_\n]{1,2000})_(?![\w_])/g;
/** What one table may draw: an agent's reply is untrusted, and a sparse one could be vast. */
export const TABLE_LIMITS = { columns: 12, rows: 100, cell: 200 } as const;
// Each space belongs to the mark before it, so a long run of them is read once.
const TABLE_RULE = /^\s*(?:\|\s*)?:?-+:?\s*(?:\|\s*:?-+:?\s*)*(?:\|\s*)?$/;
/** A table's cells, as plain text: its column grid can't hold styled runs. */
function tableCells(line: string): string[] {
  const row = line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "");
  // A bar inside inline code, or after a backslash, is the cell's own.
  const cells: string[] = [];
  let cell = "";
  /** Lengths of backtick run with none like it further on: looked for once each. */
  const unclosed = new Set<number>();
  for (let i = 0; i < row.length; i++) {
    const c = row[i]!;
    if (c === "`") {
      // Code runs to the next run of as many backticks.
      let length = 1;
      while (row[i + length] === "`") length++;
      let end = -1;
      for (let j = i + length; !unclosed.has(length) && j < row.length; j++) {
        if (row[j] !== "`") continue;
        let run = 1;
        while (row[j + run] === "`") run++;
        if (run === length) {
          end = j + run;
          break;
        }
        j += run - 1;
      }
      if (end < 0) unclosed.add(length);
      const to = end < 0 ? i + length : end;
      cell += row.slice(i, to);
      i = to - 1;
    } else if (c === "\\" && row[i + 1] === "|") {
      cell += "\\|";
      i++;
    } else if (c === "|") {
      cells.push(cell);
      cell = "";
    } else cell += c;
  }
  cells.push(cell);
  return cells.map((cell) => {
    const text = markdownInline(cell.trim().replace(/\\\|/g, "|"))
      .map((part) => part.text)
      .join("");
    return text.length > TABLE_LIMITS.cell ? `${text.slice(0, TABLE_LIMITS.cell - 1)}…` : text;
  });
}
/** A bullet, or a numbered item from 1, can start a list straight under a paragraph line. */
const LIST_START = /^\s*(?:[-*+]|1[.)])\s/;

/** Whether `line` begins a list, `inParagraph` when it comes straight under a paragraph's line. */
export function startsList(line: string, inParagraph: boolean): boolean {
  return !!itemOf(line) && (!inParagraph || LIST_START.test(line) || TASK_LINE.test(line));
}

export function markdownInline(text: string): MarkdownInline[] {
  const parts: MarkdownInline[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    if (match.index > last) parts.push({ kind: "text", text: text.slice(last, match.index) });
    const [, wide, code, bold, boldAlt, label, url, local, target, italic, italicAlt] = match;
    // One space inside each end only keeps the marks apart.
    if (wide !== undefined)
      parts.push({ kind: "code", text: wide.trim() ? wide.replace(/^ (.*) $/, "$1") : wide });
    else if (code !== undefined) parts.push({ kind: "code", text: code });
    else if (bold !== undefined || boldAlt !== undefined)
      // Bold can't contain its own marker, so this nests exactly one level.
      for (const part of markdownInline((bold ?? boldAlt)!)) {
        if (part.kind === "text" || part.kind === "bold")
          parts.push({ kind: "bold", text: part.text });
        else parts.push({ ...part, strong: true });
      }
    else if (label !== undefined) parts.push({ kind: "link", text: label, url: url! });
    // A link to a file on the computer opens in the viewer, where the session can place it.
    else if (local !== undefined) parts.push({ kind: "file", text: local, target: target! });
    else parts.push({ kind: "italic", text: (italic ?? italicAlt)! });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ kind: "text", text: text.slice(last) });
  return parts;
}

/**
 * One paragraph's lines as text. An agent's reply breaks where it says; a document is wrapped by
 * its editor, so only a line ending in two spaces or a backslash breaks there.
 */
function joinLines(lines: readonly string[], wrapped: boolean): string {
  if (!wrapped) return lines.join("\n");
  let text = "";
  lines.forEach((line, index) => {
    const slash = line.endsWith("\\");
    text += (slash ? line.slice(0, -1) : line).trim();
    if (index < lines.length - 1) text += slash || line.endsWith("  ") ? "\n" : " ";
  });
  return text;
}

/** Whether line `at` is a list item indented under another. */
function nestedItemAt(lines: readonly string[], at: number): boolean {
  const line = lines[at];
  return line !== undefined && /^\s/.test(line) && itemOf(line) !== null;
}

/** The list that starts at line `from`, and the first line after it. */
function listAt(
  lines: readonly string[],
  from: number,
): { block: MarkdownBlock & { kind: "list" }; next: number } {
  let i = from;
  // Each item's words are read once whole: a link may be wrapped over two lines.
  const items: {
    key: string;
    marker: string;
    indent: number;
    task?: "done" | "open";
    text: string;
  }[] = [];
  const ordered = /\d/.test(itemOf(lines[from]!)!.marker);
  for (; i < lines.length; i++) {
    const item = itemOf(lines[i]!);
    if (item) {
      const numbered = /\d/.test(item.marker);
      const marker = numbered ? item.marker.replace(")", ".") : "•";
      const task = TASK.exec(item.text);
      items.push({
        key: String(i),
        marker,
        indent: item.indent.replace(/\t/g, "  ").length,
        ...(task && { task: task[1]!.trim() ? ("done" as const) : ("open" as const) }),
        // A numbered task keeps its number in the text, as its box takes the marker's place.
        text: task ? `${numbered ? `${marker} ` : ""}${task[2]!}` : item.text,
      });
    } else if (fenceOf(lines[i]!.trimStart())) {
      // A code block inside an item ends the list here and is read as code below.
      break;
    } else if (lines[i]!.trim() && /^\s{2,}/.test(lines[i]!) && items.length) {
      // A wrapped line continues the previous item.
      items.at(-1)!.text += ` ${lines[i]!.trim()}`;
    } else if (!lines[i]!.trim() && items.length && nestedItemAt(lines, i + 1)) {
      // A blank line before a nested item leaves it in this list, as deep as its siblings.
    } else break;
  }
  // A list indented by four spaces throughout, from the margin, nests one level for each four.
  const step =
    items.some((item) => !item.indent) && items.every((item) => item.indent % 4 === 0) ? 4 : 2;
  const block = {
    kind: "list" as const,
    ordered,
    items: items.map(({ indent, text, ...item }) => ({
      ...item,
      depth: Math.min(3, Math.floor(indent / step)),
      inline: markdownInline(text),
    })),
  };
  return { block, next: i };
}

/**
 * `wrapped`: the source is a document whose lines its editor wrapped (see `joinLines`).
 * `inList`: it goes on under a list, until a line back at the margin: code in an item is indented
 * as the item is.
 */
export function markdownBlocks(
  source: string,
  { wrapped = false, inList = false }: { wrapped?: boolean; inList?: boolean } = {},
): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let paragraph: string[] = [];
  /** Whether the paragraph began under a list item, as a note after its code does. */
  let paragraphInList = false;
  const endParagraph = () => {
    if (paragraph.length)
      blocks.push({ kind: "paragraph", inline: markdownInline(joinLines(paragraph, wrapped)) });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\S/.test(line)) inList = false;
    const fence = fenceOf(inList ? line.trimStart() : line);
    if (fence) {
      endParagraph();
      const marker = fence.marker;
      // A fence indented under a list item indents its code the same way; drop that indent.
      const indent = line.length - line.trimStart().length;
      const body: string[] = [];
      let open = true;
      for (i++; i < lines.length; i++) {
        if (closesFence(lines[i]!, marker)) {
          open = false;
          break;
        }
        const own = lines[i]!.length - lines[i]!.trimStart().length;
        body.push(lines[i]!.slice(Math.min(indent, own)));
      }
      blocks.push({
        kind: "code",
        language: fence.language,
        text: body.join("\n"),
        open,
      });
      continue;
    }
    if (!line.trim()) {
      endParagraph();
      continue;
    }
    // A document's code may be marked by its indent alone, after a blank line and outside a list.
    if (
      wrapped &&
      !inList &&
      !paragraph.length &&
      INDENTED.test(line) &&
      (i === 0 || !lines[i - 1]!.trim())
    ) {
      const body: string[] = [];
      for (; i < lines.length && (INDENTED.test(lines[i]!) || !lines[i]!.trim()); i++)
        body.push(lines[i]!.replace(INDENTED, ""));
      i--;
      while (body.length && !body.at(-1)!.trim()) body.pop();
      blocks.push({ kind: "code", language: "", text: body.join("\n"), open: false });
      continue;
    }
    if (RULE.test(line) && !paragraph.length) {
      blocks.push({ kind: "rule" });
      continue;
    }
    // A header row, then its `|---|` rule; rows run until a line without a cell divider.
    if (line.includes("|") && TABLE_RULE.test(lines[i + 1] ?? "") && lines[i + 1]!.includes("-")) {
      const header = tableCells(line);
      if (tableCells(lines[i + 1]!).length === header.length) {
        endParagraph();
        const rows: string[][] = [];
        let extraRows = 0;
        let columns = header.length;
        for (i += 2; i < lines.length && lines[i]!.includes("|") && lines[i]!.trim(); i++) {
          if (rows.length >= TABLE_LIMITS.rows) {
            extraRows++;
            continue;
          }
          const cells = tableCells(lines[i]!);
          columns = Math.max(columns, cells.length);
          rows.push(cells.slice(0, TABLE_LIMITS.columns));
        }
        i--;
        blocks.push({
          kind: "table",
          header: header.slice(0, TABLE_LIMITS.columns),
          rows,
          omitted: { rows: extraRows, columns: Math.max(0, columns - TABLE_LIMITS.columns) },
        });
        continue;
      }
    }
    const heading = HEADING.exec(line);
    if (heading) {
      endParagraph();
      blocks.push({
        kind: "heading",
        level: heading[1]!.length,
        inline: markdownInline(headingText(heading[2]!)),
      });
      continue;
    }
    const first = itemOf(line);
    // Under an item's note the list goes on, whatever its next number: back out from the note,
    // not a number an editor wrapped to the start of one of its lines.
    const resumes =
      paragraphInList && !!first && first.indent.length < /^\s*/.exec(paragraph[0]!)![0].length;
    if (first && (startsList(line, paragraph.length > 0) || resumes)) {
      endParagraph();
      const list = listAt(lines, i);
      blocks.push(list.block);
      i = list.next - 1;
      inList = true;
      continue;
    }
    const quote = QUOTE.exec(line);
    if (quote) {
      endParagraph();
      const body: string[] = [];
      for (; i < lines.length; i++) {
        const next = QUOTE.exec(lines[i]!);
        if (!next) break;
        body.push(next[1]!);
      }
      i--;
      blocks.push({ kind: "quote", inline: markdownInline(joinLines(body, wrapped)) });
      continue;
    }
    if (!paragraph.length) paragraphInList = inList;
    paragraph.push(line);
  }
  endParagraph();
  return blocks;
}
