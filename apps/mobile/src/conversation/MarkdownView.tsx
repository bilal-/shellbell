import * as Clipboard from "expo-clipboard";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { FONT, tokens } from "../theme/tokens";
import { CELL, green, TABLE_ROW, useType } from "./conversation-type";
import { FileLink, Linked, useFileTarget, WebLink } from "./LinkedText";
import { webLink } from "./links";
import { type MarkdownBlock, type MarkdownInline, markdownBlocks } from "./markdown";
import { useOpen } from "./reading-place";
import { tableLines, tableSpoken } from "./table";

const CODE_LINES = 30;

/** A Markdown link to a file: opens in the viewer, or reads as code where it can't. */
function MarkdownFileLink({
  part,
  style,
}: {
  part: { text: string; target: string };
  style: object;
}) {
  const target = useFileTarget(part.target);
  return (
    <FileLink
      target={target}
      text={part.text}
      style={
        target ? style : { ...style, color: tokens.terminal16[6], backgroundColor: tokens.surface2 }
      }
    />
  );
}

/** Prose inlines: bold and italic in the system face, code in the terminal's. */
function Inline({ parts }: { parts: readonly MarkdownInline[] }) {
  const { inlineCode } = useType();
  return parts.map((part, index) => {
    const key = `${index}`;
    const bold = "strong" in part && !!part.strong;
    const strong = bold ? ({ fontWeight: "700" } as const) : null;
    if (part.kind === "code")
      return (
        <Text
          key={key}
          style={{
            ...inlineCode,
            ...(bold && { fontFamily: FONT.bold }),
            color: tokens.terminal16[6],
            backgroundColor: tokens.surface2,
          }}
        >
          <Linked text={part.text} />
        </Text>
      );
    if (part.kind === "bold")
      return (
        <Text key={key} style={{ fontWeight: "700" }}>
          <Linked text={part.text} />
        </Text>
      );
    if (part.kind === "italic")
      return (
        <Text key={key} style={{ fontStyle: "italic", ...strong }}>
          <Linked text={part.text} />
        </Text>
      );
    if (part.kind === "link")
      // The same checks as a bare address: `[localhost](https://localhost@evil.example)` stays text.
      return webLink(part.url) ? (
        <WebLink key={key} url={part.url} text={part.text} style={strong ?? undefined} />
      ) : (
        <Text key={key} style={strong}>
          {part.text}
        </Text>
      );
    if (part.kind === "file")
      return (
        <MarkdownFileLink
          key={key}
          part={part}
          style={{ ...inlineCode, ...(bold && { fontFamily: FONT.bold }) }}
        />
      );
    return <Linked key={key} text={part.text} />;
  });
}

/** The terminal font's own copy and check icons (Nerd Font glyphs, bundled with the app). */
const COPY_ICON = "\uF0C5";
const COPIED_ICON = "\uF00C";
/** Width kept clear at the right of a code block for its copy button, so no code sits under it. */
const COPY_WIDTH = 36;

/** How long a copy control shows it copied before it reads as a copy control again. */
const COPIED_MS = 1500;

/**
 * Copies `text`, and says so for a moment: whether it just copied, and the copy itself. A
 * timer left when the row goes away is cleared with it.
 */
export function useCopy(text: string): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  const copy = () => {
    void Clipboard.setStringAsync(text).then(() => {
      if (!mounted.current) return;
      if (timer.current) clearTimeout(timer.current);
      setCopied(true);
      timer.current = setTimeout(() => {
        timer.current = null;
        setCopied(false);
      }, COPIED_MS);
    });
  };
  return [copied, copy];
}

function CodeBlock({ text: code, open }: { text: string; open: boolean }) {
  const { text, small, mono, note } = useType();
  const lines = code.split("\n");
  const [all, setAll] = useOpen(undefined, lines.length <= CODE_LINES);
  const [copied, copy] = useCopy(code);
  return (
    <View
      style={{
        backgroundColor: tokens.surface,
        borderLeftWidth: 2,
        borderLeftColor: tokens.border,
        borderRadius: 4,
      }}
    >
      {/* Code scrolls sideways in its own lane; the copy button sits in a strip to its right. */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ marginRight: COPY_WIDTH }}
      >
        <Text selectable style={{ ...text, paddingVertical: 8, paddingLeft: 10, paddingRight: 4 }}>
          <Linked text={all ? code : lines.slice(0, CODE_LINES).join("\n")} />
        </Text>
      </ScrollView>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={copied ? "Code copied" : "Copy code"}
        hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
        onPress={copy}
        style={{
          position: "absolute",
          top: 0,
          right: 0,
          width: COPY_WIDTH,
          height: Math.max(mono.lineHeight + 16, 32),
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ ...small, color: copied ? green : tokens.textMuted }}>
          {copied ? COPIED_ICON : COPY_ICON}
        </Text>
      </Pressable>
      {lines.length <= CODE_LINES ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={all ? "Show less" : `Show all ${lines.length} lines`}
          onPress={() => setAll(!all, all ? "below" : "above")}
          style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 10 }}
        >
          <Text style={small}>{all ? "[show less]" : `[show all ${lines.length} lines]`}</Text>
        </Pressable>
      )}
      {open ? (
        <Text style={{ ...note, paddingHorizontal: 10, paddingBottom: 8 }}>
          This code block hasn’t finished yet.
        </Text>
      ) : null}
    </View>
  );
}

function Table({
  header,
  rows,
  omitted,
}: {
  header: readonly string[];
  rows: readonly (readonly string[])[];
  omitted: { readonly rows: number; readonly columns: number };
}) {
  const { text, muted, mono, small } = useType();
  // Fit the columns to the width this reply has, in terminal cells; until it is measured, a
  // phone-sized guess avoids a first frame far wider than the screen.
  const [cells, setCells] = useState(40);
  const table = useMemo(() => tableLines(header, rows, cells), [header, rows, cells]);
  const spoken = useMemo(() => tableSpoken(header, rows), [header, rows]);
  return (
    <View
      // Said by its cells: the drawing is box lines, which a screen reader would name one by one.
      accessible
      accessibilityLabel={spoken}
      onLayout={(event) =>
        setCells(Math.max(12, Math.floor(event.nativeEvent.layout.width / (mono.fontSize * CELL))))
      }
    >
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        {/* Box lines only join up if a row is no taller than the `│` glyph itself. */}
        <Text selectable style={{ ...muted, lineHeight: Math.floor(mono.fontSize * TABLE_ROW) }}>
          {table.lines.map((line, index) => {
            // Border lines stay muted; the header row is bold, like the agent's screen.
            const head = index > 0 && index <= table.headerLines;
            const rule = /^[┌├└]/.test(line);
            return (
              <Text
                // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
                key={`${index}`}
                style={
                  rule ? undefined : { color: text.color, ...(head && { fontFamily: FONT.bold }) }
                }
              >
                {index > 0 ? "\n" : ""}
                {line}
              </Text>
            );
          })}
        </Text>
      </ScrollView>
      {omitted.rows + table.cutRows || omitted.columns ? (
        <Text style={small}>
          {[
            omitted.rows + table.cutRows ? `${omitted.rows + table.cutRows} more rows` : null,
            omitted.columns ? `${omitted.columns} more columns` : null,
          ]
            .filter(Boolean)
            .join(", ")}{" "}
          not shown
        </Text>
      ) : null}
    </View>
  );
}

/** Headings a little larger than prose by level, all bold; levels past 3 stay prose-sized. */
const HEADING_STEP = [0, 4, 2, 1] as const;

/** A done task gets a check, a pending one an empty box, where a bullet would be. */
const TASK_MARKER = { done: "✓", open: "☐" } as const;

/** Rendered Markdown for agent replies; plain text is a paragraph like any other. */
export function Markdown({
  text: source,
  blocks: parsed,
}: { text: string; blocks?: undefined } | { blocks: readonly MarkdownBlock[]; text?: undefined }) {
  const { prose, proseMuted, paragraph, textScale } = useType();
  const blocks = useMemo(() => parsed ?? markdownBlocks(source ?? ""), [parsed, source]);
  const indent = Math.round(prose.fontSize * 1.2);
  return (
    <View style={{ gap: paragraph }}>
      {blocks.map((block, index) => {
        const key = `${index}`;
        if (block.kind === "code")
          return <CodeBlock key={key} text={block.text} open={block.open} />;
        if (block.kind === "table")
          return (
            <Table key={key} header={block.header} rows={block.rows} omitted={block.omitted} />
          );
        if (block.kind === "rule")
          return <View key={key} style={{ height: 1, backgroundColor: tokens.border }} />;
        if (block.kind === "heading") {
          const size = prose.fontSize + (HEADING_STEP[block.level] ?? 0);
          return (
            <Text
              key={key}
              accessibilityRole="header"
              selectable
              style={{
                ...prose,
                fontSize: size,
                lineHeight: Math.round(size * 1.3),
                fontWeight: "700",
              }}
            >
              <Inline parts={block.inline} />
            </Text>
          );
        }
        if (block.kind === "quote")
          return (
            <View
              key={key}
              style={{ borderLeftWidth: 2, borderLeftColor: tokens.textFaint, paddingLeft: 10 }}
            >
              <Text selectable style={proseMuted}>
                <Inline parts={block.inline} />
              </Text>
            </View>
          );
        if (block.kind === "list") {
          // One marker column per list, wide enough for its longest marker, so items line up.
          const widest = Math.max(
            ...block.items.map((item) => (item.task ? 1 : item.marker.length)),
          );
          const markerWidth = Math.ceil(prose.fontSize * textScale * (0.62 * widest + 0.45));
          return (
            <View key={key} style={{ gap: Math.round(paragraph / 3) }}>
              {block.items.map((item) => (
                <View
                  key={item.key}
                  style={{ flexDirection: "row", paddingLeft: item.depth * indent }}
                >
                  <Text
                    style={{
                      ...proseMuted,
                      width: markerWidth,
                      ...(item.task === "done" && { color: green }),
                    }}
                  >
                    {item.task ? TASK_MARKER[item.task] : item.marker}
                  </Text>
                  <Text selectable style={{ ...prose, flex: 1 }}>
                    <Inline parts={item.inline} />
                  </Text>
                </View>
              ))}
            </View>
          );
        }
        return (
          <Text key={key} selectable style={prose}>
            <Inline parts={block.inline} />
          </Text>
        );
      })}
    </View>
  );
}
