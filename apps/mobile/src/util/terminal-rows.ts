import type { SessionInfoLoose } from "@shellbell/protocol";
import { groupLabel, sessionTitle } from "./session-label";

type GroupHeading = ReturnType<typeof groupLabel>;
export type TerminalRow<S> =
  /** `spoken` is the heading for a screen reader: words, without the capitals. */
  | ({ kind: "header"; key: string; spoken: string } & GroupHeading)
  | { kind: "session"; key: string; s: S };

type Listed = Pick<
  SessionInfoLoose,
  "id" | "backend" | "windowId" | "windowNumber" | "windowLabel" | "shownIn" | "title" | "project"
>;

/**
 * The Terminals list: sessions in the computer's order. A window has its own heading when it holds
 * several sessions or its name or app says more than its one row does. The windows between those
 * share a heading with just the terminal's name, and need none when they are the whole list.
 */
export function terminalRows<S extends Listed>(
  sessions: readonly S[],
  backendName: (backend: string) => string,
): TerminalRow<S>[] {
  const groupOf = (s: S) => `${s.backend}:${s.windowId}`;
  const sizes = new Map<string, number>();
  for (const s of sessions) sizes.set(groupOf(s), (sizes.get(groupOf(s)) ?? 0) + 1);
  const sections: {
    id: string;
    heading: GroupHeading;
    spoken: string;
    shared: boolean;
    sessions: S[];
  }[] = [];
  for (const s of sessions) {
    const label = groupLabel(backendName(s.backend), s);
    const own =
      sizes.get(groupOf(s)) !== 1 ||
      label.shownIn !== undefined ||
      (label.name !== undefined && label.name !== sessionTitle(s));
    const id = own ? `window:${groupOf(s)}` : `shared:${s.backend}`;
    const last = sections.at(-1);
    if (last?.id === id) last.sessions.push(s);
    else
      sections.push({
        id,
        heading: own ? label : { backend: backendName(s.backend).toUpperCase() },
        spoken: (own
          ? [backendName(s.backend), label.name ?? `window ${s.windowNumber}`, label.shownIn]
          : [backendName(s.backend)]
        )
          .filter(Boolean)
          .join(", "),
        shared: !own,
        sessions: [s],
      });
  }
  return sections.flatMap(({ id, heading, spoken, shared, sessions }) => [
    ...(shared && sections.length === 1
      ? []
      : [{ kind: "header" as const, key: `h:${id}:${sessions[0]!.id}`, spoken, ...heading }]),
    ...sessions.map((s) => ({ kind: "session" as const, key: s.id, s })),
  ]);
}
