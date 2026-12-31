import { useCallback, useState } from "react";

/**
 * Whether a session's terminal is kept: from when it is first looked at, and on while something
 * else covers it, so going back and forth is instant. A session that is never looked at as a
 * terminal never has one, and each session starts its own.
 */
export function useTerminalStart(
  sessionId: string,
  /** The terminal is what shows now. */
  looked: boolean,
): {
  kept: boolean;
  /** Lets go of a terminal that isn't looked at, as when the system has stopped it. */
  letGo: () => void;
} {
  // Named for its session: one left for another and come back to starts over, as its terminal
  // was let go of on the way.
  const [started, setStarted] = useState<{ sessionId: string; kept: boolean }>({
    sessionId,
    kept: looked,
  });
  const mine = started.sessionId === sessionId;
  if (!mine || (looked && !started.kept)) setStarted({ sessionId, kept: looked });
  const letGo = useCallback(() => setStarted((now) => ({ ...now, kept: false })), []);
  return { kept: looked || (mine && started.kept), letGo };
}
