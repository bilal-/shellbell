import type { DialogOption, PromptAnswer, PromptDialog } from "@shellbell/protocol";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { agentName } from "../input/agentPrompt";
import { FONT, tokens } from "../theme/tokens";
import { BreathingDot } from "./motion";

/** Amber, for "waiting for you", in the bar and this card alike. */
export const WAITING_COLOR = tokens.terminal16[3];
/** A Yes that lets the agent go ahead. */
const ALLOW_COLOR = tokens.terminal16[2];
/** A No, which stops what the agent asked to do. */
const DENY_COLOR = tokens.terminal16[1];

/** At most this tall, the dialog and its choices; the rest scrolls. */
const DIALOG_MAX_HEIGHT = 360;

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

/** The same question, wherever the terminal's highlight is or whichever boxes it ticked. */
function questionOf(dialog: CardDialog): string {
  return JSON.stringify([dialog.body, dialog.options.map((o) => o.label), dialog.steps]);
}

function ticked(dialog: CardDialog): Set<string> {
  return new Set(dialog.options.filter((o) => o.checked).map((o) => o.digit));
}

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
  dialog = null,
  clipped = false,
  answerable = false,
  onAnswer,
  onEscape,
  onShowTerminal,
  onTyping,
  maxDialogHeight = DIALOG_MAX_HEIGHT,
}: {
  agent: string | undefined;
  question: string | null;
  /** The whole dialog, when Chat can answer it. */
  dialog?: CardDialog | null;
  /** The agent's choices run off the terminal's screen, so not all of them can be read. */
  clipped?: boolean;
  /** The choices take a tap: shown a moment already, and not answered from here yet. */
  answerable?: boolean;
  onAnswer?: (answer: PromptAnswer) => void;
  onEscape: () => void;
  onShowTerminal: () => void;
  /** A field of the card has the keyboard, so the screen can make room for it. */
  onTyping?: (typing: boolean) => void;
  /** At most this tall, the dialog and its choices, such as while the keyboard is up. */
  maxDialogHeight?: number;
}) {
  // On a dialog Chat answers, Esc waits like the choices: a tap meant for the card before
  // can't cancel a new one.
  const escapeReady = dialog === null || answerable;
  const name = agentName(agent);
  const title = name ? `${name} is waiting for you` : "Waiting for you";
  // The owner's own ticks, for this question; a new question starts from what the terminal shows.
  const id = dialog ? questionOf(dialog) : "";
  const [boxes, setBoxes] = useState<{ id: string; digits: Set<string> } | null>(null);
  const chosen = boxes?.id === id ? boxes.digits : dialog ? ticked(dialog) : new Set<string>();
  // A field for the owner's words: for a choice that takes them, or a No that says why.
  const [writing, setWriting] = useState<{
    id: string;
    digit: string;
    kind: "text" | "amend";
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
  const [focused, setFocused] = useState<"field" | "words" | null>(null);
  const wordsShown =
    multi && !field && (dialog?.options.some((o) => o.role === "free-text" && !o.checked) ?? false);
  const typing =
    dialog !== null &&
    ((focused === "field" && field !== null) || (focused === "words" && wordsShown));
  const scroller = useRef<ScrollView>(null);
  // Keeps the field and the Send or Submit under it in sight above the keyboard; they are last.
  const reveal = () => {
    if (typing) scroller.current?.scrollToEnd({ animated: false });
  };
  useEffect(() => {
    onTyping?.(typing);
    if (typing) scroller.current?.scrollToEnd({ animated: false });
  }, [typing, onTyping]);
  // Gone with its field focused, the card must not leave the screen thinking it types.
  const typingCallback = useRef(onTyping);
  typingCallback.current = onTyping;
  useEffect(() => () => typingCallback.current?.(false), []);

  const button = (
    label: string,
    accessibilityLabel: string,
    onPress: () => void,
    enabled = true,
    testID?: string,
  ) => (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: !enabled }}
      disabled={!enabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 44,
        paddingHorizontal: 14,
        borderRadius: tokens.radius.sm,
        borderWidth: 1,
        borderColor: tokens.border,
        backgroundColor: tokens.surface2,
        justifyContent: "center",
        opacity: !enabled ? 0.45 : pressed ? 0.6 : 1,
      })}
    >
      <Text style={{ color: tokens.text, fontSize: 14, fontWeight: "600" }}>{label}</Text>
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
    // While the agent's own field for words is open, a tap would type into it.
    const enabled = answerable && !dialog?.editing;
    return (
      <Pressable
        key={option.digit}
        testID={`answer-${option.digit}`}
        accessibilityRole="button"
        accessibilityLabel={`${option.label}${option.description ? `. ${option.description}` : ""}`}
        accessibilityHint={free ? "Opens a field for your answer" : undefined}
        accessibilityState={{ disabled: !enabled }}
        disabled={!enabled}
        onPress={() => {
          if (free) {
            setDraft("");
            setWriting({ id, digit: option.digit, kind: "text" });
          } else onAnswer?.({ kind: "choose", digit: option.digit });
        }}
        style={({ pressed }) => ({
          minHeight: 44,
          paddingHorizontal: 12,
          paddingVertical: 8,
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
          <Text style={{ color: tokens.textMuted, fontSize: 12, marginTop: 2 }}>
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
        <Text key={option.digit} style={{ color: tokens.textMuted, fontSize: 12 }}>
          {`${option.label}: answer in the terminal`}
        </Text>
      );
    if (option.role === "free-text")
      return (
        <TextInput
          key={option.digit}
          testID={`answer-${option.digit}`}
          accessibilityLabel={option.label}
          editable={answerable}
          value={words}
          onChangeText={(text) => setExtra({ id, text })}
          onFocus={() => setFocused("words")}
          onBlur={() => setFocused((now) => (now === "words" ? null : now))}
          placeholder={`${option.label}…`}
          placeholderTextColor={tokens.textFaint}
          multiline
          maxLength={2000}
          style={{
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
            opacity: answerable ? 1 : 0.45,
          }}
        />
      );
    const on = chosen.has(option.digit);
    return (
      <Pressable
        key={option.digit}
        testID={`answer-${option.digit}`}
        accessibilityRole="checkbox"
        accessibilityLabel={option.label}
        accessibilityState={{ checked: on, disabled: !answerable }}
        disabled={!answerable}
        onPress={() => {
          const next = new Set(chosen);
          if (on) next.delete(option.digit);
          else next.add(option.digit);
          setBoxes({ id, digits: next });
        }}
        style={({ pressed }) => ({
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingHorizontal: 12,
          paddingVertical: 8,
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
            <Text style={{ color: tokens.textMuted, fontSize: 12, marginTop: 2 }}>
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
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderTopWidth: 1,
        borderTopColor: tokens.border,
        backgroundColor: tokens.surface,
      }}
    >
      {/* Edge to edge, its contents in the chat's column: on a tablet, buttons don't stretch. */}
      <View
        testID="waiting-column"
        style={{ gap: 8, width: "100%", maxWidth: tokens.readingWidth, alignSelf: "center" }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <BreathingDot color={WAITING_COLOR} />
          <Text
            accessibilityRole="header"
            style={{ color: WAITING_COLOR, fontSize: 14, fontWeight: "600" }}
          >
            {title}
          </Text>
        </View>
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
          // The dialog and its choices scroll together, so Esc and Show terminal stay in reach.
          <ScrollView
            ref={scroller}
            testID="waiting-dialog"
            style={{ maxHeight: maxDialogHeight }}
            onLayout={reveal}
            onContentSizeChange={reveal}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ gap: 8 }}
          >
            {dialog.hiddenAbove ? (
              <Text testID="waiting-cut" style={{ color: WAITING_COLOR, fontSize: 12 }}>
                {`Only the end fits on the terminal: ${dialog.hiddenAbove} more ${
                  dialog.hiddenAbove === 1 ? "line is" : "lines are"
                } above. The whole request is in the step above.`}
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
                  onChangeText={setDraft}
                  onFocus={() => setFocused("field")}
                  onBlur={() => setFocused((now) => (now === "field" ? null : now))}
                  placeholder={
                    field.kind === "amend"
                      ? `What should ${name ?? "the agent"} do instead?`
                      : dialog.kind === "plan"
                        ? `What should ${name ?? "the agent"} change?`
                        : "Your answer"
                  }
                  placeholderTextColor={tokens.textFaint}
                  multiline
                  maxLength={2000}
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
                    field.kind === "amend" ? "Send No" : "Send",
                    field.kind === "amend" ? "Say No and send these words" : "Send your answer",
                    () => onAnswer?.({ kind: field.kind, digit: field.digit, text: draft.trim() }),
                    answerable && draft.trim().length > 0,
                    "answer-send",
                  )}
                  {button("Back", "Back to the choices", () => setWriting(null))}
                </View>
              </View>
            ) : (
              <View style={{ gap: 6 }}>
                {multi ? dialog.options.map(checkbox) : dialog.options.map(choiceButton)}
                {multi && dialog.submit
                  ? button(
                      dialog.submit,
                      `${dialog.submit}: send the ticked choices`,
                      () =>
                        onAnswer?.({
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
                  <Text testID="waiting-editing" style={{ color: tokens.textMuted, fontSize: 12 }}>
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
                      setDraft("");
                      setWriting({ id, digit: deny.digit, kind: "amend" });
                    }}
                    style={({ pressed }) => ({
                      minHeight: 44,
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
        ) : question || clipped ? (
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
            ) : null}
          </View>
        ) : null}
        <View style={{ flexDirection: "row", gap: 8 }}>
          {button("Esc", "Press Esc", onEscape, escapeReady)}
          {button("Show terminal", "Show terminal", onShowTerminal)}
        </View>
      </View>
    </View>
  );
}
