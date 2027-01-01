import { describe, expect, it } from "vitest";
import {
  evictUnpairedComputers,
  lookupSessionTitle,
  saveSessionTitles,
  type TitleStorage,
} from "../src/notifications/sessionTitles";

function memory(): TitleStorage {
  const m = new Map<string, string>();
  return {
    getItemSync: (k) => m.get(k) ?? null,
    setItemSync: (k, v) => void m.set(k, v),
  };
}
const s = (id: string, title: string, backend = "tmux") => ({ id, title, backend });

describe("session title persistence", () => {
  it("does not rewrite unchanged notification labels for activity-only session updates", () => {
    const st = memory();
    let writes = 0;
    const storage = {
      getItemSync: st.getItemSync,
      setItemSync: (key: string, value: string) => {
        writes++;
        st.setItemSync(key, value);
      },
    };
    saveSessionTitles("fp1", [s("s1", "one"), s("s2", "two")], storage);
    // Reordering/state changes do not change the persistent title lookup.
    saveSessionTitles("fp1", [s("s2", "two"), s("s1", "one")], storage);
    expect(writes).toBe(1);
    saveSessionTitles("fp1", [s("s1", "renamed")], storage);
    expect(writes).toBe(2);
    expect(lookupSessionTitle("fp1", "s1", storage)?.title).toBe("renamed");
    expect(lookupSessionTitle("fp1", "s2", storage)).toBeUndefined();
  });
  it("round-trips a title so a backgrounded app can name the session", () => {
    const st = memory();
    saveSessionTitles("fp1", [s("s1", "claude-code", "herdr")], st);
    expect(lookupSessionTitle("fp1", "s1", st)).toEqual({ title: "claude-code", backend: "herdr" });
  });

  it("never persists the live project or agent task text", () => {
    const st = memory();
    let stored = "";
    saveSessionTitles(
      "fp1",
      [
        {
          ...s("s1", "claude", "herdr"),
          project: "secret-project",
          agent: { kind: "claude", task: "Private task text" },
        } as ReturnType<typeof s>,
      ],
      {
        getItemSync: st.getItemSync,
        setItemSync: (key, value) => {
          stored += value;
          st.setItemSync(key, value);
        },
      },
    );
    expect(lookupSessionTitle("fp1", "s1", st)).toEqual({ title: "claude", backend: "herdr" });
    expect(stored).not.toContain("Private task text");
    expect(stored).not.toContain("secret-project");
  });

  it("returns undefined for an unseen session", () => {
    expect(lookupSessionTitle("fp1", "nope", memory())).toBeUndefined();
  });

  it("keeps computers separate", () => {
    const st = memory();
    saveSessionTitles("fp1", [s("s1", "one")], st);
    saveSessionTitles("fp2", [s("s1", "two")], st);
    expect(lookupSessionTitle("fp1", "s1", st)?.title).toBe("one");
    expect(lookupSessionTitle("fp2", "s1", st)?.title).toBe("two");
  });

  it("evicts sessions absent from the latest list", () => {
    const st = memory();
    saveSessionTitles("fp1", [s("s1", "one"), s("s2", "two")], st);
    saveSessionTitles("fp1", [s("s1", "one")], st);
    expect(lookupSessionTitle("fp1", "s2", st)).toBeUndefined();
  });

  it("survives corrupt stored JSON instead of throwing", () => {
    const st = memory();
    st.setItemSync("shellbell.sessionTitles", "{not json");
    expect(lookupSessionTitle("fp1", "s1", st)).toBeUndefined();
    saveSessionTitles("fp1", [s("s1", "ok")], st);
    expect(lookupSessionTitle("fp1", "s1", st)?.title).toBe("ok");
  });

  /**
   * Spec §5: "cap total entries per computer" — defense in depth even though the protocol already
   * bounds a single `sessions` message to 500 (`packages/protocol/src/inner.ts:95`); this cap must
   * hold regardless of what produced the list (review Minor).
   */
  it("caps entries per computer instead of storing an unbounded list", () => {
    const st = memory();
    const many = Array.from({ length: 600 }, (_, i) => s(`s${i}`, `title${i}`));
    saveSessionTitles("fp1", many, st);
    expect(lookupSessionTitle("fp1", "s0", st)?.title).toBe("title0");
    expect(lookupSessionTitle("fp1", "s599", st)).toBeUndefined();
  });

  it("keeps the parsed book in memory instead of re-reading storage on every sessions message", () => {
    const backing = new Map<string, string>();
    let reads = 0;
    let writes = 0;
    const storage: TitleStorage = {
      getItemSync: (k) => {
        reads++;
        return backing.get(k) ?? null;
      },
      setItemSync: (k, v) => {
        writes++;
        backing.set(k, v);
      },
    };
    saveSessionTitles("fp1", [s("s1", "claude", "herdr")], storage);
    expect(reads).toBe(1);
    expect(writes).toBe(1);
    for (let i = 0; i < 50; i++) {
      saveSessionTitles("fp1", [s("s1", "claude", "herdr")], storage);
      expect(lookupSessionTitle("fp1", "s1", storage)?.title).toBe("claude");
    }
    expect(reads).toBe(1);
    expect(writes).toBe(1);
  });

  it("ignores agent spinner-only title changes while keeping on-disk titles accurate for background pushes", () => {
    const backing = new Map<string, string>();
    let reads = 0;
    let writes = 0;
    const foreground: TitleStorage = {
      getItemSync: (k) => {
        reads++;
        return backing.get(k) ?? null;
      },
      setItemSync: (k, v) => {
        writes++;
        backing.set(k, v);
      },
    };
    // Simulates a cold background push task reading the persisted SQLite kv-store fresh from disk.
    const coldBackgroundReader = (): TitleStorage => ({
      getItemSync: (k) => backing.get(k) ?? null,
      setItemSync: (k, v) => void backing.set(k, v),
    });

    const frames = [
      "⠋ Fix login | shellbell",
      "⠙ Fix login | shellbell",
      "⠹ Fix login | shellbell",
      "⠸ Fix login | shellbell",
      "✳ Fix login | shellbell",
      "✶ Fix login | shellbell",
      "✻ Fix login | shellbell",
      "✽ Fix login | shellbell",
      "✢ Fix login | shellbell",
      "· Fix login | shellbell",
      "* Fix login | shellbell",
      "◐ Fix login | shellbell",
      "◓ Fix login | shellbell",
      "◑ Fix login | shellbell",
      "◒ Fix login | shellbell",
      "● ⠋ Fix login | shellbell",
      "Fix login | shellbell ⠋",
      "Fix login | shellbell",
    ];
    const codexFrames = [
      "[ ⠋ ] Action Required | Review PR | shellbell",
      "[ ⠙ ] Action Required | Review PR | shellbell",
      "[ ! ] Action Required | Review PR | shellbell",
      "[ . ] Action Required | Review PR | shellbell",
      "⠋ [ ! ] Action Required | Review PR | shellbell",
      "● [ ⠹ ] Action Required | Review PR | shellbell",
    ];

    // First sighting writes both sessions immediately to disk.
    saveSessionTitles(
      "fp1",
      [s("s1", frames[0]!, "herdr"), s("s2", codexFrames[0]!, "tmux")],
      foreground,
    );
    expect(reads).toBe(1);
    expect(writes).toBe(1);
    expect(lookupSessionTitle("fp1", "s1", coldBackgroundReader())).toEqual({
      title: "Fix login | shellbell",
      backend: "herdr",
    });
    expect(lookupSessionTitle("fp1", "s2", coldBackgroundReader())).toEqual({
      title: "Action Required | Review PR | shellbell",
      backend: "tmux",
    });

    // 50 spinner-only updates do 0 reads and 0 writes.
    for (let i = 0; i < 50; i++) {
      saveSessionTitles(
        "fp1",
        [
          s("s1", frames[i % frames.length]!, "herdr"),
          s("s2", codexFrames[i % codexFrames.length]!, "tmux"),
        ],
        foreground,
      );
    }
    expect(reads).toBe(1);
    expect(writes).toBe(1);

    // A new session arriving alongside spinning sessions is written to disk at once.
    saveSessionTitles(
      "fp1",
      [
        s("s1", "⠦ Fix login | shellbell", "herdr"),
        s("s2", "[ . ] Action Required | Review PR | shellbell", "tmux"),
        s("s3", "✻ Deploy check", "iterm2"),
      ],
      foreground,
    );
    expect(reads).toBe(1);
    expect(writes).toBe(2);
    expect(lookupSessionTitle("fp1", "s3", coldBackgroundReader())).toEqual({
      title: "Deploy check",
      backend: "iterm2",
    });

    // A real title change writes immediately as well.
    saveSessionTitles(
      "fp1",
      [
        s("s1", "⠧ Ship release | shellbell", "herdr"),
        s("s2", "[ ! ] Action Required | Review PR | shellbell", "tmux"),
        s("s3", "✻ Deploy check", "iterm2"),
      ],
      foreground,
    );
    expect(writes).toBe(3);
    expect(lookupSessionTitle("fp1", "s1", coldBackgroundReader())?.title).toBe(
      "Ship release | shellbell",
    );
  });
});

/**
 * Spec §5's bound is per-session; review Minor additionally asks that an unpaired computer's
 * whole entry not linger forever. Wired from `settings.tsx`'s unpair handler.
 */
describe("evictUnpairedComputers (review Minor)", () => {
  it("removes entries for computers no longer paired", () => {
    const st = memory();
    saveSessionTitles("fp1", [s("s1", "one")], st);
    saveSessionTitles("fp2", [s("s1", "two")], st);
    evictUnpairedComputers(["fp2"], st);
    expect(lookupSessionTitle("fp1", "s1", st)).toBeUndefined();
    expect(lookupSessionTitle("fp2", "s1", st)?.title).toBe("two");
  });

  it("is a no-op when every stored computer is still paired", () => {
    const st = memory();
    saveSessionTitles("fp1", [s("s1", "one")], st);
    evictUnpairedComputers(["fp1", "fp2"], st);
    expect(lookupSessionTitle("fp1", "s1", st)?.title).toBe("one");
  });
});
