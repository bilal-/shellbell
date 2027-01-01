import Storage from "expo-sqlite/kv-store";
import { create } from "zustand";

export interface Computer {
  fp: string;
  name: string;
  accent: string;
  relayUrl: string;
  pairedAt: string;
  pairingId?: string;
  lastSeenAt: string | null;
  pushEnabled: boolean;
  /** Durable unpair tombstone: never reconnect until cleanup finishes and removes the record. */
  removing?: boolean;
}

const KEY = "shellbell.computers.v1";
const UI_KEY = "shellbell.ui.v1";

interface ComputersState {
  computers: Computer[];
  hydrated: boolean;
  hydrate: () => void;
  /** The saved list for certain: read again if the last read failed, and thrown if it still does. */
  known: () => Computer[];
  add: (c: Computer) => void;
  remove: (fp: string) => void;
  update: (fp: string, patch: Partial<Computer>) => void;
}

function persist(list: Computer[]) {
  Storage.setItemSync(KEY, JSON.stringify(list));
}

/** The saved list; one that isn't a list is none. Throws while storage can't be read. */
function saved(): Computer[] {
  const raw = Storage.getItemSync(KEY);
  if (!raw) return [];
  try {
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) ? (list as Computer[]) : [];
  } catch {
    return [];
  }
}
/** The last read failed: what is shown isn't what is saved, and must not be written over it. */
let unread = false;

export const useComputersStore = create<ComputersState>((set, get) => ({
  computers: [],
  hydrated: false,
  hydrate: () => {
    // Storage that can't be read just now shows as no computers, so the app still opens. The
    // saved ones are still there: they are read again before anything is written.
    try {
      set({ computers: saved(), hydrated: true });
      unread = false;
    } catch {
      set({ computers: [], hydrated: true });
      unread = true;
    }
  },
  known: () => {
    if (unread) get().hydrate();
    if (unread) throw new Error("Saved computers can't be read right now. Try again.");
    return get().computers;
  },
  add: (c) => {
    const saved = get().known();
    if (saved.some((existing) => existing.fp === c.fp && existing.removing))
      throw new Error("Finish unpairing before replacing this computer");
    const list = [...get().computers.filter((x) => x.fp !== c.fp), c];
    persist(list);
    set({ computers: list });
  },
  remove: (fp) => {
    if (unread) return;
    const list = get().computers.filter((x) => x.fp !== fp);
    persist(list);
    set({ computers: list });
  },
  update: (fp, patch) => {
    if (unread) return;
    const list = get().computers.map((x) => (x.fp === fp ? { ...x, ...patch } : x));
    persist(list);
    set({ computers: list });
  },
}));

export type SessionListView = "agents" | "terminals" | "apps";

interface UiPersisted {
  fontSize: number;
  fitWidth: boolean;
  /** Each computer's last chosen list, by fingerprint. */
  sessionViews: Record<string, SessionListView>;
  /** Whether the session list shows beside a session on a wide screen; null follows the width. */
  sidebar: boolean | null;
}

interface UiState extends UiPersisted {
  hydrated: boolean;
  hydrate: () => void;
  /** `persist: false` (the pinch gesture's `onUpdate`, review I5) updates state only; the
   *  caller must follow up with `commitFontSize()` once the gesture ends. */
  setFontSize: (n: number, opts?: { persist?: boolean }) => void;
  /** Writes the current font size to storage. Debounced-in-effect by the pinch's `onEnd` (a
   *  gesture only ends once), and called unconditionally by the settings stepper. */
  commitFontSize: () => void;
  setFitWidth: (b: boolean) => void;
  setSidebar: (shown: boolean) => void;
  setSessionView: (fp: string, view: SessionListView) => void;
}

function persistUi(s: UiPersisted) {
  Storage.setItemSync(
    UI_KEY,
    JSON.stringify({
      fontSize: s.fontSize,
      fitWidth: s.fitWidth,
      sessionViews: s.sessionViews,
      sidebar: s.sidebar,
    }),
  );
}

export const MIN_FONT_SIZE = 5;
export const MAX_FONT_SIZE = 24;
const UI_DEFAULTS: UiPersisted = { fontSize: 12, fitWidth: false, sessionViews: {}, sidebar: null };

export const useUiStore = create<UiState>((set, get) => ({
  ...UI_DEFAULTS,
  // M13: reading SQLite at module evaluation opened it synchronously during cold start, before
  // the splash screen even hid. `hydrate()` is called from the root layout's mount effect
  // instead, alongside the computers store's own `hydrate()`.
  hydrated: false,
  hydrate: () => {
    const raw = Storage.getItemSync(UI_KEY);
    const init = raw ? (JSON.parse(raw) as Partial<UiPersisted>) : {};
    set({
      fontSize: init.fontSize ?? UI_DEFAULTS.fontSize,
      fitWidth: init.fitWidth ?? UI_DEFAULTS.fitWidth,
      sessionViews:
        init.sessionViews && typeof init.sessionViews === "object"
          ? Object.fromEntries(
              Object.entries(init.sessionViews).filter(
                ([, view]) => view === "agents" || view === "terminals" || view === "apps",
              ),
            )
          : {},
      sidebar: typeof init.sidebar === "boolean" ? init.sidebar : null,
      hydrated: true,
    });
  },
  setFontSize: (n, opts) => {
    set({ fontSize: Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, n)) });
    if (opts?.persist !== false) persistUi(get());
  },
  commitFontSize: () => persistUi(get()),
  setFitWidth: (b) => {
    set({ fitWidth: b });
    persistUi(get());
  },
  setSidebar: (sidebar) => {
    set({ sidebar });
    persistUi(get());
  },
  setSessionView: (fp, view) => {
    set({ sessionViews: { ...get().sessionViews, [fp]: view } });
    persistUi(get());
  },
}));
