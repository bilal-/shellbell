/**
 * Finds what a reader can tap in Chat: bare web addresses, and paths to files on the computer
 * that the agent mentions. Agents write slashes in plain words ("and/or", "1/2", "TCP/IP") and
 * routes ("GET /api/users"), so a path only counts when it plausibly names a file: under the
 * home folder, a well-known top-level folder, `./` or `../`, or ending in a file extension.
 */

export interface FileTarget {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
}

export type ChatLink =
  | { readonly kind: "web"; readonly start: number; readonly end: number; readonly url: string }
  | ({ readonly kind: "file"; readonly start: number; readonly end: number } & FileTarget);

export interface LinkOptions {
  /** The session's folder is known, so relative paths can be found on the computer. */
  readonly relative: boolean;
}

const MAX_URL = 1800;
const MAX_PATH = 4096;
const MAX_SEGMENT = 255;

// Quotes, angle brackets, backticks and spaces end an address; parentheses may be inside one.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters end an address.
const URL_RUN = /\bhttps?:\/\/[^\s<>"'`\\\u0000-\u001f\u007f]+/gi;
/** Characters a sentence puts after an address rather than in it. */
const URL_TRAILING = /[.,;:!?*]$/;
const CLOSERS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

const count = (text: string, char: string) => text.split(char).length - 1;

/** An address without what the sentence around it added: `https://x.y.` and `(see https://x.y)`. */
function trimUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const last = url.at(-1)!;
    if (URL_TRAILING.test(last)) url = url.slice(0, -1);
    else if (CLOSERS[last] && count(url, CLOSERS[last]) < count(url, last)) url = url.slice(0, -1);
    else return url;
  }
}

/** A web address worth opening: http(s), a host, and no `user@` in front of it to mislead. */
export function webLink(url: string): string | null {
  if (url.length > MAX_URL) return null;
  const match = /^https?:\/\/([^/?#]*)/i.exec(url);
  if (!match) return null;
  const authority = match[1]!;
  if (!authority || authority.includes("@") || /^[:.]/.test(authority)) return null;
  return url;
}

/** Top-level folders whose paths are files even without an extension, such as `/etc/hosts`. */
const ROOTS = new Set([
  "Users",
  "home",
  "tmp",
  "private",
  "var",
  "etc",
  "opt",
  "usr",
  "Library",
  "Applications",
  "System",
  "Volumes",
  "srv",
  "mnt",
  "root",
  "nix",
]);
const SEGMENT = /^[\w.@+-]+$/;
const EXTENSION = /\.[A-Za-z][A-Za-z0-9_-]{0,11}$/;
/** A first folder that is really a web host, such as `github.com/owner/repo.git`. */
const HOST =
  /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|ai|app|co|sh|me|gg|xyz|edu|gov|us|uk|de|so|to|ly|be|fm|tv|info|page|site|cloud|run|link)$/i;

/** Whether `path` (no line suffix) plausibly names a file, and may be looked up here. */
function plausiblePath(path: string, options: LinkOptions): boolean {
  if (path.length > MAX_PATH) return false;
  if (path.startsWith("~/")) return path.length > 2 && segmentsOk(path.slice(2));
  if (path.startsWith("/")) {
    if (path.startsWith("//")) return false;
    const segments = path.slice(1).split("/");
    if (!segmentsOk(path.slice(1))) return false;
    return (
      (segments.length >= 2 && ROOTS.has(segments[0]!)) ||
      (EXTENSION.test(segments.at(-1)!) && /[A-Za-z]/.test(segments.at(-1)!.split(".")[0] ?? ""))
    );
  }
  if (!options.relative) return false;
  if (path.startsWith("./") || path.startsWith("../")) {
    const rest = path.replace(/^(?:\.\.?\/)+/, "");
    return rest.length > 0 && segmentsOk(rest);
  }
  const segments = path.split("/");
  if (segments.length < 2 || !segmentsOk(path)) return false;
  if (HOST.test(segments[0]!)) return false;
  return EXTENSION.test(segments.at(-1)!);
}

/** Every segment is a name: none empty (`a//b`), and none ending in a dot, as in `e.g./i.e`. */
function segmentsOk(path: string): boolean {
  const segments = path.replace(/\/$/, "").split("/");
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment.length <= MAX_SEGMENT &&
      SEGMENT.test(segment) &&
      (!segment.endsWith(".") || /^\.\.?$/.test(segment)),
  );
}

/** A run of characters that may make up a path and its line, split off at anything else. */
const TOKEN = /[\w.@+\-/~:#%]+/g;
/** What may come right before a path: nothing, a space, or an opening bracket or quote. */
const BEFORE = /[\s([{<"'`=,]/;
const LOCATION = /^([^:#%]+?)(?::(\d{1,7})(?::(\d{1,5})|-\d{1,7})?)?$/;

/** A path with an optional `:line` or `:line:column`, as compilers and agents write them. */
function fileToken(token: string, options: LinkOptions): FileTarget | null {
  const match = LOCATION.exec(token);
  if (!match) return null;
  const path = match[1]!;
  if (!plausiblePath(path, options)) return null;
  const line = match[2] === undefined ? undefined : Number(match[2]);
  const column = match[3] === undefined ? undefined : Number(match[3]);
  return {
    path,
    ...(line !== undefined && line > 0 && { line }),
    ...(line !== undefined && line > 0 && column !== undefined && column > 0 && { column }),
  };
}

/** Links in `text`, in order and never overlapping. */
export function findLinks(text: string, options: LinkOptions): ChatLink[] {
  const links: ChatLink[] = [];
  const taken: [number, number][] = [];
  for (const match of text.matchAll(URL_RUN)) {
    const url = webLink(trimUrl(match[0]));
    if (!url) continue;
    links.push({ kind: "web", start: match.index, end: match.index + url.length, url });
    taken.push([match.index, match.index + match[0].length]);
  }
  for (const match of text.matchAll(TOKEN)) {
    const start = match.index;
    if (taken.some(([from, to]) => start < to && start + match[0].length > from)) continue;
    if (start > 0 && !BEFORE.test(text[start - 1]!)) continue;
    // A sentence's own punctuation after a path, such as `see src/a.ts.` or `src/a.ts:`.
    const token = match[0].replace(/[.,:;!?]+$/, "");
    if (!token.includes("/")) continue;
    const target = fileToken(token, options);
    if (target) links.push({ kind: "file", start, end: start + token.length, ...target });
  }
  return links.sort((a, b) => a.start - b.start);
}

/**
 * A Markdown link's target that names a local file, such as `src/a.ts#L3`, `file:///tmp/a.ts`
 * or `./a.ts:12`. An explicit link needs no plausibility check, only a usable path; null for
 * anchors (`#intro`) and relative paths the session can't place.
 */
export function fileLinkTarget(target: string, options: LinkOptions): FileTarget | null {
  let path = target;
  let line: number | undefined;
  let column: number | undefined;
  const url = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(path);
  if (url) path = url[1]!;
  const hash = path.indexOf("#");
  if (hash >= 0) {
    const fragment = /^#L(\d{1,7})(?:C(\d{1,5}))?(?:-L?\d+)?$/.exec(path.slice(hash));
    if (fragment) {
      line = Number(fragment[1]);
      column = fragment[2] === undefined ? undefined : Number(fragment[2]);
    }
    path = path.slice(0, hash);
  }
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  const suffix = /:(\d{1,7})(?::(\d{1,5}))?$/.exec(path);
  if (suffix && line === undefined) {
    line = Number(suffix[1]);
    column = suffix[2] === undefined ? undefined : Number(suffix[2]);
    path = path.slice(0, suffix.index);
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a path with controls is refused.
  if (!path || path.length > MAX_PATH || /[\u0000-\u001f\u007f]/.test(path)) return null;
  if (!path.startsWith("/") && !path.startsWith("~/") && !options.relative) return null;
  if (path.startsWith("~") && !path.startsWith("~/")) return null;
  return {
    path,
    ...(line !== undefined && line > 0 && { line }),
    ...(line !== undefined && line > 0 && column !== undefined && column > 0 && { column }),
  };
}
