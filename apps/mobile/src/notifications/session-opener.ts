import type { NavTarget } from "./routing";

export interface SessionOpenerDeps {
  pairedFps(): string[];
  navigate(path: string): void;
  push(path: string): void;
  isSessionCurrent(computerFp: string, sessionId: string): boolean;
  /** Whether the computer has sent its sessions since it last connected. */
  isListed(computerFp: string): boolean;
  /** The computer sent its sessions and the tap's never came; the phone stays on the list. */
  sessionGone?(computerFp: string): void;
  /** Which terminal holds a current session now, when the computer says. */
  sessionInstance?(computerFp: string, sessionId: string): string | undefined;
  /** A tap's terminal has gone and another holds its ID; the phone stays on the session list. */
  terminalReplaced?(computerFp: string): void;
  sessionId(route: string): string;
}

const RETRY_MS = 500;
/** Tries once the computer has sent its sessions, as the newest can come a moment later. */
const ATTEMPTS = 20;
/** How long a slow or lost connection is waited for: after that, an open would surprise. */
const CONNECT_MS = 60_000;

/**
 * Spec 10.8: open the computer immediately, then the session once `sessions` has actually arrived
 * and contains it. A slow connection is waited for. If the list comes without the session (it ended
 * while the phone was away), stay on the sessions list and say so — a push is a hint, never an
 * instruction. A pending session open belongs to the computer screen it opened; leaving that
 * screen retires it, so it never pulls the user back.
 */
export function createSessionOpener(deps: SessionOpenerDeps) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let home: string | null = null;
  /** The pending open's screen has been shown; until then other routes are still the old one. */
  let arrived = false;
  let current: string | null = null;
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    home = null;
    arrived = false;
  };
  return {
    /** Cancellable so a second tap (or an unmount) cannot leave a chain of timers running (C8). */
    cancel,
    open(t: NavTarget): void {
      cancel();
      if (!deps.pairedFps().includes(t.computerFp)) return;
      const computer = `/c/${t.computerFp}`;
      // M3: `navigate` (not `push`) so repeated ring taps on the same computer reuse the existing
      // screen instead of stacking duplicates that each need their own Back.
      deps.navigate(computer);
      const route = t.sessionRoute;
      if (route === null) return;
      const sessionId = deps.sessionId(route);
      home = computer;
      arrived = current === computer;
      let attempts = 0;
      const until = Date.now() + CONNECT_MS;
      const tryOpen = () => {
        timer = null;
        if (!deps.pairedFps().includes(t.computerFp)) return cancel();
        // tmux numbers panes afresh after its server restarts: the same ID from another server
        // is another pane. A notification that names its server opens only that server's pane;
        // a list that doesn't say which server holds it yet is waited for, like a missing one.
        // A notification that names no server (the relay's plain one) can't tell its pane from
        // a newer one with the same ID, so a pane on a named server stays on the list.
        const now = deps.isSessionCurrent(t.computerFp, sessionId)
          ? (deps.sessionInstance?.(t.computerFp, sessionId) ?? null)
          : undefined;
        if (now !== undefined && now !== null && !t.instance) {
          home = null;
          return;
        }
        if (now !== undefined && t.instance && now !== null && now !== t.instance) {
          home = null;
          deps.terminalReplaced?.(t.computerFp);
          return;
        }
        if (now !== undefined && (!t.instance || now === t.instance)) {
          home = null;
          deps.push(`${computer}/s/${route}`);
          return;
        }
        const listed = deps.isListed(t.computerFp);
        // A connection lost meanwhile sends a new list, which gets its own tries.
        attempts = listed ? attempts + 1 : 0;
        if (listed ? attempts < ATTEMPTS : Date.now() < until) {
          timer = setTimeout(tryOpen, RETRY_MS);
          return;
        }
        home = null;
        // Listed but on a server the computer never named, it may still be the one.
        if (listed && now === undefined) deps.sessionGone?.(t.computerFp);
      };
      tryOpen();
    },
    /** Call whenever the visible route changes. */
    routeChanged(pathname: string): void {
      current = pathname;
      if (home === null) return;
      if (pathname === home) arrived = true;
      else if (arrived) cancel();
    },
  };
}
