import type { useRouter } from "expo-router";
import type { FileTarget } from "../conversation/links";
import { sidToRoute } from "../util/routes";

/** Opens a file on the computer in the viewer, over whatever screen named it. */
export function openFile(
  router: Pick<ReturnType<typeof useRouter>, "push">,
  fp: string,
  sessionId: string,
  target: FileTarget,
): void {
  router.push({
    pathname: "/c/[fp]/file",
    params: {
      fp,
      // Encoded: the router decodes `%` in params, and tmux ids such as `%12` hold one.
      sid: sidToRoute(sessionId),
      path: sidToRoute(target.path),
      ...(target.line !== undefined && { line: String(target.line) }),
    },
  });
}
