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
 * Undefined until the computer says; null once it says that no whole question is there, or the
 * agent stopped waiting. An answer is safe either way: the computer types it only while that
 * very question is still on its screen.
 */
export function useAskedScreen(fp: string, sessionId: string, needed: boolean, waiting: boolean) {
  const [screen, setScreen] = useState<PromptScreen | null | undefined>(undefined);
  const asking = needed && waiting;
  useEffect(() => {
    if (!asking) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      try {
        const reply = await connectionManager.get(fp)?.readQuestion(sessionId);
        if (!over && reply)
          setScreen(reply.screen && textScreen(reply.screen.rows, reply.screen.cursorY));
      } catch {
        // Not asked, or no reply in time: the next try or the phone's own terminal shows it.
      }
      if (!over) timer = setTimeout(ask, ASK_AGAIN_MS);
    };
    setScreen(undefined);
    void ask();
    return () => {
      over = true;
      clearTimeout(timer);
      // What it said last is over with the wait; that it had said something still counts.
      setScreen((said) => (said === undefined ? undefined : null));
    };
  }, [fp, sessionId, asking]);
  useEffect(() => {
    if (needed) return () => setScreen(undefined);
  }, [needed]);
  if (!needed) return undefined;
  return waiting || screen === undefined ? screen : null;
}
