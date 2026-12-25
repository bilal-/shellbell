import { useEffect, useRef } from "react";
import { announce } from "../ui/announce";
import type { ConversationRow } from "./conversation-rows";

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
  { working, idle }: { working: boolean; idle: boolean },
  name: string,
): void {
  const reply = closingReply(newestFirst);
  const key = reply?.key ?? null;
  const text = reply?.entry.text ?? "";
  /** The turn under way or not yet announced, with the answer that was there before it. */
  const turn = useRef<{ before: string | null } | null>(null);
  useEffect(() => {
    if (working) {
      turn.current ??= { before: key };
      return;
    }
    if (!idle || !turn.current || key === null || key === turn.current.before) return;
    turn.current = null;
    // Markdown's marks are noise when read aloud.
    announce(`${name} replied: ${text.replace(/[*_`#]+/g, "")}`);
  }, [working, idle, key, text, name]);
}
