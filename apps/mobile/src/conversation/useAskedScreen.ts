import { type PromptScreen, textScreen } from "@shellbell/protocol";
import { useEffect, useState } from "react";
import { connectionManager } from "../net/manager";

/** Between an answer and asking again, as the question can change before the terminal is drawn. */
const ASK_AGAIN_MS = 1500;

/**
 * A waiting agent's screen as the computer reads it: the phone's own terminal takes seconds to
 * start behind Chat, and a question shouldn't wait for it. Used while `needed`, and asked for
 * while the agent is also `waiting`.
 *
 * `screen` is undefined until the computer says; null once it says that no whole question is
 * there, or the agent stopped waiting. An answer is safe either way: the computer types it only
 * while that very question is still on its screen. `idle` is the computer having read its
 * screen and found the agent waiting for nothing; a question too long to send isn't that.
 */
export function useAskedScreen(
  fp: string,
  sessionId: string,
  needed: boolean,
  waiting: boolean,
): { screen: PromptScreen | null | undefined; idle: boolean } {
  const [screen, setScreen] = useState<PromptScreen | null | undefined>(undefined);
  const [idle, setIdle] = useState(false);
  const asking = needed && waiting;
  useEffect(() => {
    if (!asking) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      try {
        const reply = await connectionManager.get(fp)?.readQuestion(sessionId);
        // A screen the computer couldn't read in time says nothing either way.
        if (!over && reply && (reply.screen !== null || reply.waiting !== undefined)) {
          setScreen(reply.screen && textScreen(reply.screen.rows, reply.screen.cursorY));
          setIdle(reply.waiting === false);
        }
      } catch {
        // Not asked, or no reply in time: the next try or the phone's own terminal shows it.
      }
      if (!over) timer = setTimeout(ask, ASK_AGAIN_MS);
    };
    setScreen(undefined);
    setIdle(false);
    void ask();
    return () => {
      over = true;
      clearTimeout(timer);
      // What it said last is over with the wait; that it had said something still counts.
      setScreen((said) => (said === undefined ? undefined : null));
      setIdle(false);
    };
  }, [fp, sessionId, asking]);
  useEffect(() => {
    if (needed) return () => setScreen(undefined);
  }, [needed]);
  if (!needed) return { screen: undefined, idle: false };
  return { screen: waiting || screen === undefined ? screen : null, idle: waiting && idle };
}
