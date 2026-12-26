import { useConnectionsStore } from "../store/connections";
import { useNetworkStore } from "../store/network";
import { transportPaused } from "../util/transport-state";
import { useLasting } from "./useLasting";

/**
 * Whether the screen should say that this computer's terminals are paused: once it has lasted, or
 * at once when waiting won't help. Whether input can be sent is `transportPaused`, without a wait.
 */
export function usePauseShown(fp: string): boolean {
  const paused = useConnectionsStore((s) => transportPaused(s.byComputer[fp]));
  const failed = useConnectionsStore((s) => s.byComputer[fp]?.status === "error");
  const disconnected = useNetworkStore((s) => s.snapshot.disconnected);
  const lasts = useLasting(paused);
  return paused && (lasts || failed || disconnected);
}
