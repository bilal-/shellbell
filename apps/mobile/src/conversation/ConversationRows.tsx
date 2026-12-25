import type { ConversationWireEntry } from "@shellbell/protocol";
import * as Clipboard from "expo-clipboard";
import {
  createContext,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { type AgentStyle, agentStyle } from "../agents/registry";
import { FONT, tokens } from "../theme/tokens";
import { formatElapsed } from "./agentStatus";
import {
  type ConversationRow,
  type ConversationStep,
  diffCounts,
  diffLineCounts,
  isDiff,
  JOB_OUTCOMES,
  NOT_ANSWERED,
  type RunningItem,
  type StepKind,
  type StepState,
  sameChange,
  stepKind,
  stepOutcome,
  stepState,
  titleCut,
} from "./conversation-rows";
import { FileLink, FileLinkContext, Linked, useFileTarget, useLinks, WebLink } from "./LinkedText";
import { webLink } from "./links";
import { type MarkdownBlock, type MarkdownInline, markdownBlocks } from "./markdown";
import { BreathingDot, Expand, Resizes } from "./motion";
import { tableLines } from "./table";

const CODE_LINES = 30;
const OUTPUT_LINES = 40;
/** A JetBrains Mono row is this many times its font size, as one xterm cell is tall. */
const ROW = 1.32;
/** A monospace character is this many times its font size wide. */
const CELL = 0.6;
/** JetBrains Mono's box-drawing glyphs are this many times the font size tall. */
const TABLE_ROW = 1.15;
/** The smallest tap target, in points, as on every other control in the app. */
const TAP = 44;
/** A work card's header is one control on its own, so it is a full tap tall at any text size. */
const WORK_TARGET = TAP;
/**
 * Step rows sit in lists and stay compact: they are drawn this tall and reach a full tap with
 * slop above and below.
 */
const STEP_TARGET = 32;
/** Slop that makes a row drawn `height` tall a full tap. */
const tapSlop = (height: number) => {
  const slop = Math.max(0, (TAP - height) / 2);
  return { top: slop, bottom: slop };
};

/** Prose is this many times the terminal's font size: about two points larger at phone sizes. */
const PROSE = 1.2;
/** Prose line height as a share of its size, for comfortable reading. */
const PROSE_ROW = 1.45;

/**
 * Two faces that follow the same font size setting as Terminal. Prose (what you and the agent
 * write, headings, lists, notices) uses the platform's own sans-serif, a little larger, for
 * reading. The agent's own screen (code, tables, diffs, tool steps, file names) keeps the
 * terminal's monospace font and row height, so columns and box lines still line up.
 */
export function conversationType(fontSize: number) {
  const lineHeight = Math.round(fontSize * ROW);
  const mono = { fontFamily: FONT.regular, fontSize, lineHeight } as const;
  const proseSize = Math.round(fontSize * PROSE);
  // No fontFamily: the system face (San Francisco on iOS, Roboto on Android).
  const prose = { fontSize: proseSize, lineHeight: Math.round(proseSize * PROSE_ROW) } as const;
  const noteSize = Math.max(fontSize, proseSize - 2);
  const note = { fontSize: noteSize, lineHeight: Math.round(noteSize * PROSE_ROW) } as const;
  return {
    lineHeight,
    /** The marker column: two cells, like the agent's own `⏺ ` and `⎿ `. */
    gutter: Math.ceil(fontSize * CELL * 2),
    mono,
    text: { ...mono, color: tokens.text },
    muted: { ...mono, color: tokens.textMuted },
    small: { ...mono, color: tokens.textMuted },
    prose: { ...prose, color: tokens.text },
    proseMuted: { ...prose, color: tokens.textMuted },
    /** Names over messages, notices such as `Worked for 17s`, and the view's own status lines. */
    note: { ...note, color: tokens.textMuted },
    /** Inline code inside prose: monospace, a touch smaller so it sits in the line. */
    inlineCode: { fontFamily: FONT.regular, fontSize: Math.round(proseSize * 0.9) },
    /** Space between paragraphs: a little under one prose line. */
    paragraph: Math.round(prose.lineHeight * 0.6),
  } as const;
}
export type ConversationType = ReturnType<typeof conversationType>;
export const ConversationTypeContext = createContext<ConversationType>(conversationType(12));
const useType = () => useContext(ConversationTypeContext);
const green = tokens.terminal16[2];
const amber = tokens.accents.amber;
const red = tokens.terminal16[1];

/** Who said what: the agent's colour on its side, the computer's accent on yours. */
export interface ChatColors {
  readonly agent: string;
  /** The agent's name over its replies, such as `Claude`. */
  readonly agentName: string;
  readonly you: string;
}
export const ChatColorsContext = createContext<ChatColors>({
  agent: tokens.textMuted,
  agentName: "Agent",
  you: tokens.accents.emerald,
});

/** Tool names by kind, all light enough for AA contrast on black; the name says it too. */
export const STEP_COLORS: Readonly<Record<StepKind, string>> = {
  read: tokens.terminal16[4],
  edit: tokens.terminal16[5],
  run: tokens.terminal16[6],
  search: "#F9A8D4",
  web: tokens.terminal16[12],
  other: tokens.text,
};

/** A faint wash of a side's colour, strongest at its bar and fading across the message. */
function tint(color: string, from: "left" | "right") {
  return {
    experimental_backgroundImage: `linear-gradient(to ${from === "left" ? "right" : "left"}, ${color}24, ${color}05)`,
  } as const;
}

export const AgentStyleContext = createContext<AgentStyle>(agentStyle(undefined));
/** The agent's name, as the owner knows it, such as `Claude`; for words like "Told Claude instead". */
export const AgentNameContext = createContext("the agent");
/**
 * The terminal's last changed lines while the agent works, read from the screen the phone
 * already has; `null` when there are none or a password prompt is on screen.
 */
export const LiveTailContext = createContext<readonly string[] | null>(null);
/**
 * What each piece of background work is doing now, as the agent's own tray says, by its step's
 * key: its inline line shows the same as its line in the Running now strip.
 */
export const RunningActivityContext = createContext<ReadonlyMap<string, string>>(new Map());

/**
 * Whether the agent works now or is idle. A call still without a result runs while it works,
 * and never got one once it is idle; when neither is known, it shows as neither.
 */
export const TurnContext = createContext<{ working: boolean; idle: boolean }>({
  working: false,
  idle: false,
});

let tickNow = 0;
let tickReadAt = -Infinity;
let tickTimer: ReturnType<typeof setInterval> | null = null;
const tickListeners = new Set<() => void>();

function getActiveNow(): number {
  const current = Date.now();
  if (tickListeners.size === 0) {
    // One reading across a render pass, refreshed on the next mount once idle.
    if (current < tickReadAt || current - tickReadAt >= 50) {
      tickNow = current;
      tickReadAt = current;
    }
  } else if (current < tickNow || current - tickNow >= 2000) {
    tickNow = current;
  }
  return tickNow;
}

function subscribeTick(listener: () => void): () => void {
  if (tickListeners.size === 0) {
    tickNow = getActiveNow();
    tickTimer = setInterval(() => {
      tickNow = Date.now();
      for (const notify of [...tickListeners]) notify();
    }, 1000);
  }
  tickListeners.add(listener);
  return () => {
    tickListeners.delete(listener);
    if (tickListeners.size === 0) {
      if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
      tickReadAt = -Infinity;
    }
  };
}

const NOOP_UNSUBSCRIBE = () => {};
const subscribeInactive = () => NOOP_UNSUBSCRIBE;
const getInactiveNow = () => 0;

/** The phone's time, ticking on one shared 1 s clock while `active`, for a running step's elapsed time. */
function useNow(active: boolean): number {
  return useSyncExternalStore(
    active ? subscribeTick : subscribeInactive,
    active ? getActiveNow : getInactiveNow,
  );
}
/** How long a step has run, from when the computer recorded its call; null without a time. */
function elapsed(step: ConversationStep, now: number): string | null {
  const at = step.call?.at;
  return at === undefined ? null : formatElapsed(Math.max(0, now - at) / 1000);
}
/** A step's state in this row, as the turn around it says. */
function useStepState(step: ConversationStep, settled: boolean): StepState {
  const turn = useContext(TurnContext);
  return stepState(step, { ...turn, settled });
}

/** A screen reader is on; read once by the view rather than by every row. */
export const ScreenReaderContext = createContext(false);
/**
 * The question Chat can answer with a tap, and how: its entry id and the send for a choice.
 * Only Codex's questions that don't wait are answered this way, by sending the choice.
 */
export const OpenQuestionContext = createContext<{
  id: string | null;
  pick: ((choice: string) => Promise<boolean>) | null;
}>({ id: null, pick: null });

/** The id of the question the waiting card below the conversation shows, or null. */
export const WaitingCardContext = createContext<string | null>(null);

/**
 * A terminal line: a one-character marker in a fixed gutter, then its content. Beside prose the
 * marker takes the prose line height, so it sits on the first line of text.
 */
function Line({
  marker,
  color = tokens.text,
  prose = false,
  children,
}: {
  marker: string;
  color?: string;
  prose?: boolean;
  children: ReactNode;
}) {
  const type = useType();
  const lineHeight = prose ? type.prose.lineHeight : type.lineHeight;
  return (
    <View style={{ flexDirection: "row" }}>
      <Text style={{ ...type.mono, lineHeight, color, width: type.gutter }}>{marker}</Text>
      <View style={{ flex: 1, minWidth: 0 }}>{children}</View>
    </View>
  );
}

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
function useCopy(text: string): [boolean, () => void] {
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
  const [all, setAll] = useState(lines.length <= CODE_LINES);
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
      {all ? null : (
        <Pressable
          accessibilityRole="button"
          onPress={() => setAll(true)}
          style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 10 }}
        >
          <Text style={small}>[show all {lines.length} lines]</Text>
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
  return (
    <View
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
  const { prose, proseMuted, paragraph } = useType();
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
          const markerWidth = Math.ceil(prose.fontSize * (0.62 * widest + 0.45));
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

function Shortened({ entry }: { entry: Readonly<ConversationWireEntry> }) {
  const { note } = useType();
  return entry.truncated ? <Text style={note}>(shortened)</Text> : null;
}

/** The owner's message: right-aligned under "You", with a bar in the computer's accent. */
function UserMessage({ entry }: { entry: Readonly<ConversationWireEntry> }) {
  const { prose, note, lineHeight } = useType();
  const colors = useContext(ChatColorsContext);
  const agent = useContext(AgentNameContext);
  // What the owner typed when refusing a step: their words, with what they were for.
  const instead = entry.declined ? `Told ${agent} instead` : null;
  // One stop for a screen reader, unless it holds links, which must stay reachable on their own.
  const links = useLinks(entry.text);
  const hasLinks = links.length > 0;
  return (
    <View
      accessible={!hasLinks}
      accessibilityLabel={
        hasLinks
          ? undefined
          : `You${entry.declined ? `, told ${agent} instead` : ""}: ${entry.text}`
      }
      style={{ alignItems: "flex-end", paddingHorizontal: 12, marginVertical: lineHeight / 2 }}
    >
      <Text style={{ ...note, color: colors.you, fontWeight: "700" }}>You</Text>
      <View
        testID="user-message"
        style={{
          maxWidth: "88%",
          borderRightWidth: 2,
          borderRightColor: colors.you,
          paddingHorizontal: 10,
          paddingVertical: lineHeight / 3,
          ...tint(colors.you, "right"),
        }}
      >
        <Text selectable style={prose}>
          <Linked text={entry.text} links={links} />
        </Text>
        <Shortened entry={entry} />
      </View>
      {instead ? (
        <Text testID="declined-feedback" style={{ ...note, color: tokens.textFaint }}>
          {instead}
        </Text>
      ) : null}
    </View>
  );
}

function AgentReply({ entry }: { entry: Readonly<ConversationWireEntry> }) {
  const { lineHeight, small, note } = useType();
  const screenReader = useContext(ScreenReaderContext);
  const style = useContext(AgentStyleContext);
  const [copied, copy] = useCopy(entry.text);
  const colors = useContext(ChatColorsContext);
  // A reply that opens with a list has its own marker on the first line; a second would double it.
  // Parse once and pass the blocks through to Markdown.
  const blocks = useMemo(() => markdownBlocks(entry.text), [entry.text]);
  const leadsWithList = blocks[0]?.kind === "list";
  return (
    <Pressable
      // Not a focus stop on either platform, so screen readers reach the links and code buttons
      // inside. A long press copies the whole reply, as the agent's screen has no copy control.
      accessible={false}
      focusable={false}
      onLongPress={copy}
      style={{ paddingHorizontal: 12, paddingVertical: lineHeight / 2 }}
    >
      <Text style={{ ...note, color: colors.agent, fontWeight: "700" }}>{colors.agentName}</Text>
      <View
        testID="agent-reply"
        style={{
          borderLeftWidth: 2,
          borderLeftColor: colors.agent,
          paddingLeft: 8,
          paddingVertical: lineHeight / 3,
          ...tint(colors.agent, "left"),
        }}
      >
        <Line
          prose
          marker={copied ? "✓" : leadsWithList ? "" : style.reply}
          color={copied ? green : style.replyColor}
        >
          <Markdown blocks={blocks} />
          <Shortened entry={entry} />
        </Line>
      </View>
      {/* A screen reader can't long-press a row that isn't a focus stop, so it gets a button. */}
      {screenReader ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copied ? "Reply copied" : "Copy reply"}
          onPress={copy}
          style={{ alignSelf: "flex-end", minHeight: 44, justifyContent: "center" }}
        >
          <Text style={small}>{copied ? "[copied]" : "[copy]"}</Text>
        </Pressable>
      ) : null}
    </Pressable>
  );
}

function Output({ text: output, shortened }: { text: string; shortened: boolean }) {
  const { muted, small } = useType();
  const lines = output.split("\n");
  const [all, setAll] = useState(lines.length <= OUTPUT_LINES);
  return (
    <Line marker="⎿" color={tokens.textFaint}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <Text selectable style={muted}>
          <Linked text={all ? output : lines.slice(-OUTPUT_LINES).join("\n")} />
        </Text>
      </ScrollView>
      {all ? null : (
        <Pressable
          accessibilityRole="button"
          onPress={() => setAll(true)}
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text style={small}>… +{lines.length - OUTPUT_LINES} lines [show all]</Text>
        </Pressable>
      )}
      {shortened ? <Text style={small}>(shortened on your computer)</Text> : null}
    </Line>
  );
}

/**
 * An edit's diff, with added and removed lines on green and red; the `+` and `-` stay. A long
 * diff shows its first lines and a control for the rest.
 */
function Diff({ text: diff, shortened = false }: { text: string; shortened?: boolean }) {
  const { muted, mono, small } = useType();
  const all = diff.split("\n");
  const [open, setOpen] = useState(all.length <= OUTPUT_LINES * 2);
  const lines = open ? all : all.slice(0, OUTPUT_LINES * 2);
  return (
    <View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <View testID="step-diff">
          {lines.map((line, index) => {
            const added = line.startsWith("+") && !line.startsWith("+++ ");
            const removed = line.startsWith("-") && !line.startsWith("--- ");
            return (
              <Text
                // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
                key={`${index}`}
                selectable
                style={{
                  ...(added || removed ? { ...mono, color: tokens.text } : muted),
                  backgroundColor: added ? `${green}29` : removed ? `${red}29` : undefined,
                }}
              >
                {line ? <Linked text={line} /> : " "}
              </Text>
            );
          })}
        </View>
      </ScrollView>
      {open ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Show all ${all.length} lines`}
          onPress={() => setOpen(true)}
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text style={small}>… +{all.length - lines.length} lines [show all]</Text>
        </Pressable>
      )}
      {shortened ? <Text style={small}>(shortened on your computer)</Text> : null}
    </View>
  );
}

/**
 * A step's state as a dot: breathing in the agent's colour while it runs, here or in the
 * background; a hollow ring while it has no result; then green or amber, or grey for a step the
 * owner declined.
 */
function StatusDot({ state }: { state: StepState }) {
  const { gutter, lineHeight } = useType();
  const colors = useContext(ChatColorsContext);
  return (
    <View style={{ width: gutter, height: lineHeight, justifyContent: "center" }}>
      {state === "running" || state === "background" ? (
        <BreathingDot color={colors.agent} size={8} />
      ) : state === "none" || state === "pending" ? (
        <View
          accessible={false}
          importantForAccessibility="no"
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            borderWidth: 1,
            borderColor: tokens.textFaint,
          }}
        />
      ) : (
        <View
          accessible={false}
          importantForAccessibility="no"
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor:
              state === "failed" ? amber : state === "declined" ? tokens.textFaint : green,
          }}
        />
      )}
    </View>
  );
}

/** An edit's `· +n −m` from the end of its title, in green and red; nothing without one. */
function Counts({ title }: { title: string }) {
  const counts = diffCounts(title);
  return counts ? (
    <>
      {" · "}
      <Text style={{ color: green }}>{`+${counts.added}`}</Text>
      {counts.removed === undefined ? null : (
        <>
          {" "}
          <Text style={{ color: red }}>{`−${counts.removed}`}</Text>
        </>
      )}
    </>
  ) : null;
}

/**
 * `Bash · npm test` with the tool name in its kind's colour, and an edit's `+n −m` in green and
 * red. `linked`, for a step shown whole: its file, addresses and paths are links.
 */
/** The file a read or edit step names in its title, as written; null for other steps. */
function stepFilePath(title: string, kind: StepKind): string {
  if (kind !== "read" && kind !== "edit") return "";
  const body = diffCounts(title)?.title ?? title;
  const split = body.indexOf(" · ");
  return split < 0 ? "" : (STEP_FILE.exec(body.slice(split))?.[2] ?? "");
}

/**
 * A step's summary after its tool name, with links. A read or edit names its file first, even a
 * bare `README.md` the prose detector would pass over; a folder elided to `…/` can't be placed.
 */
const STEP_FILE = /^( · )([^\s…]*[./][^\s…]*)(.*)$/s;

function StepSummary({ summary, kind }: { summary: string; kind: StepKind }) {
  const file = kind === "read" || kind === "edit" ? STEP_FILE.exec(summary) : null;
  const target = useFileTarget(file?.[2] ?? "", true);
  if (!file || !target) return <Linked text={summary} />;
  return (
    <>
      {file[1]}
      <FileLink target={target} text={file[2]!} />
      <Linked text={file[3]!} />
    </>
  );
}

function StepTitle({
  title: whole,
  kind,
  linked = false,
}: {
  title: string;
  kind: StepKind;
  linked?: boolean;
}) {
  const title = diffCounts(whole)?.title ?? whole;
  const split = title.indexOf(" · ");
  const tail = <Counts title={whole} />;
  if (split < 0)
    return (
      <>
        {title}
        {tail}
      </>
    );
  return (
    <>
      <Text style={{ color: STEP_COLORS[kind] }}>{title.slice(0, split)}</Text>
      {linked ? <StepSummary summary={title.slice(split)} kind={kind} /> : title.slice(split)}
      {tail}
    </>
  );
}

/**
 * A step's title on its line, cut by `titleCut`: a file's folders give way before its name, and
 * anything else keeps its start. `after` follows the title, such as `(failed)`.
 */
function CutTitle({
  title,
  kind,
  style,
  lines,
  after,
  grow = false,
}: {
  title: string;
  kind: StepKind;
  style: object;
  /** Fills the rest of a row, beside a status dot. */
  grow?: boolean;
  /** At most this many lines for a title that isn't a file's; 1 for a file's. */
  lines?: 1 | 2;
  after?: ReactNode;
}) {
  const cut = titleCut(title, kind);
  if (cut.kind === "text")
    return (
      <Text
        numberOfLines={lines === 1 ? 1 : cut.lines}
        ellipsizeMode="tail"
        style={{ ...style, ...(grow && { flex: 1 }) }}
      >
        <StepTitle title={title} kind={kind} />
        {after}
      </Text>
    );
  return (
    <View testID="step-path" style={{ flexDirection: "row", ...(grow && { flex: 1 }) }}>
      <Text numberOfLines={1} style={{ ...style, flexShrink: 0 }}>
        <StepTitle title={`${cut.tool} · `} kind={kind} />
      </Text>
      {/* Shrinks long before the name: a folder cut at its start keeps the part nearest. */}
      <Text
        numberOfLines={1}
        ellipsizeMode="head"
        style={{ ...style, flexShrink: 1000, minWidth: 0 }}
      >
        {cut.folder}
      </Text>
      <Text numberOfLines={1} ellipsizeMode="tail" style={{ ...style, flexShrink: 1, minWidth: 0 }}>
        {cut.file}
        <Counts title={title} />
      </Text>
      {/* Its own piece, so a long file name can't cut the failed mark off. */}
      {after ? (
        <Text numberOfLines={1} style={{ ...style, flexShrink: 0 }}>
          {after}
        </Text>
      ) : null}
    </View>
  );
}

/** What a step's state adds for a screen reader, after its title. */
const STATE_LABELS: Readonly<Record<StepState, string>> = {
  running: ", running",
  background: ", running in the background",
  none: ", no result",
  pending: "",
  done: "",
  failed: ", failed",
  declined: ", not run, you declined",
};

function Step({
  step,
  state,
  quiet = false,
}: {
  step: ConversationStep;
  state: StepState;
  /** Standing alone in the chat: the summary after the tool name is muted, and running reads `…` until it has a time. */
  quiet?: boolean;
}) {
  const { text, muted, gutter, lineHeight } = useType();
  const [open, setOpen] = useState(false);
  const running = state === "running";
  const now = useNow(running || state === "background");
  const time = running || state === "background" ? elapsed(step, now) : null;
  const details = step.call?.detail;
  const output = step.result?.detail;
  const more = !!(details || output);
  const kind = stepKind(step.call);
  // Work sent to the background says how it stands now, not what its start said.
  const activity = useContext(RunningActivityContext).get(step.key);
  const outcome = step.job
    ? [JOB_OUTCOMES[step.job], state === "background" && activity, state === "background" && time]
        .filter(Boolean)
        .join(" · ")
    : step.call
      ? stepOutcome(step.result)
      : null;
  const detailsDiff = !!details && isDiff(details, kind);
  const resultDiff = !!output && isDiff(output, kind);
  // The agent's own patch, with its line numbers, stands in for the call's diff when it shows
  // this call's change and arrived whole. A patch for another call, from parallel edits
  // answered out of order, isn't shown here at all.
  const patch =
    resultDiff &&
    (!detailsDiff ||
      (sameChange(details!, output!) && (!step.result?.truncated || !!step.call?.truncated)));
  const foreign = resultDiff && detailsDiff && !patch && !sameChange(details!, output!);
  const outputDiff = patch;
  const title = stepTitle(step, patch && !step.result?.truncated ? output! : null);
  // Its file opens from the row: with a tap when there is nothing to expand, and as a screen
  // reader action either way, as links inside a row that is one stop can't be reached.
  const files = useContext(FileLinkContext);
  const file = useFileTarget(stepFilePath(title, kind), true);
  const openFile = file && files ? () => files.open(file) : null;
  // Its ticking time says it still runs; only a step with no time reads `…`, which beside a
  // time would look like its command was cut short.
  const shown = quiet && running && !time ? ongoing(title) : title;
  // After the title, never cut with it: failed, declined, no result, how long it has run.
  const marks =
    step.failed || step.declined || state === "none" || (running && time) ? (
      <>
        {step.failed ? <Text style={{ color: amber }}> (failed)</Text> : null}
        {step.declined ? (
          <Text style={{ color: tokens.textFaint }}> (not run · you declined)</Text>
        ) : null}
        {state === "none" ? <Text style={{ color: tokens.textFaint }}> (no result)</Text> : null}
        {running && time ? <Text style={{ color: tokens.textFaint }}>{` · ${time}`}</Text> : null}
      </>
    ) : null;
  return (
    <View>
      <Pressable
        accessibilityRole={more ? "button" : openFile ? "link" : "text"}
        accessibilityState={more ? { expanded: open } : undefined}
        accessibilityLabel={`${title}${STATE_LABELS[state]}${time ? `, ${time}` : ""}`}
        {...(openFile &&
          more && {
            accessibilityActions: [{ name: "openFile", label: "Open file" }],
            onAccessibilityAction: (event: { nativeEvent: { actionName: string } }) => {
              if (event.nativeEvent.actionName === "openFile") openFile();
            },
          })}
        disabled={!more && !openFile}
        onPress={() => (more ? setOpen((value) => !value) : openFile?.())}
        hitSlop={tapSlop(Math.max(lineHeight, STEP_TARGET))}
        style={{ minHeight: Math.max(lineHeight, STEP_TARGET), justifyContent: "center" }}
      >
        <View style={{ flexDirection: "row" }}>
          <StatusDot state={state} />
          {open ? (
            <Text style={{ ...(quiet ? muted : text), flex: 1 }}>
              <StepTitle title={shown} kind={kind} linked />
              {marks}
            </Text>
          ) : (
            <CutTitle title={shown} kind={kind} style={quiet ? muted : text} after={marks} grow />
          )}
        </View>
      </Pressable>
      {outcome ? (
        <View style={{ paddingLeft: gutter }}>
          <Line marker="⎿" color={tokens.textFaint}>
            <Text style={muted}>
              <Linked text={outcome} />
            </Text>
          </Line>
        </View>
      ) : null}
      {open ? (
        <Expand>
          <View style={{ paddingLeft: gutter }}>
            {details && !(detailsDiff && outputDiff) ? (
              detailsDiff ? (
                <Diff text={details} shortened={!!step.call?.truncated} />
              ) : (
                <Output text={details} shortened={!!step.call?.truncated} />
              )
            ) : null}
            {output && !foreign ? (
              outputDiff ? (
                <Diff text={output} shortened={!!step.result?.truncated} />
              ) : (
                <Output text={output} shortened={!!step.result?.truncated} />
              )
            ) : null}
          </View>
        </Expand>
      ) : null}
    </View>
  );
}

/**
 * A step's title: its call's, or its result's when it has no call. With the agent's own patch,
 * an edit's `+n −m` is counted from that patch, which knows what a whole-file write replaced.
 */
function stepTitle(step: ConversationStep, patch: string | null): string {
  const title = step.call?.text ?? step.result?.text ?? "";
  const counts = patch ? diffCounts(title) : null;
  if (!counts || !patch) return title;
  const { added, removed } = diffLineCounts(patch);
  return `${counts.title} · +${added}${removed || counts.removed !== undefined ? ` −${removed}` : ""}`;
}

/** Under the running step: the terminal's last changed lines, dimmed, until the result lands. */
function LiveTail() {
  const { small, gutter } = useType();
  const tail = useContext(LiveTailContext);
  if (!tail?.length) return null;
  return (
    <View
      testID="live-tail"
      accessible
      accessibilityLabel={`Latest output: ${tail.join(". ")}`}
      style={{ paddingLeft: gutter, opacity: 0.7 }}
    >
      {tail.map((line, index) => (
        <Text
          // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
          key={`${index}`}
          numberOfLines={1}
          style={small}
        >
          {line}
        </Text>
      ))}
    </View>
  );
}

/** A step title that the computer already shortened ends in `…`; don't add another. */
const ongoing = (title: string) => (title.endsWith("…") ? title : `${title}…`);

/**
 * One tool step on its own between messages: a quiet line with its status dot, tool name and
 * summary, which opens in place, rather than a card around a single line.
 */
function SingleStep({
  row,
  live,
}: {
  row: Extract<ConversationRow, { kind: "work" }>;
  live: boolean;
}) {
  const { lineHeight } = useType();
  const step = row.steps[0]!;
  const state = useStepState(step, row.settled);
  return (
    <Resizes
      testID="work-step"
      style={{ marginHorizontal: 12, paddingHorizontal: 9, marginVertical: lineHeight / 4 }}
    >
      <Step step={step} state={state} quiet />
      {live && state === "running" ? <LiveTail /> : null}
    </Resizes>
  );
}

function Work({ row, live }: { row: Extract<ConversationRow, { kind: "work" }>; live: boolean }) {
  const { text, small, gutter, lineHeight } = useType();
  const style = useContext(AgentStyleContext);
  const [open, setOpen] = useState(false);
  const turn = useContext(TurnContext);
  const states = row.steps.map((step) => stepState(step, { ...turn, settled: row.settled }));
  // The card reads as running while a step in it runs: the newest such, as parallel calls
  // and subagents can finish in any order.
  const current = states.lastIndexOf("running");
  const running = current >= 0;
  const latest = row.steps[running ? current : row.steps.length - 1]!;
  const now = useNow(running);
  const time = running ? elapsed(latest, now) : null;
  const others = running ? states.filter((state) => state === "running").length - 1 : 0;
  // No-break spaces keep "1 failed" and the toggle together, at the end of the last line.
  const failedCount = row.failed ? (
    <Text style={{ color: amber }}> ·{`\u00a0${row.failed}\u00a0failed`}</Text>
  ) : null;
  // Steps the owner refused never ran: counted apart, in a neutral grey, not as failures.
  const declinedCount = row.declined ? (
    <Text style={{ color: tokens.textFaint }}> ·{`\u00a0${row.declined}\u00a0declined`}</Text>
  ) : null;
  return (
    <Resizes
      testID="work-card"
      style={{
        marginHorizontal: 12,
        marginVertical: lineHeight / 4,
        paddingHorizontal: 8,
        borderRadius: tokens.radius.sm,
        borderWidth: 1,
        borderColor: tokens.border,
        backgroundColor: tokens.surface,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={workLabel(row, running ? { latest, time, others } : null)}
        onPress={() => setOpen((value) => !value)}
        // One blank row above and below, like every other block, and still a comfortable tap.
        style={{
          minHeight: Math.max(lineHeight * 2, WORK_TARGET),
          paddingVertical: lineHeight / 2,
          justifyContent: "center",
        }}
      >
        <Line
          marker={running ? style.working : style.step}
          color={
            running
              ? style.workingColor
              : row.failed
                ? amber
                : row.declined === row.steps.length
                  ? tokens.textFaint
                  : green
          }
        >
          {/* Running, the latest step's title is cut on one line like a step's. Done, the
              summary wraps instead: cutting it would hide the counts in its middle. */}
          {running ? (
            <CutTitle
              title={ongoing(latest.call!.text)}
              kind={stepKind(latest.call)}
              style={small}
              lines={1}
              after={
                <>
                  {time ? <Text style={{ color: tokens.textFaint }}>{` · ${time}`}</Text> : null}
                  {others > 0 ? (
                    <Text style={{ color: tokens.textFaint }}>
                      {` · ${others}\u00a0more running`}
                    </Text>
                  ) : null}
                  {failedCount}
                  {declinedCount}
                </>
              }
            />
          ) : (
            <Text style={text}>
              {row.title}
              {row.background > 0 ? (
                <Text style={{ color: style.workingColor }}>
                  {` ·\u00a0${row.background}\u00a0in\u00a0the\u00a0background`}
                </Text>
              ) : null}
              {failedCount}
              {declinedCount}
              <Text style={{ color: tokens.textFaint }}>{`\u00a0${open ? "[−]" : "[+]"}`}</Text>
            </Text>
          )}
        </Line>
      </Pressable>
      {live && running && !open ? <LiveTail /> : null}
      {open ? (
        <Expand>
          <View style={{ paddingLeft: gutter, paddingBottom: lineHeight / 2 }}>
            {row.steps.map((step, i) => (
              <Step key={step.key} step={step} state={states[i]!} />
            ))}
            {live && running ? <LiveTail /> : null}
          </View>
        </Expand>
      ) : null}
    </Resizes>
  );
}

/**
 * What a work card's header says to a screen reader: what it shows. Running, the step that
 * runs, how long, and how many more run; done, its summary and what still runs in the
 * background. Then what failed or was declined.
 */
function workLabel(
  row: Extract<ConversationRow, { kind: "work" }>,
  running: { latest: ConversationStep; time: string | null; others: number } | null,
): string {
  const parts = running
    ? [
        `${running.latest.call?.text ?? row.title}${STATE_LABELS.running}`,
        running.time,
        running.others > 0 && `${running.others} more running`,
      ]
    : [row.title, row.background > 0 && `${row.background} in the background`];
  parts.push(
    row.failed > 0 && `${row.failed} failed`,
    row.declined > 0 && `${row.declined} declined`,
  );
  return parts.filter(Boolean).join(", ");
}

function Summary({ entry }: { entry: Readonly<ConversationWireEntry> }) {
  const { small, lineHeight, paragraph } = useType();
  const [open, setOpen] = useState(false);
  return (
    <View style={{ paddingHorizontal: 12, paddingVertical: lineHeight / 2, gap: paragraph }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel="Earlier conversation was summarized"
        disabled={!entry.detail}
        onPress={() => setOpen((value) => !value)}
        hitSlop={{ top: 12, bottom: 12 }}
        style={{ justifyContent: "center" }}
      >
        <Text numberOfLines={1} style={small}>
          ─── Earlier conversation was summarized ───────────────────────
        </Text>
      </Pressable>
      {open && entry.detail ? <Markdown text={entry.detail} /> : null}
    </View>
  );
}

/**
 * A question the agent asked, with its choices. The newest of Codex's questions that don't wait
 * takes a tap, which sends the choice as the next message; others show their choices only, and
 * a question on the agent's menu is answered on the waiting card.
 */
function Question({ entry, answer }: { entry: Readonly<ConversationWireEntry>; answer?: string }) {
  const { prose, note, lineHeight } = useType();
  const colors = useContext(ChatColorsContext);
  const open = useContext(OpenQuestionContext);
  const onCard = useContext(WaitingCardContext) === entry.id;
  const [picked, setPicked] = useState<string | null>(null);
  const tappable = open.id === entry.id && open.pick !== null && picked === null;
  // The waiting card below shows this question whole, with its controls: here it is one line.
  if (entry.reply === "menu" && answer === undefined && onCard)
    return (
      <View
        testID="agent-question"
        style={{ paddingHorizontal: 12, paddingVertical: lineHeight / 3 }}
      >
        <Text numberOfLines={1} style={{ ...note, color: tokens.textMuted }}>
          <Text
            style={{ color: colors.agent, fontWeight: "700" }}
          >{`${colors.agentName} asks `}</Text>
          {`${entry.text} · answer below`}
        </Text>
      </View>
    );
  if (answer !== undefined)
    return (
      <View
        testID="agent-question"
        style={{ paddingHorizontal: 12, paddingVertical: lineHeight / 2, gap: lineHeight / 4 }}
      >
        <Text style={{ ...note, color: colors.agent, fontWeight: "700" }}>
          {colors.agentName} asked
        </Text>
        <Text selectable style={{ ...prose, color: tokens.textMuted }}>
          {entry.text}
        </Text>
        <Text
          testID="question-answer"
          selectable
          // A dismissed question reads as secondary, not in the colour of a real answer.
          style={answer === NOT_ANSWERED ? note : { ...prose, color: colors.you }}
        >
          {answer}
        </Text>
      </View>
    );
  return (
    <View
      testID="agent-question"
      style={{ paddingHorizontal: 12, paddingVertical: lineHeight / 2, gap: lineHeight / 3 }}
    >
      <Text style={{ ...note, color: colors.agent, fontWeight: "700" }}>
        {colors.agentName} asks
      </Text>
      <View
        style={{
          borderLeftWidth: 2,
          borderLeftColor: colors.agent,
          paddingLeft: 8,
          paddingVertical: lineHeight / 4,
          gap: lineHeight / 3,
          ...tint(colors.agent, "left"),
        }}
      >
        <Text selectable style={prose}>
          {entry.text}
        </Text>
        {(entry.options ?? []).map((option, index) =>
          tappable ? (
            <Pressable
              key={option}
              accessibilityRole="button"
              accessibilityLabel={`Answer: ${option}`}
              accessibilityHint="Sends this as your reply"
              onPress={() => {
                setPicked(option);
                void open.pick?.(option).then((went) => {
                  if (!went) setPicked(null);
                });
              }}
              style={({ pressed }) => ({
                minHeight: 44,
                justifyContent: "center",
                paddingHorizontal: 10,
                borderRadius: tokens.radius.sm,
                borderWidth: 1,
                borderColor: tokens.border,
                backgroundColor: tokens.surface2,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <Text style={prose}>{option}</Text>
            </Pressable>
          ) : (
            <Text
              key={option}
              style={{ ...prose, color: picked === option ? colors.you : tokens.textMuted }}
            >
              {`${index + 1}. ${option}`}
            </Text>
          ),
        )}
      </View>
    </View>
  );
}

/**
 * A notice between messages. An error reads as one, in amber with a marker, never as a reply;
 * a notice with more to say, such as a slash command's whole output, opens in place.
 */
function Notice({ entry }: { entry: Readonly<ConversationWireEntry> }) {
  const { note, lineHeight } = useType();
  const [open, setOpen] = useState(false);
  const label = entry.failed ? `Error: ${entry.text}` : entry.text;
  const line = (
    <Text
      testID={entry.failed ? "error-notice" : undefined}
      selectable={entry.failed}
      style={entry.failed ? { ...note, color: amber } : note}
    >
      {entry.failed ? `■ ${entry.text}` : entry.text}
      {entry.detail ? (
        <Text style={{ color: tokens.textFaint }}> {open ? "[−]" : "[+]"}</Text>
      ) : null}
    </Text>
  );
  return (
    <View style={{ paddingHorizontal: 12, paddingVertical: lineHeight / 2 }}>
      {entry.detail ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen((value) => !value)}
          hitSlop={tapSlop(STEP_TARGET)}
          style={{ minHeight: STEP_TARGET, justifyContent: "center" }}
        >
          {line}
        </Pressable>
      ) : (
        <View accessible accessibilityLabel={label}>
          {line}
        </View>
      )}
      {open && entry.detail ? (
        <Expand>
          <Output text={entry.detail} shortened={!!entry.truncated} />
        </Expand>
      ) : null}
    </View>
  );
}

/** The agent's proposed plan, as a card that reads like a reply. */
function Plan({ entry }: { entry: Readonly<ConversationWireEntry> }) {
  const { note, lineHeight } = useType();
  const colors = useContext(ChatColorsContext);
  return (
    <View style={{ paddingHorizontal: 12, paddingVertical: lineHeight / 2 }}>
      <View
        testID="plan-card"
        style={{
          borderRadius: tokens.radius.sm,
          borderWidth: 1,
          borderColor: colors.agent,
          backgroundColor: tokens.surface,
          padding: 10,
          gap: lineHeight / 3,
        }}
      >
        <Text
          accessibilityRole="header"
          style={{ ...note, color: colors.agent, fontWeight: "700" }}
        >
          Plan
        </Text>
        <Markdown text={entry.text} />
        <Shortened entry={entry} />
      </View>
    </View>
  );
}

/** Each plan step's mark, as the terminal draws it: done, under way, or still to do. */
const CHECK_MARKS: Readonly<Record<string, string>> = { "✔": green, "◐": amber, "□": "" };
const CHECK_WORDS: Readonly<Record<string, string>> = {
  "✔": "Done",
  "◐": "In progress",
  "□": "To do",
};

/** The agent's plan: its note, then each step with its mark. Only the newest plan shows. */
function Checklist({ entry }: { entry: Readonly<ConversationWireEntry> }) {
  const { text, note, lineHeight, gutter } = useType();
  const colors = useContext(ChatColorsContext);
  const lines = (entry.detail ?? "").split("\n").filter((line) => line.trim());
  return (
    <View
      testID="plan-checklist"
      style={{
        marginHorizontal: 12,
        marginVertical: lineHeight / 4,
        paddingHorizontal: 8,
        paddingVertical: lineHeight / 2,
        borderRadius: tokens.radius.sm,
        borderWidth: 1,
        borderColor: tokens.border,
        backgroundColor: tokens.surface,
      }}
    >
      <Text style={{ ...note, color: colors.agent, fontWeight: "700" }}>{entry.text}</Text>
      {lines.map((line, index) => {
        const mark = Object.hasOwn(CHECK_MARKS, line[0]!) ? line[0]! : null;
        const done = mark === "✔";
        const words = mark ? line.slice(1).trim() : line;
        return (
          <View
            // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
            key={`${index}`}
            accessible
            accessibilityLabel={mark ? `${CHECK_WORDS[mark]}: ${words}` : words}
            style={{ flexDirection: "row" }}
          >
            {mark ? (
              <Text
                style={{ ...text, width: gutter, color: CHECK_MARKS[mark] || tokens.textFaint }}
              >
                {mark}
              </Text>
            ) : null}
            <Text
              selectable
              style={{
                ...(mark ? text : note),
                flex: 1,
                ...(done && { color: tokens.textMuted, textDecorationLine: "line-through" }),
              }}
            >
              {words}
            </Text>
          </View>
        );
      })}
      <Shortened entry={entry} />
    </View>
  );
}

/** How long a strip line's work has run: ticking from its recorded start, else as its tray says. */
function runningFor(item: RunningItem, now: number): string | null {
  if (item.at !== undefined) return formatElapsed(Math.max(0, now - item.at) / 1000);
  return item.seconds === undefined ? null : formatElapsed(item.seconds);
}

function RunningLine({ item, now }: { item: RunningItem; now: number }) {
  const { small, gutter } = useType();
  const style = useContext(AgentStyleContext);
  const time = runningFor(item, now);
  // The title may take two lines and the whole width, its time kept at the right; what it does
  // now goes under it, dimmer, as the agent's own tray shows it after the model.
  return (
    <View testID="running-item" style={{ paddingVertical: 2 }}>
      <View style={{ flexDirection: "row" }}>
        <Text style={{ ...small, width: gutter, color: style.workingColor }}>◌</Text>
        <Text
          numberOfLines={2}
          ellipsizeMode="tail"
          style={{ ...small, color: tokens.text, flex: 1 }}
        >
          {item.title}
        </Text>
        {time ? (
          <Text
            numberOfLines={1}
            style={{ ...small, color: tokens.textFaint, flexShrink: 0, paddingLeft: 8 }}
          >
            {time}
          </Text>
        ) : null}
      </View>
      {item.activity ? (
        <Text
          testID="running-activity"
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{ ...small, color: tokens.textMuted, paddingLeft: gutter }}
        >
          {item.activity}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * A compact strip under the chat of what still runs in the background, as the agent's own
 * terminal tray lists it: each shell, subagent or schedule with what it is doing and how long
 * it has run. One item shows as its line; more show as a count that opens into the list.
 * `extra` is how many more the agent's screen counts than anything names.
 */
export function RunningNow({ work, extra }: { work: readonly RunningItem[]; extra: number }) {
  const { small } = useType();
  const style = useContext(AgentStyleContext);
  const [open, setOpen] = useState(false);
  const now = useNow(work.some((item) => item.at !== undefined));
  const total = work.length + extra;
  if (!total) return null;
  const unnamed =
    extra > 0 ? (
      <Text style={small}>
        <Text style={{ color: style.workingColor }}>◌ </Text>
        {work.length
          ? `${extra} more running in the background`
          : `${extra} ${extra === 1 ? "task" : "tasks"} running in the background`}
      </Text>
    ) : null;
  const label = `${total} running in the background`;
  if (total === 1) {
    // What runs and what it does now, never its ticking time: a screen reader hears it on focus
    // and isn't interrupted every second.
    const only = work[0];
    return (
      <View
        testID="background-work"
        accessible
        accessibilityLabel={
          only ? [`${label}: ${only.title}`, only.activity].filter(Boolean).join(", ") : label
        }
        style={{ paddingHorizontal: 12, paddingVertical: 4 }}
      >
        {only ? <RunningLine item={only} now={now} /> : unnamed}
      </View>
    );
  }
  return (
    <View
      testID="background-work"
      // Shrinks to the height its place allows; its list scrolls inside. No live region here:
      // its lines tick every second.
      style={{ paddingHorizontal: 12, paddingVertical: 4, flexShrink: 1 }}
    >
      <Pressable
        testID="background-work-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={label}
        // Its label is only the count, so a screen reader hears when that changes, nothing more.
        accessibilityLiveRegion="polite"
        onPress={() => setOpen((value) => !value)}
        style={{ minHeight: 44, justifyContent: "center" }}
      >
        <Text style={small}>
          <Text style={{ color: style.workingColor }}>◌ </Text>
          {`${total} running`}
          <Text style={{ color: tokens.textFaint }}>{`\u00a0${open ? "[−]" : "[+]"}`}</Text>
        </Text>
      </Pressable>
      {open ? (
        // A long list scrolls inside the strip, whose place under the chat is capped, so the
        // chat above it stays in view.
        <ScrollView
          testID="background-work-list"
          style={{ flexGrow: 0, flexShrink: 1 }}
          contentContainerStyle={{ paddingLeft: 12 }}
          nestedScrollEnabled
        >
          {work.map((item) => (
            <RunningLine key={item.key} item={item} now={now} />
          ))}
          {unnamed}
        </ScrollView>
      ) : null}
    </View>
  );
}

/**
 * Rows are rebuilt for every new entry, so a row re-renders only when what it shows changed:
 * the same entries (which arrive frozen and keep their identity) and the same live state.
 */
export function sameRow(a: ConversationRow, b: ConversationRow): boolean {
  if (a.kind !== b.kind || a.key !== b.key) return false;
  if (a.kind === "question" && b.kind === "question")
    return a.entry === b.entry && a.answer === b.answer;
  if (a.kind !== "work" || b.kind !== "work")
    return "entry" in a && "entry" in b && a.entry === b.entry;
  return (
    a.settled === b.settled &&
    a.steps.length === b.steps.length &&
    a.steps.every(
      (step, i) =>
        step.call === b.steps[i]!.call &&
        step.result === b.steps[i]!.result &&
        step.job === b.steps[i]!.job,
    )
  );
}

export const Row = memo(
  function Row({ row, live }: { row: ConversationRow; live: boolean }) {
    if (row.kind === "user") return <UserMessage entry={row.entry} />;
    if (row.kind === "assistant") return <AgentReply entry={row.entry} />;
    if (row.kind === "work")
      return row.steps.length === 1 ? (
        <SingleStep row={row} live={live} />
      ) : (
        <Work row={row} live={live} />
      );
    if (row.kind === "summary") return <Summary entry={row.entry} />;
    if (row.kind === "question") return <Question entry={row.entry} answer={row.answer} />;
    if (row.kind === "plan") return <Plan entry={row.entry} />;
    if (row.kind === "checklist") return <Checklist entry={row.entry} />;
    return <Notice entry={row.entry} />;
  },
  (before, after) => before.live === after.live && sameRow(before.row, after.row),
);
