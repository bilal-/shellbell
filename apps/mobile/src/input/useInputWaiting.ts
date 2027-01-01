import { useEffect, useState } from "react";
import { useConnectionsStore } from "../store/connections";

/** Input the computer hasn't confirmed after this long is held up, not merely on its way. */
export const INPUT_WAITING_MS = 2000;

/**
 * Whether keys sent to this session are still waiting for the computer. They are kept and arrive
 * in order once the connection moves again, so pressing them again would type them twice.
 */
export function useInputWaiting(fp: string, sessionId: string): boolean {
  // The oldest one only: steady typing always has something on its way.
  const oldest = useConnectionsStore((state) => {
    let at: number | null = null;
    for (const input of Object.values(state.byComputer[fp]?.pendingInputs ?? {}))
      if (input.sessionId === sessionId && (at === null || input.at < at)) at = input.at;
    return at;
  });
  const [late, setLate] = useState<number | null>(null);
  useEffect(() => {
    if (oldest === null) return;
    const timer = setTimeout(() => setLate(oldest), oldest + INPUT_WAITING_MS - Date.now());
    return () => clearTimeout(timer);
  }, [oldest]);
  return oldest !== null && late === oldest;
}
