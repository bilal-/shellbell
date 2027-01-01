/**
 * A Markdown table drawn the way a terminal agent draws one: box lines around columns of
 * monospace text. Columns shrink, widest first, to fit `width` characters, and their cells
 * wrap; a table that still can't fit keeps its narrowest columns and scrolls sideways.
 */
export interface TableLines {
  readonly lines: readonly string[];
  /** How many of the lines, after the top border, belong to the header row. */
  readonly headerLines: number;
  /** Rows left out because drawing them would pass `TABLE_CHARS`. */
  readonly cutRows: number;
}

/** The most text one drawn table may hold, whatever its rows and cells. */
export const TABLE_CHARS = 32_000;

const MIN_COLUMN = 6;

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    let rest = word;
    while (rest.length > width) {
      if (line) out.push(line);
      line = "";
      out.push(rest.slice(0, width));
      rest = rest.slice(width);
    }
    if (!rest) continue;
    if (!line) line = rest;
    else if (line.length + 1 + rest.length <= width) line += ` ${rest}`;
    else {
      out.push(line);
      line = rest;
    }
  }
  out.push(line);
  return out;
}

export function tableLines(
  header: readonly string[],
  rows: readonly (readonly string[])[],
  width: number,
): TableLines {
  const columns = Math.max(header.length, ...rows.map((row) => row.length));
  const cell = (row: readonly string[], c: number) => row[c] ?? "";
  const widths = Array.from({ length: columns }, (_, c) =>
    Math.max(1, ...[header, ...rows].map((row) => cell(row, c).length)),
  );
  // Each column costs its text plus one space either side and a divider; then one more border.
  const total = () => widths.reduce((sum, w) => sum + w + 3, 1);
  while (total() > width) {
    const widest = widths.indexOf(Math.max(...widths));
    if (widths[widest]! <= MIN_COLUMN) break;
    widths[widest] = Math.max(MIN_COLUMN, widths[widest]! - Math.max(1, total() - width));
  }
  const border = (left: string, middle: string, right: string) =>
    left + widths.map((w) => "─".repeat(w + 2)).join(middle) + right;
  const row = (values: readonly string[]) => {
    const wrapped = widths.map((w, c) => wrap(cell(values, c), w));
    const height = Math.max(...wrapped.map((lines) => lines.length));
    return Array.from(
      { length: height },
      (_, l) => `│ ${wrapped.map((lines, c) => (lines[l] ?? "").padEnd(widths[c]!)).join(" │ ")} │`,
    );
  };
  const head = row(header);
  const lines = [border("┌", "┬", "┐"), ...head, border("├", "┼", "┤")];
  let size = lines.reduce((sum, line) => sum + line.length, 0);
  let drawn = 0;
  for (const [index, values] of rows.entries()) {
    const next = [...(index > 0 ? [border("├", "┼", "┤")] : []), ...row(values)];
    const added = next.reduce((sum, line) => sum + line.length, 0);
    if (size + added > TABLE_CHARS) break;
    lines.push(...next);
    size += added;
    drawn++;
  }
  lines.push(border("└", "┴", "┘"));
  return { lines, headerLines: head.length, cutRows: rows.length - drawn };
}

/** How many rows a table says aloud before it says how many are left. */
const SPOKEN_ROWS = 12;

/**
 * A table as a screen reader says it: its size, then each row's cells with their column's name.
 * The drawn table is box lines, which read aloud as nothing but their names.
 */
export function tableSpoken(
  header: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const columns = Math.max(header.length, ...rows.map((row) => row.length));
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const said = rows.slice(0, SPOKEN_ROWS).map((row, r) => {
    const cells = Array.from({ length: columns }, (_, c) =>
      [header[c]?.trim(), row[c]?.trim() || "empty"].filter(Boolean).join(" "),
    );
    return `Row ${r + 1}: ${cells.join(", ")}.`;
  });
  const left = rows.length - said.length;
  return [
    `Table, ${count(columns, "column")}, ${count(rows.length, "row")}.`,
    ...said,
    ...(left > 0 ? [`${count(left, "more row")}.`] : []),
  ].join(" ");
}
