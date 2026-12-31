import { useWindowDimensions } from "react-native";
import { useUiStore } from "../store/computers";

/** The session list beside an open session, on a tablet or an unfolded phone, at ordinary text. */
const SIDEBAR_WIDTH = 320;
/** Large text widens the list only while the session keeps this much of the window. */
const SIDEBAR_MAX_SHARE = 0.4;
/** Below this the two do not fit; a phone on its side is wide enough but too short. */
export const SPLIT_MIN_WIDTH = 640;
export const SPLIT_MIN_HEIGHT = 500;
/** From this width the list shows unless the owner hid it; narrower, only when asked for. */
export const SPLIT_AUTO_WIDTH = 800;

export interface SplitView {
  /** The window has room for both, so the session offers to show or hide the list. */
  available: boolean;
  /** The list is beside the session now. */
  split: boolean;
}

/** `chosen` is the owner's own pick, or null when they have made none. */
export function splitView(
  window: { width: number; height: number },
  chosen: boolean | null,
): SplitView {
  const available = window.width >= SPLIT_MIN_WIDTH && window.height >= SPLIT_MIN_HEIGHT;
  return { available, split: available && (chosen ?? window.width >= SPLIT_AUTO_WIDTH) };
}

/**
 * What the pane beside the list says with no session open: to choose one, when the list's tab
 * has any (`sessions` counts those rows).
 * The list keeps its rows while the connection is away, so the words stay then too. With none to
 * choose, or an error in the list's place, the list says what is wrong and this pane says nothing
 * against it.
 */
export function emptyPaneText(
  conn: { status: string; sessions: number } | undefined,
): string | null {
  return conn && conn.status !== "error" && conn.sessions > 0
    ? "Choose a session to open it."
    : null;
}

export function sidebarWidth(window: { width: number; fontScale: number }): number {
  const wanted = Math.min(SIDEBAR_WIDTH * window.fontScale, window.width * SIDEBAR_MAX_SHARE);
  return Math.round(Math.max(SIDEBAR_WIDTH, wanted));
}

export function useSplitView(): SplitView & {
  toggle: () => void;
  sidebar: number;
  /** The part of the window an open session has to itself. */
  detail: { width: number; height: number };
} {
  const window = useWindowDimensions();
  const chosen = useUiStore((s) => s.sidebar);
  const { available, split } = splitView(window, chosen);
  const sidebar = sidebarWidth(window);
  return {
    available,
    split,
    sidebar,
    toggle: () => useUiStore.getState().setSidebar(!split),
    detail: { width: window.width - (split ? sidebar : 0), height: window.height },
  };
}
