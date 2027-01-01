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
  /** Something has taken the terminal down: it isn't started again until it is looked at. */
  down = false,
): {
  kept: boolean;
  /** Lets go of a terminal that isn't looked at, as when the system has stopped it. */
  letGo: () => void;
} {
  // Named for its session: one left for another and come back to starts over, as its terminal
  // was let go of on the way.
  const [started, setStarted] = useState({ sessionId, kept: looked });
  const kept = looked || (started.sessionId === sessionId && started.kept && !down);
  if (started.sessionId !== sessionId || started.kept !== kept) setStarted({ sessionId, kept });
  const letGo = useCallback(() => setStarted((now) => ({ ...now, kept: false })), []);
  return { kept, letGo };
}
