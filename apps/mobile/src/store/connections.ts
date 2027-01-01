import type {
  InnerMessageLooseOf,
  ScreenSnapshot,
  SessionInfoLoose,
  V2TransportState,
} from "@shellbell/protocol";
import { create } from "zustand";
import type { MobileConversationSnapshot } from "../net/mobile-conversation";
import type { MobileStreamSnapshot } from "../net/mobile-screen-stream";

export type Status =
  | "idle"
  | "connecting"
  | "auth"
  | "handshake"
  | "waiting-direct"
  | "online"
  | "offline"
  | "error";

/** Terminal error states: no reconnect will help until the user acts. */
export type ErrorKind =
  | "unpaired"
  | "re-pair"
  | "superseded"
  | "rejected"
  | "relay"
  | "upgrade-required"
  | "storage";

export type SessionEvent = InnerMessageLooseOf<"event">;

export interface ComputerConn {
  pageIcons?: Record<string, string>;
  status: Status;
  agentOnline: boolean;
  transport?: V2TransportState;
  /** The computer stopped answering while its route still looks open, say because it slept. */
  quiet?: boolean;
  offlineReason?: "computer" | "relay" | "network";
  error?: ErrorKind;
  hello?: InnerMessageLooseOf<"hello">;
  sessions: SessionInfoLoose[];
  /** The computer has sent a list: until then, no sessions means not known yet, not none. */
  sessionsListed?: true;
  /**
   * False when the computer's last list had to leave sessions or agents out to fit one message;
   * a session missing from it may still exist. Null for older computers, which don't say and
   * don't report whether an agent's state is its own.
   */
  sessionsComplete: boolean | null;
  boundedView?: {
    sessionId: string;
    snapshot: MobileStreamSnapshot;
    /** Display-only last complete viewport; never passed to MobileScreenStream. */
    fallbackScreen?: Readonly<ScreenSnapshot>;
    /** The stream closed transiently and an automatic resubscription is pending. */
    retrying?: boolean;
  };
  conversationView?: {
    sessionId: string;
    subscriptionId: string;
    snapshot: Readonly<MobileConversationSnapshot>;
  };
  events: Record<string, SessionEvent[]>;
  unread: Record<string, number>;
  pendingInputs: Record<string, { at: number; sessionId: string }>;
  history: string[];
  toast?: string;
  /** The session `toast` is about, which a tap on it opens; only while that text still shows. */
  toastSession?: { text: string; sessionId: string; instance?: string };
}

const empty = (): ComputerConn => ({
  status: "idle",
  agentOnline: false,
  sessions: [],
  sessionsComplete: null,
  events: {},
  unread: {},
  pendingInputs: {},
  history: [],
});

interface ConnectionsState {
  byComputer: Record<string, ComputerConn>;
  read: (fp: string) => ComputerConn;
  patch: (fp: string, fn: (c: ComputerConn) => Partial<ComputerConn>) => void;
  /** Drops everything kept for an unpaired computer, its command history included. */
  forget: (fp: string) => void;
}

export const useConnectionsStore = create<ConnectionsState>((set, get) => ({
  byComputer: {},
  read: (fp) => get().byComputer[fp] ?? empty(),
  patch: (fp, fn) => {
    const cur = get().byComputer[fp] ?? empty();
    set({ byComputer: { ...get().byComputer, [fp]: { ...cur, ...fn(cur) } } });
  },
  forget: (fp) => {
    const { [fp]: _forgotten, ...rest } = get().byComputer;
    set({ byComputer: rest });
  },
}));

export function pendingInputHooks(fp: string, sessionId: string) {
  return {
    track: (id: string) =>
      useConnectionsStore.getState().patch(fp, (state) => ({
        pendingInputs: { ...state.pendingInputs, [id]: { at: Date.now(), sessionId } },
      })),
    untrack: (id: string, toast?: string) =>
      useConnectionsStore.getState().patch(fp, (state) => ({
        pendingInputs: Object.fromEntries(
          Object.entries(state.pendingInputs).filter(([key]) => key !== id),
        ),
        ...(toast ? { toast } : {}),
      })),
  };
}
