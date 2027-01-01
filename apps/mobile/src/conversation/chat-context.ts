import { createContext, type ReactNode } from "react";
import { type AgentStyle, agentStyle } from "../agents/registry";
import { tokens } from "../theme/tokens";

/** What every row of a chat shares, given once by the view around the list. */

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
 * The key of the work row the terminal's tail sits under while the agent works. Read by work rows
 * alone, so the list's other rows aren't drawn again when it moves to a new stretch of work.
 */
export const LiveRowContext = createContext<string | undefined>(undefined);
/** A send's receipt and the owner's message it goes under; read by the owner's messages alone. */
export const ReceiptContext = createContext<{ receipt: ReactNode; under: string | null }>({
  receipt: null,
  under: null,
});

/**
 * Whether the agent works now or is idle. A call still without a result runs while it works,
 * and never got one once it is idle; when neither is known, it shows as neither.
 */
export const TurnContext = createContext<{ working: boolean; idle: boolean }>({
  working: false,
  idle: false,
});

/**
 * Replies carry a copy button, for a screen reader or a physical keyboard: neither can long-press.
 * Read once by the view rather than by every row.
 */
export const CopyButtonContext = createContext(false);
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
