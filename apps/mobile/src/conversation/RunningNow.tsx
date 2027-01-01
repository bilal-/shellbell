import { memo, useContext, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { tokens } from "../theme/tokens";
import { formatElapsed } from "./agentStatus";
import { AgentStyleContext } from "./chat-context";
import type { RunningItem } from "./conversation-rows";
import { useType } from "./conversation-type";
import { useNow } from "./row-parts";

/** How long a strip line's work has run: ticking from its recorded start, else as its tray says. */
function runningFor(item: RunningItem, now: number): string | null {
  if (item.at !== undefined) return formatElapsed(Math.max(0, now - item.at) / 1000);
  return item.seconds === undefined ? null : formatElapsed(item.seconds);
}

/** A line as a screen reader says it: what runs and what it does now, never its ticking time. */
const spokenLine = (item: RunningItem) => [item.title, item.activity].filter(Boolean).join(", ");

function RunningLine({ item, now }: { item: RunningItem; now: number }) {
  const { small, gutter } = useType();
  const style = useContext(AgentStyleContext);
  const time = runningFor(item, now);
  // The title may take two lines and the whole width, its time kept at the right; what it does
  // now goes under it, dimmer, as the agent's own tray shows it after the model.
  return (
    <View
      testID="running-item"
      // One stop for a screen reader: what runs and what it does now, not its marker, nor its
      // time, which changes every second.
      accessible
      accessibilityLabel={spokenLine(item)}
      style={{ paddingVertical: 2 }}
    >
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
 * `extra` is how many more the agent's screen counts than anything names. It draws again only
 * when what runs changes, not for each scroll report or terminal frame the chat above it takes.
 */
export const RunningNow = memo(function RunningNow({
  work,
  extra,
}: {
  work: readonly RunningItem[];
  extra: number;
}) {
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
        accessibilityLabel={only ? `${label}: ${spokenLine(only)}` : label}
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
});
