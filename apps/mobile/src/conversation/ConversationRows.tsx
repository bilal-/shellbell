import type { ConversationWireEntry } from "@shellbell/protocol";
import { memo, useContext, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { tokens } from "../theme/tokens";
import {
  AgentNameContext,
  AgentStyleContext,
  ChatColorsContext,
  CopyButtonContext,
  OpenQuestionContext,
  WaitingCardContext,
} from "./chat-context";
import { type ConversationRow, NOT_ANSWERED } from "./conversation-rows";
import { green, useType } from "./conversation-type";
import { Linked, useLinks } from "./LinkedText";
import { Markdown, useCopy } from "./MarkdownView";
import { markdownBlocks } from "./markdown";
import { Expand } from "./motion";
import { useOpen } from "./reading-place";
import { amber, Line, Output, Shortened, STEP_TARGET, tapSlop } from "./row-parts";
import { SingleStep, Work } from "./StepRows";

/** A faint wash of a side's colour, strongest at its bar and fading across the message. */
function tint(color: string, from: "left" | "right") {
  return {
    experimental_backgroundImage: `linear-gradient(to ${from === "left" ? "right" : "left"}, ${color}24, ${color}05)`,
  } as const;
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
      <Text accessibilityRole="header" style={{ ...note, color: colors.you, fontWeight: "700" }}>
        You
      </Text>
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

/**
 * A reply's text, parsed: kept with its entry, which never changes, so a reply scrolled away and
 * back, or shown again after the terminal, isn't parsed a second time. A reply still being
 * written is a new entry at each piece, and the old ones go with their entries.
 */
const parsedReplies = new WeakMap<object, ReturnType<typeof markdownBlocks>>();
function replyBlocks(entry: Readonly<ConversationWireEntry>) {
  let blocks = parsedReplies.get(entry);
  if (!blocks) {
    blocks = markdownBlocks(entry.text);
    parsedReplies.set(entry, blocks);
  }
  return blocks;
}

function AgentReply({ entry }: { entry: Readonly<ConversationWireEntry> }) {
  const { lineHeight, small, note } = useType();
  const copyButton = useContext(CopyButtonContext);
  const style = useContext(AgentStyleContext);
  const [copied, copy] = useCopy(entry.text);
  const colors = useContext(ChatColorsContext);
  // A reply that opens with a list has its own marker on the first line; a second would double it.
  // Parse once and pass the blocks through to Markdown.
  const blocks = replyBlocks(entry);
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
      {/* Neither a screen reader nor a physical keyboard can long-press the row. */}
      {copyButton ? (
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

function Summary({ entry }: { entry: Readonly<ConversationWireEntry> }) {
  const { small, lineHeight, paragraph } = useType();
  const [open, setOpen] = useOpen(entry.id);
  return (
    <View style={{ paddingHorizontal: 12, paddingVertical: lineHeight / 2, gap: paragraph }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel="Earlier conversation was summarized"
        disabled={!entry.detail}
        onPress={() => setOpen(!open)}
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
  const [open, setOpen] = useOpen(entry.id);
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
          onPress={() => setOpen(!open)}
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
          <Output id={entry.id} text={entry.detail} shortened={!!entry.truncated} />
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
