import type { SessionListView } from "../store/computers";

/** How many of each thing a computer has to show: what decides the list's tab. */
export interface ListCounts {
  sessions: number;
  agents: number;
  apps: number;
  /**
   * The computer is connected and its list of sessions is still on its way: none yet is not
   * none at all.
   */
  listing?: boolean;
}

/**
 * The tab a computer's list shows: the owner's choice, else Agents when any run, else Terminals,
 * else Apps for a computer known to have nothing but apps. A saved Apps choice may outlive its
 * registration or this phone's support.
 */
export function listView(chosen: SessionListView | undefined, counts: ListCounts): SessionListView {
  const fallback = counts.agents ? "agents" : "terminals";
  if (chosen === "apps" && !counts.apps) return fallback;
  return chosen ?? (!counts.sessions && counts.apps && !counts.listing ? "apps" : fallback);
}

/** The session rows that tab has to open. Apps open elsewhere. */
export function rowsToChoose(view: SessionListView, counts: ListCounts): number {
  if (view === "agents") return counts.agents;
  return view === "terminals" ? counts.sessions : 0;
}
