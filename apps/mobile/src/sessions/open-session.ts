import type { useRouter } from "expo-router";
import { sidFromRoute, sidToRoute } from "../util/routes";

type Router = Pick<ReturnType<typeof useRouter>, "push" | "dismissTo">;

/** The session a path shows, when it is one of this computer's. */
export function sessionInPath(pathname: string, fp: string): string | null {
  const [, c, computer, s, route] = pathname.split("/");
  if (c !== "c" || computer !== fp || s !== "s" || !route) return null;
  try {
    return sidFromRoute(route);
  } catch {
    return null;
  }
}

/**
 * Opens a session beside the list. One is open at a time: switching reuses the session screen
 * already in the stack, so visited sessions, each with a terminal of its own, never pile up.
 */
export function openBesideList(
  router: Router,
  pathname: string,
  fp: string,
  sessionId: string,
): void {
  const path = `/c/${fp}/s/${sidToRoute(sessionId)}` as const;
  if (pathname === path) return;
  if (pathname === `/c/${fp}`) router.push(path);
  else router.dismissTo(path);
}
