import { useEffect, useRef } from "react";
import { announce } from "../ui/announce";
import type { ConversationRow } from "./conversation-rows";

type Answer = { readonly key: string | null; readonly text: string };

/** The reply that closes the newest turn; null while work or the owner's message is newer. */
function closingReply(newestFirst: readonly ConversationRow[]) {
  const row = newestFirst.find((each) => each.kind !== "notice" && each.kind !== "checklist");
  return row?.kind === "assistant" ? row : null;
}

/**
 * Tells a screen reader what the agent answered, once per turn and only when it is over: a
 * streaming reply would otherwise talk over everything. Its record can arrive after the screen
 * says the agent is idle, so an answer from before the turn is never taken for the new one.
 */
export function useReplyAnnouncement(
  newestFirst: readonly ConversationRow[],
  { working, idle, away }: { working: boolean; idle: boolean; away: boolean },
  name: string,
): void {
  const reply = closingReply(newestFirst);
  const key = reply?.key ?? null;
  const text = reply?.entry.text ?? "";
  /** The answer last there while the agent was at rest; null when it was at work from the start. */
  const atRest = useRef<Answer | null>(null);
  /** The turn under way or not yet announced, with the answer that was there before it. */
  const turn = useRef<{ before: Answer } | null>(null);
  useEffect(() => {
    if (working) {
      // Opened in the middle of a turn, only an answer that still changes is known to be its own.
      turn.current ??= { before: atRest.current ?? { key, text } };
      return;
    }
    if (!idle) return;
    if (turn.current) {
      const { before } = turn.current;
      if (key === null || (key === before.key && text === before.text)) return;
      turn.current = null;
      // Markdown's marks are noise when read aloud.
      const words = text.replace(/[*_`#]+/g, "").trim();
      // Read out whole, it would talk over what the owner has scrolled up to read.
      if (words) announce(away ? `${name} replied, further down` : `${name} replied: ${words}`);
    }
    atRest.current = { key, text };
  }, [working, idle, away, key, text, name]);
}
