import { memo, type ReactNode, useContext, useMemo } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { tokens } from "../theme/tokens";
import { formatElapsed } from "./agentStatus";
import {
  AgentStyleContext,
  ChatColorsContext,
  LiveTailContext,
  RunningActivityContext,
  TurnContext,
} from "./chat-context";
import {
  type ConversationRow,
  type ConversationStep,
  diffCounts,
  diffLineCounts,
  JOB_OUTCOMES,
  type StepKind,
  type StepState,
  stepDiffs,
  stepKind,
  stepOutcome,
  stepState,
  titleCut,
} from "./conversation-rows";
import { green, useType } from "./conversation-type";
import { FileLink, FileLinkContext, Linked, useFileTarget } from "./LinkedText";
import { BreathingDot, Expand, Resizes } from "./motion";
import { useOpen } from "./reading-place";
import {
  amber,
  Line,
  OUTPUT_LINES,
  Output,
  red,
  ShowAll,
  STEP_TARGET,
  TAP,
  tapSlop,
  useNow,
} from "./row-parts";

/** A work card's header is one control on its own, so it is a full tap tall at any text size. */
const WORK_TARGET = TAP;

/** Tool names by kind, all light enough for AA contrast on black; the name says it too. */
const STEP_COLORS: Readonly<Record<StepKind, string>> = {
  read: tokens.terminal16[4],
  edit: tokens.terminal16[5],
  run: tokens.terminal16[6],
  search: "#F9A8D4",
  web: tokens.terminal16[12],
  other: tokens.text,
};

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

/**
 * An edit's diff, with added and removed lines on green and red; the `+` and `-` stay. A long
 * diff shows its first lines and a control for the rest.
 */
function Diff({
  id,
  text: diff,
  shortened = false,
}: {
  id: string;
  text: string;
  shortened?: boolean;
}) {
  const { muted, mono, small } = useType();
  const all = diff.split("\n");
  const [open, setOpen] = useOpen(`all:${id}`, all.length <= OUTPUT_LINES * 2);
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
      <ShowAll
        lines={all.length}
        shown={OUTPUT_LINES * 2}
        all={open}
        onPress={() => setOpen(!open, open ? "below" : "above")}
      />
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
  const { gutter, drawnLine } = useType();
  const colors = useContext(ChatColorsContext);
  return (
    <View style={{ width: gutter, height: drawnLine, justifyContent: "center" }}>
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

/** The file a read or edit step names in its title, as written; empty for other steps. */
function stepFilePath(title: string, kind: StepKind): string {
  if (kind !== "read" && kind !== "edit") return "";
  const body = diffCounts(title)?.title ?? title;
  const split = body.indexOf(" · ");
  return split < 0 ? "" : (STEP_FILE.exec(body.slice(split))?.[2] ?? "");
}

/** The file at the start of a read or edit step's summary, and what follows it. */
const STEP_FILE = /^( · )([^\s…]*[./][^\s…]*)(.*)$/s;

/**
 * A step's summary after its tool name, with links. A read or edit names its file first, even a
 * bare `README.md` the prose detector would pass over; a folder elided to `…/` can't be placed.
 */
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

/**
 * `Bash · npm test` with the tool name in its kind's colour, and an edit's `+n −m` in green and
 * red. `linked`, for a step shown whole: its file, addresses and paths are links.
 */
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

const NO_DIFFS = { detailsDiff: false, patch: false, foreign: false } as const;

/** The line under a step that says how it ended, or how it stands. */
function Outcome({ text }: { text: string }) {
  const { muted, gutter } = useType();
  return (
    <View style={{ paddingLeft: gutter }}>
      <Line marker="⎿" color={tokens.textFaint}>
        <Text style={muted}>
          <Linked text={text} />
        </Text>
      </Line>
    </View>
  );
}

/**
 * The line under work sent to the background: what it does now and for how long. Only these
 * read what the agent's tray says, so a change there draws them and no other step.
 */
function Behind({
  id,
  outcome,
  time,
}: {
  id: string;
  outcome: string | null;
  time: string | null;
}) {
  const activity = useContext(RunningActivityContext).get(id);
  const text = [outcome, activity, time].filter(Boolean).join(" · ");
  return text ? <Outcome text={text} /> : null;
}

/**
 * One step's line. A card that runs draws itself again each second for its time; a step in it
 * that hasn't changed, and its opened diff or output, is left as it is.
 */
const Step = memo(function Step({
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
  const [open, setOpen] = useOpen(`step:${step.key}`);
  const running = state === "running";
  const now = useNow(running || state === "background");
  const time = running || state === "background" ? elapsed(step, now) : null;
  const details = step.call?.detail;
  const output = step.result?.detail;
  const more = !!(details || output);
  const kind = stepKind(step.call);
  /** Work sent to the background: its line says how it stands now, and is drawn by `Behind`. */
  const behind = !!step.job && state === "background";
  const outcome = step.job ? JOB_OUTCOMES[step.job] : step.call ? stepOutcome(step.result) : null;
  // Reading a call and its result for diffs goes over every line of both, and a result can be
  // a long file or log: done only when it shows, opened or as an edit's counts in the title,
  // and once for a step, not at each second a running card counts.
  const counted = !step.result?.truncated && diffCounts(stepTitle(step, null)) !== null;
  const read = open || counted;
  const { detailsDiff, patch, foreign } = useMemo(
    () => (read ? stepDiffs(step, kind) : NO_DIFFS),
    [read, step, kind],
  );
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
        onPress={() => (more ? setOpen(!open) : openFile?.())}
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
      {behind ? (
        <Behind id={step.key} outcome={outcome} time={time} />
      ) : outcome ? (
        <Outcome text={outcome} />
      ) : null}
      {open ? (
        <Expand>
          <View style={{ paddingLeft: gutter }}>
            {details && !(detailsDiff && outputDiff) ? (
              detailsDiff ? (
                <Diff id={`call:${step.key}`} text={details} shortened={!!step.call?.truncated} />
              ) : (
                <Output id={`call:${step.key}`} text={details} shortened={!!step.call?.truncated} />
              )
            ) : null}
            {output && !foreign ? (
              outputDiff ? (
                <Diff
                  id={`result:${step.key}`}
                  text={output}
                  shortened={!!step.result?.truncated}
                />
              ) : (
                <Output
                  id={`result:${step.key}`}
                  text={output}
                  shortened={!!step.result?.truncated}
                />
              )
            ) : null}
          </View>
        </Expand>
      ) : null}
    </View>
  );
});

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
export function SingleStep({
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

export function Work({
  row,
  live,
}: {
  row: Extract<ConversationRow, { kind: "work" }>;
  live: boolean;
}) {
  const { text, small, gutter, lineHeight } = useType();
  const style = useContext(AgentStyleContext);
  const [open, setOpen] = useOpen(`work:${row.key}`);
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
        onPress={() => setOpen(!open)}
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
