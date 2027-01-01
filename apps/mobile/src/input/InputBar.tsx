import type { NamedKey } from "@shellbell/protocol";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Keyboard, Modal, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { receiptFromOutcome, refusalText } from "../conversation/receipt";
import { connectionManager } from "../net/manager";
import { NOT_SENT_TOAST } from "../net/toasts";
import { useCloseWhenHidden } from "../security/screen-hidden";
import { pendingInputHooks, useConnectionsStore } from "../store/connections";
import { draftKey, useDrafts } from "../store/drafts";
import type { TerminalControls } from "../terminal/controls";
import { tokens } from "../theme/tokens";
import { AppIcon } from "../ui/AppIcon";
import { Bar } from "../ui/Bar";
import { useTextScale } from "../ui/text-scale";
import { DEVICE } from "../util/device-word";
import { transportPaused } from "../util/transport-state";
import { agentName, agentPlaceholder } from "./agentPrompt";
import {
  type ComposedInputResult,
  fireInput,
  INPUT_DELIVERY_UNKNOWN,
  INPUT_NOT_SENT,
  NOT_SENT_OFFLINE,
  NOT_SENT_PAUSED,
} from "./fireInput";
import { clampInputHeight, INPUT_MIN_HEIGHT, inputMinHeight } from "./height";
import { COMPOSER_IME, SECRET_IME } from "./imeProps";
import { fieldHasKeyboard } from "./keyboard-focus";
import { keyPresentation } from "./keyPresentation";
import { LiveKeysField } from "./LiveKeysField";
import { composerLayout, REPLY_CHIP_HEIGHT } from "./layout";
import { inputTextExceedsLimit, lineExceedsLimit } from "./limits";
import { TerminalBatcher } from "./liveKeys";
import { QuickKeys } from "./QuickKeys";
import { ReplyChips } from "./ReplyChips";
import { SendButton } from "./SendButton";
import type { SubmitOptions } from "./useTerminalSend";

function KeyGuideSafeArea({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: tokens.bg,
        paddingTop: insets.top,
        paddingBottom: insets.bottom,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      {children}
    </View>
  );
}

type InputMode = "command" | "live" | "secret";

/** Screen readers reach Send's long press (previous commands) as a named action. */
const HISTORY_ACTIONS = [{ name: "longpress", label: "Previous command" }];

/**
 * The phone's text path into a terminal: a native command bar that sends whole lines, above it a
 * row of terminal keys that send at once. Live keys swaps the command bar for a field whose every
 * keystroke goes to the terminal, for full-screen programs. A physical keyboard bypasses all of
 * this and types into xterm directly.
 */
/** The computer took it: `true`, or an ack that says so. */
const delivered = (outcome: unknown): boolean =>
  outcome === true ||
  (typeof outcome === "object" && outcome !== null && "ok" in outcome && outcome.ok === true);

/** Send becomes Enter as the draft clears: this long, a tap there is still meant for Send. */
const DOUBLE_TAP_MS = 600;

export function InputBar({
  fp,
  sessionId,
  accent,
  showChips,
  availableHeight = null,
  terminalControls,
  hardwareKeyboard = false,
  returnAddsLine,
  onSubmitLine,
  onTerminalInput,
  onTypeDraft,
  alternateScreen,
  liveKeysAllowed = true,
  secretPrompt = false,
  agent,
  sessionState,
  receipts = false,
  holdReason = null,
  chatInput = false,
  onSecretChange,
  onSecretSent,
  hideKeys = false,
  returns = 0,
  covered,
  barHidden = false,
}: {
  fp: string;
  sessionId: string;
  accent: string;
  showChips: boolean;
  availableHeight?: number | null;
  terminalControls?: TerminalControls;
  hardwareKeyboard?: boolean;
  /** Whether the Return just pressed on a physical keyboard asks for a new line, not to send. */
  returnAddsLine?: () => boolean;
  /** `secret`: typed in Secret input, so its text must not be kept anywhere after sending. */
  onSubmitLine?: (
    line: string,
    reqId: string,
    options?: SubmitOptions,
  ) => Promise<ComposedInputResult>;
  /** Exact terminal bytes, without the xterm round trip. */
  onTerminalInput?: (data: string) => boolean;
  /** Types a draft into the terminal's own line, resolving once the computer has it or can't. */
  onTypeDraft?: (data: string, reqId: string) => Promise<ComposedInputResult>;
  /** The host's report that a full-screen program is running; `undefined` when unknown. */
  alternateScreen?: boolean;
  /** Guessed or unknown source facts cannot enable per-keystroke input. */
  liveKeysAllowed?: boolean;
  /** The cursor row ends with a password prompt, so offer Secret input. */
  secretPrompt?: boolean;
  /** A coding agent (Claude Code, Codex) runs in the session: the bar talks to it. */
  agent?: { kind: string };
  /** The session's reported state; `blocked` means it waits on the person. */
  sessionState?: string;
  /** Chat shows each send's outcome as a receipt, so the bar doesn't toast it as well. */
  receipts?: boolean;
  /**
   * Why Chat holds the bar, shown as its placeholder: the agent waits for an answer, its chat is
   * still opening, or there is no chat to send into. Typed keys and paste are held too.
   */
  holdReason?: string | null;
  /**
   * The bar sends from Chat. Only whole lines can name the conversation on screen
   * (`input.line`, `input.terminal`, `input.paste` carry `expect`; `input.text` and keys don't),
   * so Tab never types the draft and Live keys are off. Single keys such as Esc, Tab and the
   * arrows still go: each is a deliberate key, not a message.
   */
  chatInput?: boolean;
  /** Counts the times the person came back to this screen from another. */
  returns?: number;
  /** Another screen is over this one, which must leave the keyboard to it. */
  covered?: RefObject<boolean>;
  /** Something else has the bar's place, such as the field for an answer. */
  barHidden?: boolean;
  /** Secret input opened or closed: the screen may now echo what is typed there. */
  onSecretChange?: (active: boolean) => void;
  /** A secret was sent; its echo can still arrive for a moment. */
  onSecretSent?: () => void;
  /** Chat's waiting card already offers Esc and the terminal: the keys row would repeat them. */
  hideKeys?: boolean;
}) {
  const connected = useConnectionsStore((s) => !transportPaused(s.byComputer[fp]));
  const hostPlatform = useConnectionsStore((s) => s.byComputer[fp]?.hello?.hostPlatform);
  const presentation = keyPresentation(hostPlatform);
  /** What is being sent now; the other mode's Send must not look busy with it. */
  const [sendingAs, setSendingAs] = useState<"line" | "secret" | null>(null);
  const submitting = sendingAs !== null;
  const submission = useRef(false);
  const mounted = useRef(true);
  const tookOver = useRef(false);
  const retry = useRef<{
    line: string;
    reqId: string;
    secret: boolean;
    /** The draft has changed since: the same words typed again are a new line to run. */
    edited?: boolean;
  } | null>(null);
  /** What was left unsent here before, perhaps with its delivery still unconfirmed. */
  const [left] = useState(() => useDrafts.getState().entries[draftKey(fp, sessionId)]);
  if (left?.sentAs && !tookOver.current)
    retry.current = { line: left.text, reqId: left.sentAs, secret: false };
  tookOver.current = true;
  const [text, setText] = useState(left?.text ?? "");
  const [histIdx, setHistIdx] = useState(-1);
  const [inputHeight, setInputHeight] = useState(INPUT_MIN_HEIGHT);
  const [keysOpen, setKeysOpen] = useState(false);
  const hidden = useCloseWhenHidden(keysOpen, () => setKeysOpen(false));
  // Live keys need exact terminal input, which `terminalControls` stands for.
  const liveAvailable = liveKeysAllowed && Boolean(terminalControls) && !chatInput;
  const [chosenMode, setMode] = useState<InputMode>(() =>
    alternateScreen === true && liveAvailable ? "live" : "command",
  );
  const mode: InputMode = chosenMode === "live" && !liveAvailable ? "command" : chosenMode;
  const secretActive = mode === "secret";
  const secretListener = useRef(onSecretChange);
  secretListener.current = onSecretChange;
  useEffect(() => {
    secretListener.current?.(secretActive);
  }, [secretActive]);
  useEffect(() => () => secretListener.current?.(false), []);
  /** Never takes a half-typed password away; otherwise everything waits for the terminal. */
  const held = Boolean(holdReason) && mode !== "secret";
  /** Whether the next field to mount takes focus, keeping the keyboard up across a mode change. */
  const focusNext = useRef(false);
  const fieldFocused = useRef(false);
  const seenAlternate = useRef(liveAvailable ? alternateScreen : undefined);
  const [secret, setSecret] = useState("");
  /** The mode Secret input returns to once the password is sent or dismissed. */
  const beforeSecret = useRef<InputMode>("command");
  // A physical keyboard types its own Esc and arrows into the terminal, where the bar is gone
  // altogether. In Chat it reaches only the draft, so the keys stay.
  const accessories = !hideKeys;
  const offerSecret = secretPrompt && mode !== "secret";
  // The keys row says so and leads with the answering keys. Answers chosen from what the screen
  // seems to ask wait for a check that the prompt is still showing when they arrive.
  const waiting = sessionState === "blocked" && mode === "command";
  // An agent's keys row already leads with Esc and Enter; generic y/n chips would repeat them.
  const replyChips = showChips && !agent;
  const textScale = useTextScale();
  /** One line of the field, which grows with the system's text size. */
  const lineHeight = inputMinHeight(textScale);
  const layout = composerLayout(
    availableHeight,
    inputHeight,
    replyChips || offerSecret,
    accessories,
    textScale,
  );
  const ime = COMPOSER_IME;
  const conn = () => connectionManager.get(fp);
  type Req = Parameters<NonNullable<ReturnType<typeof conn>>["request"]>[0];
  const toast = (message: string) =>
    useConnectionsStore.getState().patch(fp, () => ({ toast: message }));

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // A full-screen program starting or ending picks the mode; a manual choice holds until the next
  // change. An unknown report (an older computer) changes nothing.
  useEffect(() => {
    // A report that arrives while Reading hides the terminal is applied when it returns.
    if (!liveAvailable) return;
    if (alternateScreen === undefined || alternateScreen === seenAlternate.current) return;
    seenAlternate.current = alternateScreen;
    focusNext.current = fieldFocused.current;
    // Never take a half-typed password field away; it goes back to what the program needs now.
    beforeSecret.current = alternateScreen ? "live" : "command";
    setMode((current) => (current === "secret" ? current : alternateScreen ? "live" : "command"));
  }, [alternateScreen, liveAvailable]);
  // The bar renders nothing while a physical keyboard is attached, so the native field is gone
  // before xterm takes focus; an unsent draft stays in state for detachment.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `returns` asks for the focus again.
  useEffect(() => {
    if (!hardwareKeyboard) return;
    setKeysOpen(false);
    if (!covered?.current && !fieldHasKeyboard()) terminalControls?.command({ type: "focus" });
  }, [hardwareKeyboard, terminalControls, returns]);
  // A physical keyboard types into the bar's field, without a tap on it first: the draft in Chat,
  // and Secret input wherever it is open. Sending turns the field off, which can drop its focus.
  const typedField = useRef<TextInput>(null);
  const fieldReady =
    hardwareKeyboard &&
    !barHidden &&
    !keysOpen &&
    !terminalControls &&
    !submitting &&
    (mode === "secret" || (chatInput && mode === "command" && !held));
  // biome-ignore lint/correctness/useExhaustiveDependencies: `returns` asks for the focus again, and each mode has its own field.
  useEffect(() => {
    if (fieldReady && !covered?.current && !fieldHasKeyboard()) typedField.current?.focus();
  }, [fieldReady, mode, returns]);

  /** Live keystrokes, batched; everything else flushes them first so the host sees key order. */
  const sendLive = (data: string) => {
    if (!connected) {
      // Typed just as the connection stopped: the field has already let these keys go.
      toast(NOT_SENT_TOAST);
      return false;
    }
    return onTerminalInput
      ? onTerminalInput(data)
      : (terminalControls?.command({ type: "input", data }) ?? false);
  };
  const batcher = useRef<TerminalBatcher | null>(null);
  batcher.current ??= new TerminalBatcher(sendLive);
  batcher.current.setSender(sendLive);
  const flushLive = () => batcher.current?.flush();
  useEffect(() => () => batcher.current?.flush(), []);

  const fire = (msg: Req): Promise<unknown> | null => {
    flushLive();
    const c = conn();
    if (!connected || !c?.online) return null;
    if (msg.type === "input.text" && inputTextExceedsLimit(msg)) {
      toast("Input too large — paste or type a smaller chunk.");
      return null;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    return fireInput(c, msg, pendingInputHooks(fp, sessionId));
  };
  const sendKey = (key: NamedKey) => {
    const c = conn();
    return c ? Boolean(fire({ type: "input.key", reqId: c.newReqId(), sessionId, key })) : false;
  };
  /** Raw terminal bytes: a modifier chord, a reply key, or a draft completed with Tab. */
  const sendText = (data: string) => {
    flushLive();
    if (!connected || !data) return false;
    if (terminalControls) {
      if (!onTerminalInput) return terminalControls.command({ type: "input", data });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      return onTerminalInput(data);
    }
    const c = conn();
    return Boolean(c && fire({ type: "input.text", reqId: c.newReqId(), sessionId, text: data }));
  };
  const rememberLine = (line: string) =>
    useConnectionsStore.getState().patch(fp, (state) => ({
      history: [...state.history.filter((item) => item !== line), line].slice(-100),
    }));
  /**
   * A line given up on after 10 s got there after all. Left in the field it reads as unsent, and
   * after the smallest edit Send would run it a second time.
   */
  // The owner may have gone from Chat to Terminal, or back, while it was on its way.
  const receiptsNow = useRef(receipts);
  receiptsNow.current = receipts;
  const settledLate = (sent: NonNullable<typeof retry.current>, accepted: boolean) => {
    // Something else may have been sent since, or the password changed: the fields are not its own.
    // Asked first, as settling the draft below ends the try.
    const latestSend = retry.current === sent;
    // Also for the screen opened since, which shows the same draft.
    if (!sent.secret) useDrafts.getState().settle(fp, sessionId, sent.reqId, accepted);
    if (!mounted.current) return;
    // Refused, so the next try is a new request rather than the same answer again.
    if (latestSend) retry.current = null;
    if (!accepted) return;
    if (sent.secret) {
      // Its echo can still come: the screen stays private a moment longer.
      onSecretSent?.();
      if (latestSend) closeSentSecret();
    } else {
      rememberLine(sent.line);
      if (latestSend && !sent.edited && (!latest.current || latest.current === sent.line)) {
        edit("");
        setHistIdx(-1);
        setInputHeight(INPUT_MIN_HEIGHT);
      }
    }
    if (!receiptsNow.current) toast("Delivered after all.");
  };
  const sendLine = async (line: string, remember = true, secret = false): Promise<boolean> => {
    if (submission.current) return false;
    if (held) {
      toast(`${holdReason} Your draft is still here.`);
      return false;
    }
    if (!connected) {
      toast(NOT_SENT_PAUSED);
      return false;
    }
    flushLive();
    if (lineExceedsLimit(line)) {
      toast("Line too long — shorten it before sending.");
      return false;
    }
    const c = conn();
    if (!c?.online) {
      toast(NOT_SENT_OFFLINE);
      return false;
    }
    // Explicit retries keep their identity while delivery is unconfirmed.
    if (retry.current?.line !== line || retry.current.secret !== secret || retry.current.edited)
      retry.current = { line, reqId: c.newReqId(), secret };
    const attempt = retry.current;
    const { reqId } = attempt;
    if (!secret && latest.current === line)
      useDrafts.getState().keep(fp, sessionId, { text: line, sentAs: reqId });
    submission.current = true;
    setSendingAs(secret ? "secret" : "line");
    try {
      const outcome = onSubmitLine
        ? await onSubmitLine(line, reqId, {
            ...(secret ? { secret: true as const } : {}),
            onLateOutcome: (accepted) => settledLate(attempt, accepted),
          })
        : terminalControls
          ? null
          : await fire({ type: "input.line", reqId, sessionId, text: line });
      if (outcome === INPUT_DELIVERY_UNKNOWN) {
        if (!receipts)
          toast(
            "Delivery unconfirmed. Check the terminal before retrying; it may already have run.",
          );
        return false;
      }
      // An earlier try of this line may still be unconfirmed, so it keeps its identity.
      if (outcome === INPUT_NOT_SENT) return false;
      retry.current = null;
      const accepted = delivered(outcome);
      if (!secret) useDrafts.getState().settle(fp, sessionId, reqId, accepted);
      // `onSubmitLine` reports its own refusals; a direct line's refusal is said here.
      if (!accepted && !onSubmitLine && typeof outcome === "object" && outcome !== null)
        toast(
          refusalText(
            "error" in outcome && typeof outcome.error === "string" ? outcome.error : undefined,
            agent?.kind,
          ),
        );
      if (accepted && remember) rememberLine(line);
      return accepted;
    } catch {
      toast("Command was not sent. Your draft is retained.");
      return false;
    } finally {
      submission.current = false;
      setSendingAs(null);
    }
  };
  const paste = async () => {
    try {
      const value = await Clipboard.getStringAsync();
      if (!mounted.current || !connected || !value) return;
      if (held) {
        toast(`${holdReason} Paste is held until then.`);
        return;
      }
      flushLive();
      if (terminalControls) terminalControls.command({ type: "paste", text: value });
      else edit(value); // Older hosts: review, then explicitly send.
    } catch {
      toast("Could not read the clipboard. Try again.");
    }
  };
  const openKeys = () => {
    Keyboard.dismiss();
    setKeysOpen(true);
  };
  const browseHistory = () => {
    const history = useConnectionsStore.getState().read(fp).history;
    if (!history.length) return;
    const index = histIdx === -1 ? history.length - 1 : Math.max(0, histIdx - 1);
    setHistIdx(index);
    edit(history[index] ?? "");
  };
  const enterSecret = () => {
    if (mode === "secret") return;
    beforeSecret.current = mode;
    focusNext.current = true;
    setMode("secret");
  };
  /** A password kept for a retry goes as soon as it is changed or given up. */
  const forgetSecret = () => {
    if (retry.current?.secret) retry.current = null;
  };
  const leaveSecret = () => {
    setSecret("");
    forgetSecret();
    focusNext.current = true;
    setMode(beforeSecret.current);
  };
  /** A password is sent once with Return and never enters draft history. */
  const submitSecret = async () => {
    // As typed, not as last drawn: Return can come before the draw that shows the last key.
    const line = latestSecret.current;
    if (!line) return;
    onSecretSent?.();
    const sent = await sendLine(line, false, true);
    onSecretSent?.();
    if (sent) closeSentSecret();
  };
  function closeSentSecret() {
    setSecret("");
    focusNext.current = fieldFocused.current;
    setMode(beforeSecret.current);
  }
  /** The draft and its selection as last known, ahead of the render that will show them. */
  const latest = useRef(text);
  const latestSecret = useRef(secret);
  useLayoutEffect(() => {
    latestSecret.current = secret;
  }, [secret]);
  useLayoutEffect(() => {
    latest.current = text;
    const sent = retry.current;
    if (sent && !sent.secret && text !== sent.line) sent.edited = true;
    const drafts = useDrafts.getState();
    // Unchanged, it keeps the request that may have sent it.
    if (drafts.entries[draftKey(fp, sessionId)]?.text !== text)
      drafts.keep(fp, sessionId, { text });
  }, [text, fp, sessionId]);
  // Sent from this session's screen before it was left, and answered only now.
  useLayoutEffect(
    () =>
      useDrafts.subscribe(({ entries }, { entries: before }) => {
        const key = draftKey(fp, sessionId);
        const was = before[key];
        if (!was?.sentAs || entries[key]?.sentAs || retry.current?.reqId !== was.sentAs) return;
        if (submission.current) return;
        retry.current = null;
        if (!entries[key] && latest.current === was.text) {
          latest.current = "";
          setText("");
        }
      }),
    [fp, sessionId],
  );
  const selection = useRef<{ start: number; end: number } | null>(null);
  /** Where the caret goes with a line added here; the field has it back once it has moved. */
  const [caret, setCaret] = useState<{ start: number; end: number } | undefined>();
  /** Return in the field: sends, unless it is Shift+Return in a message to an agent. */
  const submitTyped = () => {
    if (!agent || !returnAddsLine?.()) return submit();
    const draft = latest.current;
    const start = Math.min(selection.current?.start ?? draft.length, draft.length);
    const end = Math.min(selection.current?.end ?? draft.length, draft.length);
    latest.current = `${draft.slice(0, start)}\n${draft.slice(end)}`;
    selection.current = { start: start + 1, end: start + 1 };
    setText(latest.current);
    setCaret(selection.current);
    setHistIdx(-1);
  };
  const submit = async () => {
    // As typed, not as last drawn: on a physical keyboard Return can come before the draw that
    // shows the last key, and the line would go without it.
    const line = latest.current;
    if (!line.trim() || afterSend.current) return;
    const waiting: (() => void)[] = [];
    afterSend.current = waiting;
    try {
      if (!(await sendLine(line))) return;
      if (latest.current === line) edit("");
      setHistIdx(-1);
      setInputHeight(INPUT_MIN_HEIGHT);
    } finally {
      afterSend.current = null;
      for (const bringBack of waiting) bringBack();
    }
  };
  /** A draft whose Tab may not have arrived, back in the field untouched. */
  const tabRetry = useRef<{ draft: string; reqId: string } | null>(null);
  /** Drafts that came back, at the front of the field in the order their Tabs were pressed. */
  const cameBack = useRef<{ order: number; draft: string }[]>([]);
  const tabs = useRef(0);
  /** While a line is being sent, drafts wait here: the sent line must clear without them. */
  const afterSend = useRef<(() => void)[] | null>(null);
  const edit = (value: string) => {
    const back = cameBack.current;
    const front = back.map((each) => each.draft).join("");
    const typed = latest.current.slice(front.length);
    latest.current = value;
    tabRetry.current = null;
    // Typing after them leaves them in place. Corrected, they stay in front as one draft, so a
    // later one still comes back behind them.
    if (!value.startsWith(front)) {
      const draft = value.endsWith(typed) ? value.slice(0, value.length - typed.length) : "";
      cameBack.current = draft ? [{ order: back.at(-1)!.order, draft }] : [];
    }
    setText(value);
  };
  const restore = (draft: string, order: number) => {
    const earlier = cameBack.current.filter((back) => back.order < order);
    const later = cameBack.current.filter((back) => back.order > order);
    const at = earlier.reduce((length, back) => length + back.draft.length, 0);
    latest.current = latest.current.slice(0, at) + draft + latest.current.slice(at);
    cameBack.current = [...earlier, { order, draft }, ...later];
    setText(latest.current);
  };
  /** Types the draft and Tab; whether it was handed over. A failed delivery restores the draft. */
  const typeDraft = (draft: string): boolean => {
    const c = conn();
    if (terminalControls && !onTypeDraft) return sendText(`${draft}\t`);
    if (!connected || !c?.online) return false;
    // Tab again on a draft that came back is the same request, so it is never typed twice.
    const reqId = tabRetry.current?.draft === draft ? tabRetry.current.reqId : c.newReqId();
    flushLive();
    const sent = onTypeDraft
      ? onTypeDraft(`${draft}\t`, reqId)
      : fire({ type: "input.text", reqId, sessionId, text: `${draft}\t` });
    if (!sent) return false;
    if (onTypeDraft) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const order = ++tabs.current;
    const settled = (outcome: Awaited<typeof sent>) => {
      if (delivered(outcome) || !mounted.current) return;
      if (afterSend.current) {
        afterSend.current.push(() => settled(outcome));
        return;
      }
      restore(draft, order);
      const unknown =
        outcome === INPUT_DELIVERY_UNKNOWN ||
        receiptFromOutcome(reqId, outcome, agent?.kind).state === "unknown";
      if (unknown || outcome === INPUT_NOT_SENT) tabRetry.current = { draft, reqId };
      if (unknown)
        toast("Not sure Tab reached your computer. Check the terminal before sending this again.");
    };
    void sent.then(settled);
    return true;
  };
  /**
   * Tab completes what the draft started: the draft is typed into the shell's own line (no
   * Return) followed by Tab, in one message, and the field clears for the rest of the command. If
   * it doesn't get there, the draft comes back in front of whatever was typed since.
   * A multi-line draft would run its first lines, so Tab is then just Tab. While the draft is
   * being sent with Return, Tab is just Tab too, so the line is not typed a second time.
   */
  const pressKey = (key: NamedKey) => {
    // As last typed, not as last drawn: a second Tab can come before the field has cleared.
    const draft = latest.current;
    if (
      !chatInput &&
      mode === "command" &&
      key === "tab" &&
      !submission.current &&
      draft.trim() &&
      !/[\r\n]/.test(draft)
    ) {
      if (!typeDraft(draft)) return false;
      edit("");
      setHistIdx(-1);
      setInputHeight(INPUT_MIN_HEIGHT);
      return true;
    }
    return sendKey(key);
  };
  const keys = (guide = false) => (
    <QuickKeys
      key={`${guide ? "guide" : "bar"}:${fp}:${sessionId}`}
      disabled={!connected || held}
      hostPlatform={hostPlatform}
      agent={Boolean(agent)}
      keyHeight={guide ? undefined : layout.keyHeight}
      onKey={guide ? sendKey : pressKey}
      onText={sendText}
      onPaste={() => void paste()}
      pasteFills={!terminalControls}
      onGuide={guide ? undefined : openKeys}
      secret={guide ? undefined : { active: mode === "secret", onToggle: secretToggle }}
      waiting={
        guide || !waiting
          ? undefined
          : {
              label:
                agent && agentName(agent.kind)
                  ? `${agentName(agent.kind)} is waiting for you`
                  : "Waiting for you",
              accent,
            }
      }
    />
  );
  /**
   * Live keys belong to full-screen programs. An agent session offers them only while the computer
   * reports one (an agent's own screen is better served by the command bar), and never hides the
   * switch while Live keys are on.
   */
  const liveOffered = liveAvailable && (!agent || alternateScreen === true || mode === "live");
  const liveToggle = () => (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel="Live keys"
      accessibilityHint="Sends each key straight to the terminal, for vim, less and other full-screen programs"
      accessibilityState={{ checked: mode === "live", disabled: !connected }}
      disabled={!connected}
      onPress={() => {
        focusNext.current = true;
        setMode(mode === "live" ? "command" : "live");
      }}
      hitSlop={4}
      style={{ minHeight: 44, minWidth: 40, alignItems: "center", justifyContent: "center" }}
    >
      <View
        style={{
          width: 32,
          height: 32,
          borderRadius: 16,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: mode === "live" ? accent : "transparent",
          opacity: connected ? 1 : 0.4,
        }}
      >
        <AppIcon name="keyboard" size={18} color={mode === "live" ? tokens.bg : tokens.textMuted} />
      </View>
    </Pressable>
  );
  function secretToggle() {
    if (mode === "secret") leaveSecret();
    else enterSecret();
  }
  /** With nothing drafted, Send becomes the terminal's Enter key, to confirm or continue. */
  const drafted = Boolean(text.trim());
  const clearedAt = useRef(Number.NEGATIVE_INFINITY);
  useLayoutEffect(() => {
    if (!drafted) return;
    return () => {
      clearedAt.current = Date.now();
    };
  }, [drafted]);
  const returnSends = !agent || hardwareKeyboard;
  const sendable = connected && drafted && !submitting && !held;
  const onHistoryAction = (event: { nativeEvent: { actionName: string } }) => {
    if (event.nativeEvent.actionName === "longpress") browseHistory();
  };
  const secretSendable = connected && secret.length > 0 && !submitting;

  // Hide every keyboard accessory, including an already-open guide, on physical attachment.
  if (hardwareKeyboard && terminalControls) return null;
  return (
    <>
      <Bar verticalPadding={layout.verticalPadding}>
        <View
          testID="input-column"
          // Under Chat the bar runs edge to edge and its contents keep to the chat's column.
          style={{
            gap: 4,
            width: "100%",
            maxWidth: chatInput ? tokens.messageWidth : undefined,
            alignSelf: "center",
          }}
        >
          {accessories ? keys() : null}
          {offerSecret && !layout.compact ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Type password securely"
              accessibilityHint="Opens a hidden field that is not saved to command history"
              disabled={!connected}
              accessibilityState={{ disabled: !connected }}
              onPress={enterSecret}
              style={{
                minHeight: REPLY_CHIP_HEIGHT,
                flexDirection: "row",
                gap: 8,
                paddingHorizontal: 12,
                paddingVertical: 4,
                borderRadius: tokens.radius.sm,
                borderWidth: 1,
                borderColor: tokens.border,
                backgroundColor: tokens.surface,
                alignItems: "center",
                justifyContent: "center",
                opacity: connected ? 1 : 0.4,
              }}
            >
              <AppIcon name="lock" size={16} color={tokens.textMuted} />
              <Text style={{ flexShrink: 1, color: tokens.text, fontSize: 13, fontWeight: "600" }}>
                Password prompt · type it securely
              </Text>
            </Pressable>
          ) : replyChips && !layout.compact && accessories ? (
            <ReplyChips
              onText={sendText}
              onKey={sendKey}
              enterLabel={presentation.enterLabel}
              disabled={!connected || submitting}
            />
          ) : null}
          {mode === "secret" ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View
                style={{
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "center",
                  backgroundColor: tokens.surface2,
                  borderRadius: 16,
                  borderWidth: 1,
                  borderColor: tokens.border,
                  paddingLeft: 12,
                }}
              >
                <AppIcon name="lock" size={16} color={tokens.textMuted} />
                <TextInput
                  ref={typedField}
                  accessibilityLabel="Secret input"
                  accessibilityHint="Hidden, sent once with Enter, and never saved"
                  autoFocus={focusNext.current}
                  onFocus={() => {
                    fieldFocused.current = true;
                  }}
                  onBlur={() => {
                    fieldFocused.current = false;
                  }}
                  value={secret}
                  editable={!submitting}
                  onChangeText={(value) => {
                    if (value !== secret) forgetSecret();
                    latestSecret.current = value;
                    setSecret(value);
                  }}
                  onSubmitEditing={submitSecret}
                  blurOnSubmit={false}
                  submitBehavior="submit"
                  secureTextEntry
                  disableFullscreenUI
                  placeholder="Password, never saved"
                  placeholderTextColor={tokens.textFaint}
                  autoCorrect={SECRET_IME.autoCorrect}
                  autoCapitalize={SECRET_IME.autoCapitalize}
                  spellCheck={SECRET_IME.spellCheck}
                  autoComplete={SECRET_IME.autoComplete}
                  textContentType="none"
                  importantForAutofill="no"
                  keyboardType={SECRET_IME.keyboardType}
                  returnKeyType="send"
                  style={{
                    flex: 1,
                    color: tokens.text,
                    paddingVertical: 10,
                    paddingHorizontal: 8,
                    fontSize: 15,
                    height: lineHeight,
                  }}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Cancel secret input"
                  onPress={leaveSecret}
                  style={{ padding: 12, minHeight: 44 }}
                >
                  <AppIcon name="close" size={16} color={tokens.textMuted} />
                </Pressable>
              </View>
              <SendButton
                label="Send secret"
                accent={accent}
                ready={secretSendable}
                sending={sendingAs === "secret"}
                onPress={submitSecret}
              />
            </View>
          ) : mode === "live" ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View
                style={{
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "center",
                  backgroundColor: tokens.surface2,
                  borderRadius: 16,
                  borderWidth: 1,
                  borderColor: tokens.accents.emerald,
                  paddingLeft: 14,
                }}
              >
                <View
                  accessible={false}
                  importantForAccessibility="no"
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 4,
                    backgroundColor: tokens.accents.emerald,
                  }}
                />
                <LiveKeysField
                  onBytes={(data) => batcher.current?.push(data)}
                  autoFocus={focusNext.current}
                  editable={connected && !held}
                  height={lineHeight}
                  onFocusChange={(focused) => {
                    fieldFocused.current = focused;
                  }}
                />
                {liveOffered ? <View style={{ paddingRight: 4 }}>{liveToggle()}</View> : null}
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Send ${presentation.enterLabel}`}
                disabled={!connected || held}
                accessibilityState={{ disabled: !connected || held }}
                onPress={() => sendKey("enter")}
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: tokens.radius.md,
                  backgroundColor: connected ? accent : tokens.surface2,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <AppIcon name="return" color={connected ? tokens.bg : tokens.textFaint} />
              </Pressable>
            </View>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View
                style={{
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "flex-end",
                  backgroundColor: tokens.surface2,
                  borderRadius: 16,
                  borderWidth: 1,
                  borderColor: tokens.border,
                  paddingLeft: 12,
                }}
              >
                {agent ? (
                  <View
                    accessible={false}
                    importantForAccessibility="no"
                    style={{ height: lineHeight, justifyContent: "center" }}
                  >
                    <AppIcon name="agent" size={16} color={tokens.textMuted} />
                  </View>
                ) : (
                  <View style={{ height: lineHeight, justifyContent: "center" }}>
                    <Text style={{ color: tokens.textMuted, fontWeight: "700" }}>$</Text>
                  </View>
                )}
                <TextInput
                  ref={typedField}
                  accessibilityLabel="Command draft"
                  accessibilityHint={
                    held && holdReason
                      ? holdReason
                      : returnSends
                        ? undefined
                        : "The Send button sends it"
                  }
                  autoFocus={focusNext.current}
                  onFocus={() => {
                    fieldFocused.current = true;
                  }}
                  onBlur={() => {
                    fieldFocused.current = false;
                  }}
                  value={text}
                  editable={!submitting && !held}
                  onChangeText={(value) => {
                    edit(value);
                    setCaret(undefined);
                    setHistIdx(-1);
                  }}
                  // An agent takes a message: Return on the phone's keyboard starts a new line and
                  // Send sends all of it. A shell takes a command, so Return sends it, as it does
                  // on a physical keyboard, where Shift+Return starts the line.
                  onSubmitEditing={returnSends ? submitTyped : undefined}
                  selection={caret}
                  onSelectionChange={(event) => {
                    selection.current = event.nativeEvent.selection;
                    setCaret(undefined);
                  }}
                  blurOnSubmit={false}
                  // A held bar's reason stays on one line, ending in an ellipsis if it must.
                  multiline={!held}
                  numberOfLines={held ? 1 : undefined}
                  submitBehavior={returnSends ? "submit" : "newline"}
                  disableFullscreenUI
                  onContentSizeChange={(event) =>
                    setInputHeight(
                      clampInputHeight(event.nativeEvent.contentSize.height, textScale),
                    )
                  }
                  placeholder={
                    held && holdReason
                      ? holdReason
                      : agent
                        ? agentPlaceholder(agent.kind)
                        : "Type a command"
                  }
                  placeholderTextColor={tokens.textFaint}
                  autoCorrect={ime.autoCorrect}
                  autoCapitalize={ime.autoCapitalize}
                  spellCheck={ime.spellCheck}
                  autoComplete={ime.autoComplete}
                  textContentType="none"
                  keyboardType={ime.keyboardType}
                  returnKeyType={returnSends ? "send" : "default"}
                  style={{
                    flex: 1,
                    color: tokens.text,
                    paddingVertical: 10,
                    paddingHorizontal: 8,
                    fontSize: 15,
                    height: layout.inputHeight,
                    textAlignVertical: "center",
                  }}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Previous command"
                  accessibilityHint={`Fills the field from commands sent from this ${DEVICE}`}
                  onPress={browseHistory}
                  style={{ padding: 12, minHeight: 44 }}
                >
                  <AppIcon name="history" color={tokens.textMuted} />
                </Pressable>
                {liveOffered ? (
                  <View style={{ paddingRight: 4, marginLeft: -8 }}>{liveToggle()}</View>
                ) : null}
              </View>
              {drafted ? (
                <SendButton
                  label="Send"
                  accent={accent}
                  ready={sendable}
                  sending={sendingAs === "line"}
                  accessibilityHint="Long press for previous commands"
                  accessibilityActions={HISTORY_ACTIONS}
                  onAccessibilityAction={onHistoryAction}
                  onPress={submit}
                  onLongPress={browseHistory}
                />
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Enter"
                  accessibilityHint="Sends Enter to the terminal. Long press for previous commands"
                  accessibilityActions={HISTORY_ACTIONS}
                  onAccessibilityAction={onHistoryAction}
                  disabled={!connected || held}
                  accessibilityState={{ disabled: !connected || held }}
                  onPress={() => {
                    // The second tap of a double-tapped Send, not an Enter for what comes up next.
                    if (Date.now() - clearedAt.current >= DOUBLE_TAP_MS) sendKey("enter");
                  }}
                  onLongPress={browseHistory}
                  style={{
                    width: 44,
                    height: 44,
                    borderRadius: tokens.radius.md,
                    borderWidth: 1.5,
                    borderColor: connected ? accent : tokens.border,
                    backgroundColor: "transparent",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <AppIcon name="return" color={connected ? accent : tokens.textFaint} />
                </Pressable>
              )}
            </View>
          )}
        </View>
      </Bar>
      <Modal
        visible={keysOpen && !hidden}
        animationType="slide"
        supportedOrientations={["portrait", "landscape-left", "landscape-right"]}
        onRequestClose={() => setKeysOpen(false)}
      >
        <SafeAreaProvider>
          <KeyGuideSafeArea>
            <ScrollView
              keyboardShouldPersistTaps="always"
              keyboardDismissMode="none"
              contentContainerStyle={{ padding: 16, gap: 16 }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <Text accessibilityRole="header" style={{ color: tokens.text, fontSize: 20 }}>
                  Terminal keys
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Done"
                  onPress={() => setKeysOpen(false)}
                  style={{ padding: 12, minHeight: 48 }}
                >
                  <Text style={{ color: accent, fontSize: 16 }}>Done</Text>
                </Pressable>
              </View>
              <Text style={{ color: tokens.textMuted, fontSize: 15 }}>
                Keys are sent to this terminal. Your unsent command draft stays on this {DEVICE}.
              </Text>
              <Text style={{ color: tokens.textMuted, fontSize: 15 }}>
                Type in the command bar and press Send to run a line. Tab sends what you typed so
                far and then Tab, so the shell can complete it.
              </Text>
              {agent ? (
                <Text style={{ color: tokens.textMuted, fontSize: 15 }}>
                  With a coding agent the row starts with its keys: Esc interrupts, the arrows and
                  Enter move through its menus, ⇧Tab switches its mode and 1, 2 and 3 pick a
                  numbered choice. Esc and ^C are tinted because they stop what is running.
                </Text>
              ) : null}
              <Text style={{ color: tokens.textMuted, fontSize: 15 }}>
                When the computer reports that a session is waiting for you, the keys row says
                Waiting and starts with Esc, the arrows and Enter, the keys that answer it. The rest
                of the keys stay where they are. Read the question in the terminal above, then
                choose with the arrows and Enter, or type the choice's number or letter.
              </Text>
              <Text style={{ color: tokens.textMuted, fontSize: 15 }}>
                Paste sends what you copied straight to the terminal, as pasting there does. In Chat
                it goes into the message field first, for you to look over and send.
              </Text>
              <Text style={{ color: tokens.textMuted, fontSize: 15 }}>
                Live keys send each key as you type it, for vim, less, top and other full-screen
                programs. They turn on by themselves when the computer reports one, if it can, and
                off when the program ends. Tap the keyboard button in the field to switch yourself;
                your choice holds until the program changes. With a coding agent the button only
                appears while a full-screen program is running.
              </Text>
              <Text style={{ color: tokens.textMuted, fontSize: 15 }}>
                Secret hides what you type for passwords and passphrases. It is sent once with Enter
                and never saved to command history. Shellbell offers it when the terminal asks for a
                password.
              </Text>
              <Text style={{ color: tokens.text, fontSize: 15 }}>{presentation.hostLabel}</Text>
              <Text style={{ color: tokens.textMuted, fontSize: 15 }}>{presentation.guide}</Text>
              {replyChips ? (
                <ReplyChips
                  onText={sendText}
                  onKey={sendKey}
                  enterLabel={presentation.enterLabel}
                  disabled={!connected || submitting}
                />
              ) : null}
              {keys(true)}
            </ScrollView>
          </KeyGuideSafeArea>
        </SafeAreaProvider>
      </Modal>
    </>
  );
}
