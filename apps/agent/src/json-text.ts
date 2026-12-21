/**
 * Just enough of a JSON reader to edit one member of a settings file in place: where each value
 * starts and ends, so everything Shellbell doesn't change keeps its exact text and layout. The
 * text must already have parsed with `JSON.parse`.
 */
export type JsonNode =
  | { kind: "object"; start: number; end: number; members: JsonMember[] }
  | { kind: "array"; start: number; end: number; elements: JsonNode[] }
  | { kind: "value"; start: number; end: number };
export interface JsonMember {
  key: string;
  /** Where the key's opening quote is. */
  start: number;
  /** Just after the key's closing quote. */
  keyEnd: number;
  value: JsonNode;
}

export function scanJson(text: string): JsonNode {
  let i = 0;
  const space = () => {
    while (i < text.length && " \t\r\n".includes(text[i]!)) i++;
  };
  const string = () => {
    const start = i++;
    while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (): JsonNode => {
    space();
    const start = i;
    const c = text[i];
    if (c === "{") {
      i++;
      const members: JsonMember[] = [];
      space();
      while (text[i] !== "}") {
        if (text[i] === ",") i++;
        space();
        const at = i;
        const key = string();
        const keyEnd = i;
        space();
        i++; // :
        members.push({ key, start: at, keyEnd, value: value() });
        space();
      }
      return { kind: "object", start, end: ++i, members };
    }
    if (c === "[") {
      i++;
      const elements: JsonNode[] = [];
      space();
      while (text[i] !== "]") {
        if (text[i] === ",") i++;
        elements.push(value());
        space();
      }
      return { kind: "array", start, end: ++i, elements };
    }
    if (c === '"') string();
    else while (i < text.length && !",]} \t\r\n".includes(text[i]!)) i++;
    return { kind: "value", start, end: i };
  };
  return value();
}

/** How a file lays out its JSON: its indent (empty for one line), newline and key separator. */
export interface JsonStyle {
  indent: string;
  newline: string;
  colon: string;
}

export function jsonStyle(text: string, root: JsonNode): JsonStyle {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const first = root.kind === "object" ? root.members[0] : undefined;
  if (!first) return { indent: "  ", newline, colon: ": " };
  const before = text.slice(root.start + 1, first.start);
  const lead = /\n([ \t]*)$/.exec(before);
  const indent = lead ? lead[1]! : "";
  const between = text.slice(first.keyEnd, first.value.start);
  const colon = /[\r\n]/.test(between) ? (indent ? ": " : ":") : between;
  return { indent, newline, colon };
}

/** A value newly written at `depth`, in the file's style. */
export function formatJson(value: unknown, depth: number, style: JsonStyle): string {
  const text = JSON.stringify(value, null, style.indent || undefined);
  if (!style.indent) return text;
  return text
    .split("\n")
    .map((line, n) => (n ? style.indent.repeat(depth) + line : line))
    .join(style.newline);
}

/** Lays out an object's or array's items, each already text, at `depth`. */
export function layoutJson(
  open: "{" | "[",
  items: readonly string[],
  depth: number,
  style: JsonStyle,
): string {
  const close = open === "{" ? "}" : "]";
  if (!items.length) return open + close;
  if (!style.indent) return open + items.join(",") + close;
  const pad = style.newline + style.indent.repeat(depth + 1);
  return open + pad + items.join(`,${pad}`) + style.newline + style.indent.repeat(depth) + close;
}

/** The text with one top-level member set to `valueText`, or removed when it is null. */
export function setTopLevelMember(
  text: string,
  root: JsonNode,
  key: string,
  valueText: string | null,
  style: JsonStyle,
): string {
  if (root.kind !== "object") throw new Error("not a JSON object");
  const members = root.members;
  const at = members.findIndex((member) => member.key === key);
  if (at >= 0) {
    const member = members[at]!;
    if (valueText !== null)
      return text.slice(0, member.value.start) + valueText + text.slice(member.value.end);
    if (members.length === 1) return `${text.slice(0, root.start)}{}${text.slice(root.end)}`;
    // Take the member out with the comma that joins it to its neighbour.
    const [from, to] =
      at < members.length - 1
        ? [member.start, members[at + 1]!.start]
        : [members[at - 1]!.value.end, member.value.end];
    return text.slice(0, from) + text.slice(to);
  }
  if (valueText === null) return text;
  const entry = `${JSON.stringify(key)}${style.colon}${valueText}`;
  const last = members[members.length - 1];
  if (!last)
    return text.slice(0, root.start) + layoutJson("{", [entry], 0, style) + text.slice(root.end);
  const pad = style.indent ? style.newline + style.indent : "";
  return `${text.slice(0, last.value.end)},${pad}${entry}${text.slice(last.value.end)}`;
}

/**
 * An object's or array's items, each already text, joined the way the node in `text` joins its
 * own: its own space after the opening bracket, between items and before the closing one. A node
 * with no items yet is laid out in the file's style at `depth`.
 */
export function joinLike(
  text: string,
  node: JsonNode,
  items: readonly string[],
  depth: number,
  style: JsonStyle,
): string {
  const open = node.kind === "object" ? "{" : "[";
  const close = node.kind === "object" ? "}" : "]";
  const spans =
    node.kind === "object"
      ? node.members.map((member) => [member.start, member.value.end] as const)
      : node.kind === "array"
        ? node.elements.map((element) => [element.start, element.end] as const)
        : [];
  if (!items.length) return open + close;
  if (!spans.length) return layoutJson(open, items, depth, style);
  const pre = text.slice(node.start + 1, spans[0]![0]);
  const post = text.slice(spans[spans.length - 1]![1], node.end - 1);
  const sep =
    spans.length > 1
      ? text.slice(spans[0]![1], spans[1]![0])
      : /[\r\n]/.test(pre)
        ? `,${pre}`
        : pre || !style.indent
          ? ","
          : ", ";
  return open + pre + items.join(sep) + post + close;
}

/** Whether a node is written on one line. */
export const inline = (text: string, node: JsonNode) =>
  !/[\r\n]/.test(text.slice(node.start, node.end));
