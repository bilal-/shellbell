import type { ConversationWireEntry } from "@shellbell/protocol";
import { type ReactNode, useEffect, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { tokens } from "../theme/tokens";
import { useType } from "./conversation-type";
import { Linked } from "./LinkedText";
import { useOpen } from "./reading-place";

export const OUTPUT_LINES = 40;
/** The smallest tap target, in points, as on every other control in the app. */
export const TAP = 44;

/**
 * Step rows sit in lists and stay compact: they are drawn this tall and reach a full tap with
 * slop above and below.
 */
export const STEP_TARGET = 32;
/** Slop that makes a row drawn `height` tall a full tap. */
export const tapSlop = (height: number) => {
  const slop = Math.max(0, (TAP - height) / 2);
  return { top: slop, bottom: slop };
};

export const amber = tokens.accents.amber;
export const red = tokens.terminal16[1];

/** One clock for every running step on screen, so they tick, and render, together. */
const clockReaders = new Set<(now: number) => void>();
let clock: ReturnType<typeof setInterval> | undefined;
function onSecond(read: (now: number) => void): () => void {
  clockReaders.add(read);
  clock ??= setInterval(() => {
    const now = Date.now();
    for (const reader of clockReaders) reader(now);
  }, 1000);
  return () => {
    clockReaders.delete(read);
    if (clockReaders.size) return;
    clearInterval(clock);
    clock = undefined;
  };
}

/** The phone's time, ticking each second while `active`, for a running step's elapsed time. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    return onSecond(setNow);
  }, [active]);
  return now;
}

/**
 * A terminal line: a one-character marker in a fixed gutter, then its content. Beside prose the
 * marker takes the prose line height, so it sits on the first line of text.
 */
export function Line({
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

export function Shortened({ entry }: { entry: Readonly<ConversationWireEntry> }) {
  const { note } = useType();
  return entry.truncated ? <Text style={note}>(shortened)</Text> : null;
}

/** Under long text: shows all of its lines, then only the first or last of them again. */
export function ShowAll({
  lines,
  shown,
  all,
  onPress,
}: {
  lines: number;
  shown: number;
  all: boolean;
  onPress: () => void;
}) {
  const { small } = useType();
  if (lines <= shown) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={all ? "Show less" : `Show all ${lines} lines`}
      onPress={onPress}
      style={{ minHeight: 44, justifyContent: "center" }}
    >
      <Text style={small}>{all ? "[show less]" : `… +${lines - shown} lines [show all]`}</Text>
    </Pressable>
  );
}

export function Output({
  id,
  text: output,
  shortened,
}: {
  /** Names it among the chat's cards, to stay as the owner left it. */
  id: string;
  text: string;
  shortened: boolean;
}) {
  const { muted, small } = useType();
  const lines = output.split("\n");
  const [all, setAll] = useOpen(`all:${id}`, lines.length <= OUTPUT_LINES);
  return (
    <Line marker="⎿" color={tokens.textFaint}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <Text selectable style={muted}>
          <Linked text={all ? output : lines.slice(-OUTPUT_LINES).join("\n")} />
        </Text>
      </ScrollView>
      {/* The rest comes above the last lines, which stay where they are being read. */}
      <ShowAll
        lines={lines.length}
        shown={OUTPUT_LINES}
        all={all}
        onPress={() => setAll(!all, "below")}
      />
      {shortened ? <Text style={small}>(shortened on your computer)</Text> : null}
    </Line>
  );
}
