import type { DirectRouteStats } from "@shellbell/protocol";
import type { NetworkSnapshot } from "../net/network-monitor";
import type { ComputerConn } from "../store/connections";

export interface TransportPresentation {
  label: string;
  detail: string;
  tone: "direct" | "pending" | "offline";
  busy: boolean;
}

/** The header's connection dot: silent while direct, one short word whenever it is not. */
export interface TransportIndicator {
  tone: "ok" | "degraded" | "offline" | "error";
  word: string | null;
}

export type TransportPauseSource =
  | ComputerConn
  | Pick<ComputerConn, "status" | "transport" | "quiet">;

export type TransportStateSource =
  | ComputerConn
  | (Pick<ComputerConn, "status" | "offlineReason" | "quiet" | "transport"> & {
      readonly sessions: { readonly length: number };
    });

export function transportIndicator(
  connection: TransportStateSource | undefined,
  network: NetworkSnapshot,
): TransportIndicator {
  if (connection?.status === "error") return { tone: "error", word: "Needs attention" };
  const { tone } = transportPresentation(connection, network);
  if (tone === "direct") return { tone: "ok", word: null };
  if (tone === "offline") return { tone: "offline", word: "Offline" };
  return { tone: "degraded", word: "Connecting" };
}

/** Terminal traffic is held back: show the transport's own banner. */
export function transportPaused(connection: TransportPauseSource | undefined): boolean {
  return (
    connection?.status !== "online" ||
    connection.transport?.ready === false ||
    connection.quiet === true
  );
}

function directRetryDetail(failure: string | null): string {
  const reasons: Record<string, string> = {
    "native-create": "WebRTC could not start on this device.",
    "native-closed": "The direct connection closed.",
    certificate: "The direct connection could not be verified.",
    timeout: "The devices could not reach each other directly.",
    "local-description": "The devices could not negotiate a direct connection.",
    "native-description": "The devices could not negotiate a direct connection.",
    "local-candidate": "WebRTC could not prepare a network address.",
  };
  const reason = failure !== null && Object.hasOwn(reasons, failure) ? reasons[failure] : undefined;
  return `Terminal paused. ${reason ? `${reason} ` : ""}Retrying automatically.`;
}

export function transportPresentation(
  connection: TransportStateSource | undefined,
  network: NetworkSnapshot,
): TransportPresentation {
  const base = { tone: "pending" as const, busy: true };
  if (connection?.status === "error")
    return {
      ...base,
      label: "Connection needs attention",
      detail: "Open computer settings to check the connection.",
      tone: "offline",
      busy: false,
    };
  if (network.disconnected)
    return {
      ...base,
      label: "No internet",
      detail: "Terminal paused. Waiting for a network connection.",
      tone: "offline",
      busy: false,
    };
  if (connection?.offlineReason === "computer")
    return {
      ...base,
      label: "Computer offline",
      detail: "Terminal paused. Waiting for your computer.",
      tone: "offline",
      busy: false,
    };
  if (connection?.status === "online" && connection.quiet)
    return {
      ...base,
      label: "Computer not answering",
      detail: "It may be asleep. What you see may be out of date.",
      tone: "offline",
      busy: false,
    };
  const transport = connection?.transport;
  if (connection?.status === "online" && transport?.ready === false)
    return {
      ...base,
      label: "Switching connection",
      detail: "Terminal paused until both devices confirm the connection.",
    };
  if (connection?.status === "online" && transport?.route === "direct")
    return {
      ...base,
      label: "Direct",
      detail: "Terminal traffic goes directly to your computer.",
      tone: "direct",
      busy: false,
    };
  if (connection?.status === "online")
    return { ...base, label: "Connected", detail: "Checking the terminal transport." };
  if (connection?.status === "waiting-direct") {
    const available = base;
    if (transport?.retryPending)
      return {
        ...available,
        label: "Direct connection unavailable",
        detail: directRetryDetail(transport.lastFailure),
      };
    if (transport?.phase === "certificate" || transport?.phase === "noise")
      return {
        ...available,
        label: "Verifying direct connection",
        detail: "Terminal paused while the encrypted connection is verified.",
      };
    if (transport?.phase === "cutover")
      return {
        ...available,
        label: "Switching to direct",
        detail: "Terminal paused until both devices confirm the connection.",
      };
    return {
      ...available,
      label: "Connecting directly",
      detail: "Establishing WebRTC. Terminal paused.",
    };
  }
  if (connection?.status === "auth")
    return {
      ...base,
      label: "Authenticating",
      detail: "Connecting securely to the relay for negotiation.",
    };
  if (connection?.status === "handshake")
    return {
      ...base,
      label: "Securing connection",
      detail: "Confirming your computer before connecting directly.",
    };
  return {
    ...base,
    label: connection?.sessions.length ? "Reconnecting" : "Connecting",
    detail: "Contacting the relay to negotiate a direct connection.",
  };
}

const PATHS: Record<DirectRouteStats["path"], string> = {
  local: "Peer to peer on your network",
  internet: "Peer to peer over the internet",
  turn: "Through a relay server, which can't read it",
};

/**
 * The expanded Direct row's measurements: which way the traffic goes, its round trip, and how
 * long the connection took to set up. Null until WebRTC reports the route.
 */
export function directRouteDetail(
  stats: DirectRouteStats | null,
  setupMs: number | null,
): string | null {
  if (!stats) return null;
  const path =
    stats.path === "turn" && stats.turnTransport
      ? `${PATHS.turn} (${stats.turnTransport.toUpperCase()})`
      : PATHS[stats.path];
  return (
    [
      path,
      stats.rttMs !== undefined ? `${stats.rttMs} ms round trip` : null,
      setupMs !== null ? `set up in ${(setupMs / 1000).toFixed(1)} s` : null,
    ]
      .filter((part) => part !== null)
      // A measurement never splits across lines; the text wraps only between parts.
      .map((part, index) => (index === 0 ? part : part.replaceAll(" ", "\u00a0")))
      .join(" · ")
  );
}
