import type { PromptScreen } from "@shellbell/protocol";
import { useEffect, useState } from "react";
import { connectionManager } from "../net/manager";

/** Between an answer and asking again, as the question can change before the terminal is drawn. */
const ASK_AGAIN_MS = 1500;

/**
 * A waiting agent's screen as the computer reads it, while `wanted`: the phone's own terminal
 * takes seconds to start behind Chat, and a question shouldn't wait for it. Null until it comes,
 * and when no whole question is on the screen. An answer is safe either way: the computer types it only
 * while that very question is still there.
 */
export function useAskedScreen(fp: string, sessionId: string, wanted: boolean) {
  const [screen, setScreen] = useState<PromptScreen | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      try {
        const reply = await connectionManager.get(fp)?.readQuestion(sessionId);
        if (!over && reply) setScreen(reply.screen);
      } catch {
        // Not asked, or no reply in time: the next try or the phone's own terminal shows it.
      }
      if (!over) timer = setTimeout(ask, ASK_AGAIN_MS);
    };
    void ask();
    return () => {
      over = true;
      clearTimeout(timer);
      setScreen(null);
    };
  }, [fp, sessionId, wanted]);
  return wanted ? screen : null;
}
