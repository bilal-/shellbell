import {
  ANSWER_TEXT_MAX,
  type DialogOption,
  type PromptAnswer,
  type PromptDialog,
} from "@shellbell/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Keyboard,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { agentName } from "../input/agentPrompt";
import { FONT, tokens } from "../theme/tokens";
import { useLiveRegion } from "../ui/announce";
import { withoutBidi } from "../util/bidi";
import { BreathingDot } from "./motion";

/** Amber, for "waiting for you", in the bar and this card alike. */
export const WAITING_COLOR = tokens.terminal16[3];
/** A Yes that lets the agent go ahead. */
const ALLOW_COLOR = tokens.terminal16[2];
/** A No, which stops what the agent asked to do. */
const DENY_COLOR = tokens.terminal16[1];

/** At most this tall, the dialog and its choices; the rest scrolls. */
export const DIALOG_MAX_HEIGHT = 320;
/** At least this tall, so one choice still shows, however little room the keyboard leaves. */
export const DIALOG_MIN_HEIGHT = 48;

/**
 * How tall the dialog may be in `room`, the height left for it once the card's own title and
 * buttons, the composer and the keyboard are taken out: never more than fits, down to one
 * choice, so Esc and Terminal over it stay on screen.
 */
export function dialogMaxHeight(room: number | null): number | undefined {
  if (room === null || !Number.isFinite(room)) return undefined;
  return Math.round(Math.max(DIALOG_MIN_HEIGHT, Math.min(DIALOG_MAX_HEIGHT, room)));
}

/** Whether a list scrolled to `offset` has more below what shows, by more than a rounding. */
export function moreBelow(offset: number, shown: number, content: number): boolean {
  return content - (offset + shown) > 4;
}

/** Where a field's caret is, or what it has selected. */
type Selection = { start: number; end: number };

/**
 * `words` with a new line where the caret is, in place of what is selected, and where the caret
 * goes after it; null when that is more than an answer may hold, as the field stops typing there.
 */
export function lineAdded(
  words: string,
  selection: Selection | null,
): { words: string; caret: Selection } | null {
  const start = Math.min(selection?.start ?? words.length, words.length);
  const end = Math.min(selection?.end ?? words.length, words.length);
  if (words.length - (end - start) + 1 > ANSWER_TEXT_MAX) return null;
  return {
    words: `${words.slice(0, start)}\n${words.slice(end)}`,
    caret: { start: start + 1, end: start + 1 },
  };
}

/**
 * Whether Chat's newest step holds the agent's request whole: a call it waits on, not clipped to
 * Chat's limit for a step's detail. A long command can be, past what the terminal shows too.
 */
export function requestAbove(newest: { kind: string; truncated?: boolean } | undefined): boolean {
  return newest?.kind === "tool-call" && newest.truncated !== true;
}

/** A label this short shares its row with another; a longer one, or one explained, has its own. */
const SHORT_LABEL = 22;
/** Choices are 38 tall with 3 more each way for a finger, in rows 6 apart: 44 points to hit. */
const CHOICE_HEIGHT = 38;
const CHOICE_SLOP = { top: 3, bottom: 3 } as const;

function cell(option: Pick<DialogOption, "label" | "description">) {
  const short = !option.description && option.label.length <= SHORT_LABEL;
  return { flexGrow: 1, flexBasis: short ? "40%" : "100%" } as const;
}

/** What the card shows of a dialog. */
export type CardDialog = Pick<
  PromptDialog,
  | "kind"
  | "body"
  | "options"
  | "highlighted"
  | "submit"
  | "steps"
  | "amend"
  | "hiddenAbove"
  | "editing"
>;

/**
 * The dialog as the card draws it: no bidirectional controls, which would reorder a command or
 * a path on the phone where the terminal shows them in order. Answers go by digit, not words.
 */
function withoutBidiDialog(dialog: CardDialog): CardDialog {
  return {
    ...dialog,
    body: dialog.body.map(withoutBidi),
    options: dialog.options.map((option) => ({
      ...option,
      label: withoutBidi(option.label),
      ...(option.description !== undefined && { description: withoutBidi(option.description) }),
    })),
    ...(dialog.steps && {
      steps: dialog.steps.map((step) => ({ ...step, label: withoutBidi(step.label) })),
    }),
  };
}

/** The same question, wherever the terminal's highlight is or whichever boxes it ticked. */
function questionOf(dialog: CardDialog): string {
  return JSON.stringify([
    dialog.body,
    // Words typed into a free-text row replace its label on the terminal's screen.
    dialog.options.map((o) => (o.role === "free-text" ? null : o.label)),
    dialog.steps,
  ]);
}

function ticked(dialog: CardDialog): Set<string> {
  return new Set(dialog.options.filter((o) => o.checked).map((o) => o.digit));
}

/** A choice and what it means, as a screen reader says it. */
const spokenOption = ({ label, description }: DialogOption) =>
  description ? `${label}. ${description}` : label;

/**
 * Pinned at the bottom of Chat while the agent waits for an answer. When Chat can read the whole
 * dialog, it shows the controls that kind of question takes: Yes and No for a permission, with
 * "No, and tell …" where the agent takes words; choices with their descriptions; boxes to tick
 * and the dialog's own Next; a field for a choice that takes the owner's words. The computer
 * types an answer only while that very dialog is still on its screen. Otherwise only Esc and the
 * way to the terminal.
 */
export function WaitingCard({
  agent,
  question,
  dialog: drawn = null,
  clipped = false,
  stepAbove = false,
  answerable = false,
  loading = false,
  status = null,
  onAnswer,
  onEscape,
  onShowTerminal,
  onTyping,
  maxDialogHeight = DIALOG_MAX_HEIGHT,
  hardwareKeyboard = false,
  returnAddsLine,
}: {
  agent: string | undefined;
  question: string | null;
  /** The whole dialog, when Chat can answer it. */
  dialog?: CardDialog | null;
  /** The agent's choices run off the terminal's screen, so not all of them can be read. */
  clipped?: boolean;
  /**
   * The step just above in Chat holds the agent's request whole, not clipped to Chat's limit, so
   * a dialog taller than the terminal can be read there.
   */
  stepAbove?: boolean;
  /** The choices take a tap: shown a moment already, and not answered from here yet. */
  answerable?: boolean;
  /** Its question is still on its way here, so where to answer it isn't known yet. */
  loading?: boolean;
  /** Why the choices take no tap just now, such as an answer still on its way. */
  status?: string | null;
  onAnswer?: (answer: PromptAnswer) => void;
  /** A physical keyboard is attached: its Return sends the words, as in the message field. */
  hardwareKeyboard?: boolean;
  /** Whether the Return just pressed on it asks for a new line, not to send. */
  returnAddsLine?: () => boolean;
  onEscape: () => void;
  onShowTerminal: () => void;
  /** A field of the card has the keyboard, so the screen can make room for it. */
  onTyping?: (typing: boolean) => void;
  /** At most this tall, the dialog and its choices, such as while the keyboard is up. */
  maxDialogHeight?: number;
}) {
  const dialog = useMemo(() => (drawn ? withoutBidiDialog(drawn) : null), [drawn]);
  // On a dialog Chat answers, Esc waits like the choices: a tap meant for the card before
  // can't cancel a new one.
  const escapeReady = dialog === null || answerable;
  const name = agentName(agent);
  const title = name ? `${name} is waiting for you` : "Waiting for you";
  useLiveRegion(dialog ? `${title}. ${dialog.body.join(" ")}` : title);
  // The owner's own ticks, for this question; a new question starts from what the terminal shows.
  const id = dialog ? questionOf(dialog) : "";
  const [boxes, setBoxes] = useState<{ id: string; digits: Set<string> } | null>(null);
  const chosen = boxes?.id === id ? boxes.digits : dialog ? ticked(dialog) : new Set<string>();
  // A field for the owner's words: for a choice that takes them, or a No that says why.
  // `instead`: a No that only cancels, such as Codex's; the words follow as the next message.
  const [writing, setWriting] = useState<{
    id: string;
    digit: string;
    kind: "text" | "amend" | "instead";
  } | null>(null);
  const [draft, setDraft] = useState("");
  // The owner's words for a multi-select's free-text row, sent with its ticks.
  const [extra, setExtra] = useState<{ id: string; text: string } | null>(null);
  const words = extra?.id === id ? extra.text : "";
  const field = writing?.id === id ? writing : null;
  const deny = dialog?.options.find((o) => o.role === "deny");
  // Checkboxes, answered only with the dialog's own Next or Submit.
  const multi = dialog?.options.some((o) => o.checked !== undefined) ?? false;
  // Which of the card's fields has the keyboard. A field that goes, with Send or Back or a new
  // question, can leave without a blur, so only one still shown counts.
  const [focus, setFocus] = useState<{ id: string; field: "field" | "words" } | null>(null);
  const setFocused = (which: "field" | "words") => setFocus({ id, field: which });
  const blurred = (which: "field" | "words") =>
    setFocus((now) => (now?.id === id && now.field === which ? null : now));
  // The next question has fields of its own, none of which has the keyboard yet.
  const focused = focus?.id === id ? focus.field : null;
  const wordsShown =
    multi && !field && (dialog?.options.some((o) => o.role === "free-text" && !o.checked) ?? false);
  const typing =
    dialog !== null &&
    ((focused === "field" && field !== null) || (focused === "words" && wordsShown));
  const scroller = useRef<ScrollView>(null);
  // Where the dialog's list is scrolled, how tall it shows and how tall it is: whether choices
  // are hidden below, so the card says so instead of cutting the last one to a sliver.
  // Only whether there is more redraws the card, not every scrolled pixel.
  // Kept with its question: a new one starts at the top of its list (its list is keyed by the
  // question, so it remounts there), and the last one's scroll mustn't hide the hint.
  const scroll = useRef({ id, offset: 0, shown: 0, content: 0 });
  const [hidden, setHidden] = useState(false);
  const measured = (next: Partial<Omit<typeof scroll.current, "id">>) => {
    const was = scroll.current.id === id ? scroll.current : { ...scroll.current, id, offset: 0 };
    scroll.current = { ...was, ...next };
    const { offset, shown, content } = scroll.current;
    setHidden(moreBelow(offset, shown, content));
  };
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement, contentSize } = event.nativeEvent;
    measured({
      offset: contentOffset.y,
      shown: layoutMeasurement.height,
      content: contentSize.height,
    });
  };
  // An answer sent from the card puts the keyboard away: the next question's card must not
  // open under a composer the keyboard holds up.
  const send = (answer: PromptAnswer) => {
    Keyboard.dismiss();
    onAnswer?.(answer);
  };
  // Keeps the field and the Send or Submit under it in sight above the keyboard; they are last.
  const reveal = () => {
    if (typing) scroller.current?.scrollToEnd({ animated: false });
  };
  useEffect(() => {
    onTyping?.(typing);
    if (typing) scroller.current?.scrollToEnd({ animated: false });
  }, [typing, onTyping]);
  // Android leaves the keyboard up when the field it types into goes, such as with a question
  // answered at the computer: it would cover the next one's choices. React Native's own dismiss
  // needs a field that is still there.
  const fieldGone = focus !== null && !typing;
  useEffect(() => {
    if (!fieldGone) return;
    setFocus(null);
    void KeyboardController.dismiss();
  }, [fieldGone]);
  const typingNow = useRef(typing);
  typingNow.current = typing;
  // Gone with its field focused, the card must not leave the screen thinking it types.
  const typingCallback = useRef(onTyping);
  typingCallback.current = onTyping;
  useEffect(
    () => () => {
      if (typingNow.current) void KeyboardController.dismiss();
      typingCallback.current?.(false);
    },
    [],
  );

  type Field = NonNullable<typeof field>;
  const canSendWords = (to: Field, words = draft) =>
    answerable && (to.kind === "instead" || words.trim().length > 0);
  const sendWords = (to: Field, words = draft) =>
    // A No with nothing to add is the agent's own Esc.
    to.kind === "instead" && !words.trim()
      ? send({ kind: "esc" })
      : send({ kind: to.kind, digit: to.digit, text: words.trim() });
  const selection = useRef<Selection | null>(null);
  /** Where the caret goes with a line added here; the field has it back once it has moved. */
  const [caret, setCaret] = useState<Selection | undefined>();
  /**
   * The words with the lines added here, and what the field may still report until it has taken
   * them all: what it held before each one. Gone once the owner types on.
   */
  const lined = useRef<{ before: Set<string>; to: string } | null>(null);
  /** Opens the field empty, or closes it, with nothing left of the lines added to the last one. */
  const openField = (next: Parameters<typeof setWriting>[0]) => {
    lined.current = null;
    selection.current = null;
    setCaret(undefined);
    if (next) setDraft("");
    setWriting(next);
  };
  /** Return on a physical keyboard: sends the words, and with Shift adds a line to them. */
  const typedReturn = (event: { nativeEvent: { text: string } }) => {
    if (!field) return;
    // The field's own words: a key just before Return may not have been drawn here yet. Unless
    // they are words a line was just added to: then the field hasn't taken every line yet, as
    // with Return pressed again quickly, and the words with them all are these.
    const reported = event.nativeEvent.text;
    const behind = lined.current?.before.has(reported) ? lined.current : null;
    const typed = behind ? behind.to : reported;
    if (!returnAddsLine?.()) {
      if (canSendWords(field, typed)) sendWords(field, typed);
      return;
    }
    const added = lineAdded(typed, selection.current);
    if (!added) return;
    lined.current = {
      before: new Set([...(behind?.before ?? []), reported, typed]),
      to: added.words,
    };
    setDraft(added.words);
    selection.current = added.caret;
    setCaret(selection.current);
  };

  const fieldPrompt =
    field?.kind === "amend" || field?.kind === "instead"
      ? `What should ${name ?? "the agent"} do instead?`
      : dialog?.kind === "plan"
        ? `What should ${name ?? "the agent"} change?`
        : "Your answer";
  const button = (
    label: string,
    accessibilityLabel: string,
    onPress: () => void,
    enabled = true,
    testID?: string,
    small = false,
  ) => (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: !enabled }}
      disabled={!enabled}
      onPress={onPress}
      // Beside the title a button is 30 tall, and 7 more each way to hit.
      hitSlop={small ? { top: 7, bottom: 7, left: 3, right: 3 } : CHOICE_SLOP}
      style={({ pressed }) => ({
        minHeight: small ? 30 : CHOICE_HEIGHT,
        paddingHorizontal: small ? 10 : 14,
        borderRadius: tokens.radius.sm,
        borderWidth: 1,
        borderColor: tokens.border,
        backgroundColor: tokens.surface2,
        justifyContent: "center",
        opacity: !enabled ? 0.45 : pressed ? 0.6 : 1,
      })}
    >
      <Text style={{ color: tokens.text, fontSize: small ? 13 : 14, fontWeight: "600" }}>
        {label}
      </Text>
    </Pressable>
  );

  const roleColor = (option: DialogOption) =>
    option.role === "primary"
      ? ALLOW_COLOR
      : option.role === "deny" || option.role === "deny-feedback"
        ? DENY_COLOR
        : null;

  const choiceButton = (option: DialogOption, index: number) => {
    const color = roleColor(option);
    const free = option.role === "free-text";
    const instead =
      option.role === "deny-feedback" && !dialog?.amend && dialog?.kind === "permission";
    // While the agent's own field for words is open, a tap would type into it.
    const enabled = answerable && !dialog?.editing;
    return (
      <Pressable
        key={option.digit}
        testID={`answer-${option.digit}`}
        accessibilityRole="button"
        accessibilityLabel={spokenOption(option)}
        accessibilityHint={
          free
            ? "Opens a field for your answer"
            : instead
              ? `Opens a field for what ${name ?? "the agent"} should do instead`
              : undefined
        }
        accessibilityState={{ disabled: !enabled }}
        disabled={!enabled}
        onPress={() => {
          if (free) openField({ id, digit: option.digit, kind: "text" });
          // Its No takes no words itself: the card asks for them, sent after the No.
          else if (instead) openField({ id, digit: option.digit, kind: "instead" });
          else send({ kind: "choose", digit: option.digit });
        }}
        hitSlop={CHOICE_SLOP}
        style={({ pressed }) => ({
          ...cell(option),
          minHeight: CHOICE_HEIGHT,
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderRadius: tokens.radius.sm,
          borderWidth: 1,
          borderColor: color ?? (index === dialog?.highlighted ? WAITING_COLOR : tokens.border),
          backgroundColor: option.role === "primary" ? `${ALLOW_COLOR}22` : tokens.surface2,
          justifyContent: "center",
          opacity: !enabled ? 0.45 : pressed ? 0.6 : 1,
        })}
      >
        <Text
          style={{
            color:
              option.role === "deny" || option.role === "deny-feedback" ? DENY_COLOR : tokens.text,
            fontSize: 14,
            fontWeight: "600",
            fontStyle: free ? "italic" : "normal",
          }}
        >
          {free ? `${option.label}…` : option.label}
        </Text>
        {option.description ? (
          <Text style={{ color: tokens.textMuted, fontSize: 12, marginTop: 1 }}>
            {option.description}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  const checkbox = (option: DialogOption) => {
    // Words already in the terminal's row would join the owner's, so those stay there.
    if (option.role === "free-text" && option.checked)
      return (
        <Text
          key={option.digit}
          style={{ flexBasis: "100%", color: tokens.textMuted, fontSize: 12 }}
        >
          {`${option.label}: answer in the terminal`}
        </Text>
      );
    if (option.role === "free-text")
      return (
        <TextInput
          key={option.digit}
          testID={`answer-${option.digit}`}
          accessibilityLabel={option.label}
          value={words}
          onChangeText={(text) => setExtra({ id, text })}
          onFocus={() => setFocused("words")}
          onBlur={() => blurred("words")}
          placeholder={`${option.label}…`}
          placeholderTextColor={tokens.textFaint}
          multiline
          maxLength={ANSWER_TEXT_MAX}
          style={{
            flexBasis: "100%",
            minHeight: 44,
            maxHeight: 120,
            color: tokens.text,
            fontSize: 14,
            paddingHorizontal: 12,
            paddingVertical: 10,
            borderRadius: tokens.radius.sm,
            borderWidth: 1,
            borderColor: words.trim() ? WAITING_COLOR : tokens.border,
            backgroundColor: tokens.surface2,
          }}
        />
      );
    const on = chosen.has(option.digit);
    return (
      <Pressable
        key={option.digit}
        testID={`answer-${option.digit}`}
        accessibilityRole="checkbox"
        accessibilityLabel={spokenOption(option)}
        accessibilityState={{ checked: on, disabled: !answerable }}
        disabled={!answerable}
        onPress={() => {
          const next = new Set(chosen);
          if (on) next.delete(option.digit);
          else next.add(option.digit);
          setBoxes({ id, digits: next });
        }}
        hitSlop={CHOICE_SLOP}
        style={({ pressed }) => ({
          ...cell(option),
          minHeight: CHOICE_HEIGHT,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderRadius: tokens.radius.sm,
          borderWidth: 1,
          borderColor: on ? WAITING_COLOR : tokens.border,
          backgroundColor: tokens.surface2,
          opacity: !answerable ? 0.45 : pressed ? 0.6 : 1,
        })}
      >
        <Text style={{ color: on ? WAITING_COLOR : tokens.textMuted, fontSize: 18 }}>
          {on ? "☑" : "☐"}
        </Text>
        <View style={{ flex: 1 }}>
          <Text style={{ color: tokens.text, fontSize: 14, fontWeight: "600" }}>
            {option.label}
          </Text>
          {option.description ? (
            <Text style={{ color: tokens.textMuted, fontSize: 12, marginTop: 1 }}>
              {option.description}
            </Text>
          ) : null}
        </View>
      </Pressable>
    );
  };

  const steps = dialog?.steps;
  const current = steps ? steps.findIndex((step) => !step.done) : -1;

  return (
    <View
      testID="waiting-card"
      accessibilityLiveRegion="polite"
      style={{
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderTopWidth: 1,
        borderTopColor: tokens.border,
        backgroundColor: tokens.surface,
      }}
    >
      {/* Edge to edge, its contents in the chat's column: on a tablet, buttons don't stretch. */}
      <View
        testID="waiting-column"
        style={{ gap: 8, width: "100%", maxWidth: tokens.messageWidth, alignSelf: "center" }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <BreathingDot color={WAITING_COLOR} />
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            style={{ flex: 1, color: WAITING_COLOR, fontSize: 14, fontWeight: "600" }}
          >
            {title}
          </Text>
          {button("Esc", "Press Esc", onEscape, escapeReady, undefined, true)}
          {button("Terminal", "Show terminal", onShowTerminal, true, undefined, true)}
        </View>
        {status ? (
          <Text testID="waiting-status" style={{ color: tokens.textMuted, fontSize: 12 }}>
            {status}
          </Text>
        ) : null}
        {steps ? (
          <Text testID="waiting-steps" style={{ color: tokens.textMuted, fontSize: 12 }}>
            {steps.map((step, index) => (
              <Text
                key={step.label}
                style={index === current ? { color: tokens.text, fontWeight: "700" } : undefined}
              >
                {`${index ? " · " : ""}${step.label}${step.done ? " ✔" : ""}`}
              </Text>
            ))}
          </Text>
        ) : null}
        {dialog ? (
          // The dialog and its choices scroll under the title, so Esc and Terminal stay in reach.
          <View>
            <ScrollView
              key={id}
              ref={scroller}
              testID="waiting-dialog"
              style={{ maxHeight: maxDialogHeight }}
              onLayout={(event) => {
                const shown = event?.nativeEvent?.layout?.height;
                if (typeof shown === "number") measured({ shown });
                reveal();
              }}
              onContentSizeChange={(_width: number, content: number) => {
                if (typeof content === "number") measured({ content });
                reveal();
              }}
              onScroll={onScroll}
              // Throttled scroll events can miss where a scroll comes to rest, such as the end
              // the hint scrolls to: the hint would stay up with nothing left below.
              onScrollEndDrag={onScroll}
              onMomentumScrollEnd={onScroll}
              scrollEventThrottle={32}
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
              // Room under the last choice, so its border isn't cut at the list's edge.
              contentContainerStyle={{ gap: 8, paddingBottom: 4 }}
            >
              {dialog.hiddenAbove ? (
                <Text testID="waiting-cut" style={{ color: WAITING_COLOR, fontSize: 12 }}>
                  {`Only the end fits on the terminal: ${dialog.hiddenAbove} more ${
                    dialog.hiddenAbove === 1 ? "line is" : "lines are"
                  } above. ${
                    stepAbove
                      ? "The whole request is in the step above."
                      : "Open the terminal and scroll up to read the whole request before you answer."
                  }`}
                </Text>
              ) : null}
              {dialog.kind === "plan" ? (
                <Text style={{ color: tokens.textMuted, fontSize: 12 }}>
                  {`${name ?? "The agent"}'s plan is in the chat above.`}
                </Text>
              ) : null}
              {dialog.body.length ? (
                <Text
                  selectable
                  style={
                    dialog.kind === "question"
                      ? { color: tokens.text, fontSize: 15, fontWeight: "600" }
                      : { color: tokens.text, fontSize: 13, fontFamily: FONT.regular }
                  }
                >
                  {dialog.body.join("\n")}
                </Text>
              ) : null}
              {field ? (
                <View style={{ gap: 6 }}>
                  <TextInput
                    testID="answer-field"
                    autoFocus
                    value={draft}
                    onChangeText={(text) => {
                      lined.current = null;
                      setCaret(undefined);
                      setDraft(text);
                    }}
                    onFocus={() => setFocused("field")}
                    onBlur={() => blurred("field")}
                    // Its placeholder goes once words are typed; its name must not.
                    accessibilityLabel={fieldPrompt}
                    placeholder={fieldPrompt}
                    placeholderTextColor={tokens.textFaint}
                    multiline
                    maxLength={ANSWER_TEXT_MAX}
                    submitBehavior={hardwareKeyboard ? "submit" : "newline"}
                    onSubmitEditing={hardwareKeyboard ? typedReturn : undefined}
                    selection={caret}
                    onSelectionChange={(event) => {
                      selection.current = event.nativeEvent.selection;
                      setCaret(undefined);
                    }}
                    style={{
                      minHeight: 44,
                      maxHeight: 120,
                      color: tokens.text,
                      fontSize: 14,
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                      borderRadius: tokens.radius.sm,
                      borderWidth: 1,
                      borderColor: WAITING_COLOR,
                      backgroundColor: tokens.surface2,
                    }}
                  />
                  <View style={{ flexDirection: "row", gap: 8 }}>
                    {button(
                      field.kind === "text" ? "Send" : "Send No",
                      field.kind === "text"
                        ? "Send your answer"
                        : field.kind === "instead" && !draft.trim()
                          ? "Say No"
                          : "Say No and send these words",
                      () => sendWords(field),
                      canSendWords(field),
                      "answer-send",
                    )}
                    {button("Back", "Back to the choices", () => openField(null))}
                  </View>
                </View>
              ) : (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {multi ? dialog.options.map(checkbox) : dialog.options.map(choiceButton)}
                  {multi && dialog.submit
                    ? button(
                        dialog.submit,
                        `${dialog.submit}: send the ticked choices`,
                        () =>
                          send({
                            kind: "multi",
                            // The row that takes words is ticked by typing them, or left as it is.
                            digits: dialog.options
                              .filter((o) => o.role !== "free-text" && chosen.has(o.digit))
                              .map((o) => o.digit),
                            ...(words.trim() ? { text: words.trim() } : {}),
                          }),
                        answerable,
                        "answer-submit",
                      )
                    : null}
                  {dialog.editing ? (
                    <Text
                      testID="waiting-editing"
                      style={{ flexBasis: "100%", color: tokens.textMuted, fontSize: 12 }}
                    >
                      {
                        "You're typing an answer in the terminal. Finish it there, or press Esc to cancel."
                      }
                    </Text>
                  ) : null}
                  {dialog.amend && deny && !multi ? (
                    <Pressable
                      testID="answer-amend"
                      accessibilityRole="button"
                      accessibilityLabel={`No, and tell ${name ?? "the agent"} what to do instead`}
                      accessibilityState={{ disabled: !answerable }}
                      disabled={!answerable}
                      onPress={() => {
                        openField({ id, digit: deny.digit, kind: "amend" });
                      }}
                      hitSlop={CHOICE_SLOP}
                      style={({ pressed }) => ({
                        flexGrow: 1,
                        minHeight: CHOICE_HEIGHT,
                        paddingHorizontal: 12,
                        justifyContent: "center",
                        borderRadius: tokens.radius.sm,
                        borderWidth: 1,
                        borderStyle: "dashed",
                        borderColor: DENY_COLOR,
                        opacity: !answerable ? 0.45 : pressed ? 0.6 : 1,
                      })}
                    >
                      <Text style={{ color: DENY_COLOR, fontSize: 14, fontWeight: "600" }}>
                        {`No, and tell ${name ?? "the agent"}…`}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              )}
            </ScrollView>
            {/* The rows under the fold fade out rather than end in a cut-off sliver. */}
            {hidden ? (
              <View
                testID="waiting-fade"
                pointerEvents="none"
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: 0,
                  height: 28,
                  experimental_backgroundImage: `linear-gradient(to bottom, ${tokens.surface}00, ${tokens.surface})`,
                }}
              />
            ) : null}
          </View>
        ) : (
          <View style={{ gap: 6 }}>
            {question ? (
              <Text numberOfLines={3} style={{ color: tokens.text, fontSize: 14 }}>
                {question}
              </Text>
            ) : null}
            {clipped ? (
              <Text testID="waiting-clipped" style={{ color: WAITING_COLOR, fontSize: 12 }}>
                {
                  "Its choices don't all fit on the terminal, so they can't be shown here. Open the terminal to answer."
                }
              </Text>
            ) : (
              <Text testID="waiting-elsewhere" style={{ color: tokens.textMuted, fontSize: 12 }}>
                {loading ? "Loading the question…" : "Open the terminal to read this and answer."}
              </Text>
            )}
          </View>
        )}
        {dialog && hidden ? (
          <Pressable
            testID="waiting-more"
            accessibilityRole="button"
            accessibilityLabel="More options below. Scroll down to see them"
            onPress={() => scroller.current?.scrollToEnd({ animated: true })}
            // 32 tall and 6 more each way: a 44-point target that takes little of the card.
            hitSlop={6}
            style={{
              alignSelf: "center",
              minHeight: 32,
              paddingHorizontal: 12,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: tokens.textMuted, fontSize: 12, fontWeight: "600" }}>
              More options ↓
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
