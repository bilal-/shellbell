import { useRef } from "react";
import { readRunningTray, type TrayItem } from "./agentStatus";

/**
 * The agent's own tray of running work, read from its screen's rows; null when `rows` is. The
 * list keeps its identity while it reads the same, so Chat doesn't re-render for every terminal
 * frame.
 */
export function useRunningTray(
  kind: string | undefined,
  rows: readonly string[] | null | undefined,
): TrayItem[] | null {
  const memory = useRef<TrayItem[] | null>(null);
  const tray = rows ? readRunningTray(kind, rows) : null;
  if (JSON.stringify(tray) !== JSON.stringify(memory.current)) memory.current = tray;
  return memory.current;
}
