import { create } from "zustand";
import type { ListedSession } from "./chosen-modes";

/** Far more half-written messages than anyone leaves; the oldest go first past it. */
export const DRAFTS_MAX = 50;

export interface Draft {
  readonly text: string;
  /** The request that sent exactly this text, while nobody knows whether it arrived. */
  readonly sentAs?: string;
}

/**
 * What was typed for each session and not sent, so a look at another session doesn't lose it. In
 * memory only: a draft may hold anything, and it goes with the app. Secret input is never here.
 */
interface DraftsState {
  entries: Readonly<Record<string, Draft>>;
  keep: (fp: string, sessionId: string, draft: Draft) => void;
  /** The computer answered request `reqId`: a draft it took goes, a refused one is just a draft. */
  settle: (fp: string, sessionId: string, reqId: string, accepted: boolean) => void;
  /** Forget drafts for sessions missing from a computer's complete session list. */
  pruneSessions: (fp: string, sessions: readonly ListedSession[]) => void;
  forgetComputer: (fp: string) => void;
}

export const draftKey = (fp: string, sessionId: string) => JSON.stringify([fp, sessionId]);
const computerOf = (key: string) => (JSON.parse(key) as [string, string])[0];

export const useDrafts = create<DraftsState>((set, get) => {
  const filter = (keep: (key: string) => boolean) => {
    const all = Object.entries(get().entries);
    const kept = all.filter(([key]) => keep(key));
    if (kept.length !== all.length) set({ entries: Object.fromEntries(kept) });
  };
  return {
    entries: {},
    keep: (fp, sessionId, draft) => {
      const key = draftKey(fp, sessionId);
      const { [key]: before, ...rest } = get().entries;
      if ((before?.text ?? "") === draft.text && before?.sentAs === draft.sentAs) return;
      // The newest goes last, so the oldest are dropped first.
      const kept = Object.entries(rest).slice(-(DRAFTS_MAX - 1));
      set({ entries: { ...Object.fromEntries(kept), ...(draft.text && { [key]: draft }) } });
    },
    settle: (fp, sessionId, reqId, accepted) => {
      const draft = get().entries[draftKey(fp, sessionId)];
      if (draft?.sentAs === reqId) get().keep(fp, sessionId, { text: accepted ? "" : draft.text });
    },
    pruneSessions: (fp, sessions) => {
      const listed = new Set(sessions.map((s) => draftKey(fp, s.id)));
      filter((key) => computerOf(key) !== fp || listed.has(key));
    },
    forgetComputer: (fp) => filter((key) => computerOf(key) !== fp),
  };
});
