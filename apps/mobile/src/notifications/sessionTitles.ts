import type { SessionLabel } from "./content";

/**
 * Spec 2026-09-20 §5: a backgrounded app has no in-memory session list, so notifications cannot
 * name a session without this. ONLY titles are stored — never output, never commands. Extending
 * this store to anything else requires revisiting the privacy decision in PRIVACY.md.
 *
 * Pure on purpose: no Expo or react-native import here, so this file can be imported by node
 * tests. The kv-store-backed implementation lives in `./index.ts` as `kvTitleStorage` — that file
 * already imports Expo modules at module scope and is never imported by tests.
 */
export interface TitleStorage {
  getItemSync(key: string): string | null;
  setItemSync(key: string, value: string): void;
}

const KEY = "shellbell.sessionTitles";

type Book = Record<string, Record<string, SessionLabel>>;

/**
 * Parsed book per storage instance: avoids a synchronous SQLite read and `JSON.parse` on every
 * `sessions` message while keeping test storages isolated.
 */
const books = new WeakMap<TitleStorage, Book>();

function parseBook(raw: string | null): Book {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Book) : {};
  } catch {
    // A corrupt value must not break rings. Start over rather than throw in a background task.
    return {};
  }
}

function read(storage: TitleStorage): Book {
  const cached = books.get(storage);
  if (cached) return cached;
  const book = parseBook(storage.getItemSync(KEY));
  books.set(storage, book);
  return book;
}

/**
 * Status glyphs coding agents animate in terminal titles (~1/s): Braille spinners (U+2800-28FF),
 * quarter circles, Claude Code's stars/dots/asterisk, Codex's listening dot, bracketed Braille
 * frames, and Codex's blinking `[ ! ]` / `[ . ]` lead before `Action Required`.
 */
const SPINNER_GLYPHS =
  "\\u2800-\\u28FF\\u25CF\\u25D0-\\u25D3\\u2722\\u2733\\u2736\\u273B\\u273D\\u00B7\\u2022*";
const LEADING_SPINNER = new RegExp(
  `^\\s*(?:[${SPINNER_GLYPHS}][${SPINNER_GLYPHS}\\uFE0F]*\\s+)+(?=\\S)`,
  "u",
);
const BRACKETED_BRAILLE = /^\s*\[\s*[\u2800-\u28FF]+\s*\]\s+(?=\S)/u;
const CODEX_BLINK = /^\s*\[\s*[!.]\s*\]\s+(?=Action Required(?:\s*\||$))/u;
const TRAILING_BRAILLE = /\s+[\u2801-\u28FF]+$/u;

export function stripTitleSpinner(title: string): string {
  let next = title;
  for (;;) {
    const stripped = next
      .replace(LEADING_SPINNER, "")
      .replace(BRACKETED_BRAILLE, "")
      .replace(CODEX_BLINK, "");
    if (stripped === next) break;
    next = stripped;
  }
  return next.replace(TRAILING_BRAILLE, "");
}

export interface SessionLike {
  id: string;
  title: string;
  backend: string;
}

/**
 * Spec §5: "cap total entries per computer." A single `sessions` message is already bounded by
 * the protocol (`z.array(...).max(500)`, `packages/protocol/src/inner.ts:95`), but that is a
 * property of the wire schema, not of this store — enforced again here so the cap holds
 * regardless of what produced the list (review Minor).
 */
const MAX_SESSIONS_PER_COMPUTER = 500;

/**
 * Replaces this computer's entry wholesale, so sessions that have gone away are evicted rather
 * than accumulating.
 */
export function saveSessionTitles(
  fp: string,
  sessions: readonly SessionLike[],
  storage: TitleStorage,
): void {
  const book = read(storage);
  const next: Record<string, SessionLabel> = {};
  for (const s of sessions.slice(0, MAX_SESSIONS_PER_COMPUTER)) {
    next[s.id] = { title: stripTitleSpinner(s.title), backend: s.backend };
  }
  const previous = book[fp];
  if (
    previous &&
    Object.keys(previous).length === Object.keys(next).length &&
    Object.entries(next).every(
      ([id, label]) =>
        Object.hasOwn(previous, id) &&
        previous[id]?.title === label.title &&
        previous[id]?.backend === label.backend,
    )
  )
    return;
  const updated = { ...book, [fp]: next };
  storage.setItemSync(KEY, JSON.stringify(updated));
  // Only once saved: a failed write is tried again with the next list.
  books.set(storage, updated);
}

export function lookupSessionTitle(
  fp: string,
  sessionId: string,
  storage: TitleStorage,
): SessionLabel | undefined {
  return read(storage)[fp]?.[sessionId];
}

/**
 * Spec §5 / review Minor: an unpaired computer's titles otherwise linger in `kv-store` forever.
 * Called from `settings.tsx`'s unpair handler with the remaining paired fingerprints.
 */
export function evictUnpairedComputers(pairedFps: readonly string[], storage: TitleStorage): void {
  const book = read(storage);
  const paired = new Set(pairedFps);
  const next: Book = {};
  let changed = false;
  for (const fp of Object.keys(book)) {
    if (paired.has(fp)) next[fp] = book[fp] as Record<string, SessionLabel>;
    else changed = true;
  }
  if (!changed) return;
  storage.setItemSync(KEY, JSON.stringify(next));
  books.set(storage, next);
}
