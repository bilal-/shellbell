import type { SessionInfoLoose } from "@shellbell/protocol";
import { groupLabel, sessionTitle } from "./session-label";

type GroupHeading = ReturnType<typeof groupLabel>;
export type TerminalRow<S> =
  | ({ kind: "header"; key: string } & GroupHeading)
  | { kind: "session"; key: string; s: S };

type Listed = Pick<
  SessionInfoLoose,
  "id" | "backend" | "windowId" | "windowNumber" | "windowLabel" | "shownIn" | "title" | "project"
>;

/** The Terminals list: sessions in the computer's order, under a heading for each window. */
export function terminalRows<S extends Listed>(
  sessions: readonly S[],
  backendName: (backend: string) => string,
): TerminalRow<S>[] {
  const out: TerminalRow<S>[] = [];
  const groupOf = (s: S) => `${s.backend}:${s.windowId}`;
  const sizes = new Map<string, number>();
  for (const s of sessions) sizes.set(groupOf(s), (sizes.get(groupOf(s)) ?? 0) + 1);
  let lastGroup = "";
  for (const s of sessions) {
    const group = groupOf(s);
    if (group !== lastGroup) {
      const label = groupLabel(backendName(s.backend), s);
      // "HERDR · shellbell" above a lone "shellbell" row says nothing the row does not, unless
      // it also says which app shows it.
      if (sizes.get(group) !== 1 || label.name !== sessionTitle(s) || label.shownIn)
        out.push({ kind: "header", key: `h:${group}`, ...label });
      lastGroup = group;
    }
    out.push({ kind: "session", key: s.id, s });
  }
  return out;
}
