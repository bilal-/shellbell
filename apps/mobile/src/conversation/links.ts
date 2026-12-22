/**
 * Finds what a reader can tap in Chat: bare web addresses, and paths to files on the computer
 * that the agent mentions. Agents write slashes in plain words ("and/or", "1/2", "TCP/IP") and
 * routes ("GET /api/users"), so a path only counts when it plausibly names a file: under the
 * home folder, a well-known top-level folder, `./` or `../`, or ending in a file extension.
 */

import { hasBidi } from "../util/bidi";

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

export interface FileLinkOptions extends LinkOptions {
  /**
   * The target is a path as a tool wrote it, such as a Read step's, not a link's: no `%` escape
   * or `#` fragment in it means anything but itself.
   */
  readonly literal?: boolean;
}

const MAX_URL = 1800;
const MAX_PATH = 4096;
const MAX_SEGMENT = 255;

// Quotes, angle brackets, backticks and spaces end an address; parentheses may be inside one.
// So does a bidirectional mark: right-to-left prose often puts one straight after an address.
const URL_RUN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters end an address.
  /\bhttps?:\/\/[^\s<>"'`\\\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gi;
/** Characters a sentence puts after an address rather than in it. */
const URL_TRAILING = /[.,;:!?*]$/;
const CLOSERS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

/** How many of each bracket `text` holds, counted once. */
function brackets(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const char of text)
    if ("()[]{}".includes(char)) counts.set(char, (counts.get(char) ?? 0) + 1);
  return counts;
}

/**
 * An address without what the sentence around it added: `https://x.y.` and `(see https://x.y)`.
 * One pass from the end, with the bracket counts kept as characters come off.
 */
function trimUrl(raw: string): string {
  const counts = brackets(raw);
  let end = raw.length;
  while (end > 0) {
    const last = raw[end - 1]!;
    const opener = CLOSERS[last];
    if (URL_TRAILING.test(last)) end--;
    else if (opener && (counts.get(opener) ?? 0) < (counts.get(last) ?? 0)) {
      counts.set(last, counts.get(last)! - 1);
      end--;
    } else break;
  }
  return raw.slice(0, end);
}

/**
 * A web address worth opening: http(s), a host, and no `user@` in front of it to mislead. No
 * backslash, which a browser reads as `/` (`http://localhost:3000\x` is `localhost:3000/x`
 * there), and no control or bidirectional character, which can make it read as another address.
 */
export function webLink(url: string): string | null {
  if (url.length > MAX_URL) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: an address with controls is refused.
  if (/[\\\s\u0000-\u001f\u007f]/.test(url) || hasBidi(url)) return null;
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
/**
 * A name, or a route's own bracketed segment, whole: `[fp]`, `[fp].tsx`, `[...slug]`,
 * `[[...slug]]`, `(group)`. A call or an index such as `fn(x)` or `arr[0]` is no name.
 */
const SEGMENT =
  /^(?:[\w.@+-]+|\[(?:\.\.\.)?[\w-]+\](?:\.[\w-]+)?|\[\[\.\.\.[\w-]+\]\](?:\.[\w-]+)?|\([\w-]+\))$/;
/** A route's bracketed segment, which a bare relative path never starts with. */
const ROUTE_SEGMENT = /^[[(]/;
const EXTENSION = /\.[A-Za-z][A-Za-z0-9_-]{0,11}$/;
/** A first folder that is really a web host, such as `github.com/owner/repo.git`. */
const HOST =
  /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|ai|app|co|sh|me|gg|xyz|edu|gov|us|uk|de|so|to|ly|be|fm|tv|info|page|site|cloud|run|link)$/i;

/** Whether `path` (no line suffix) plausibly names a file, and may be looked up here. */
function plausiblePath(path: string, options: LinkOptions): boolean {
  // A folder, which the viewer can't open.
  if (path.length > MAX_PATH || path.endsWith("/")) return false;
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
  // `(a+b)/total.count` and `[0]/item.width` are sums and indexes, not a route's folders.
  if (HOST.test(segments[0]!) || ROUTE_SEGMENT.test(segments[0]!)) return false;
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
const TOKEN = /[\w.@+\-/~:#%[\]()]+/g;
/** A diff's header line, whose paths carry git's `a/` and `b/` prefixes. */
const DIFF_HEADER = /^(?:--- |\+\+\+ |diff --git )/;
const OPENERS: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };

/**
 * Whether the bracket at `at` closes within its own segment, as in `[fp]/` or `(tabs)/`, by
 * nesting: in `[[fp]/a.ts]` the outer one closes past the slash. Read at most one segment's
 * length, and never past a slash, so a long run of brackets stays linear.
 */
function opensInSegment(token: string, at: number): boolean {
  const open = token[at]!;
  const close = OPENERS[open]!;
  let depth = 0;
  for (let i = at; i < token.length && i <= at + MAX_SEGMENT; i++) {
    const char = token[i]!;
    if (char === "/") return false;
    if (char === open) depth++;
    else if (char === close && --depth === 0) return i > at + 1;
  }
  return false;
}

/**
 * A token without the brackets and punctuation of the sentence around it, as offsets into it:
 * `(src/a.ts)` and `[src/a.ts].` keep `src/a.ts`; `app/[fp]/file.tsx` keeps its own brackets.
 * A diff line's leading `+` or `-` is the diff's, not the path's.
 */
function trimToken(token: string): [number, number] {
  const counts = brackets(token);
  let from = 0;
  let to = token.length;
  for (let changed = true; changed && from < to; ) {
    changed = false;
    const first = token[from]!;
    const last = token[to - 1]!;
    if (first === "+" || first === "-") {
      from++;
      changed = true;
    } else if (OPENERS[first] && !opensInSegment(token, from)) {
      counts.set(first, counts.get(first)! - 1);
      from++;
      changed = true;
    }
    if (/[.,:;!?]/.test(last)) {
      to--;
      changed = true;
    } else if (CLOSERS[last] && (counts.get(last) ?? 0) > (counts.get(CLOSERS[last]) ?? 0)) {
      counts.set(last, counts.get(last)! - 1);
      to--;
      changed = true;
    }
  }
  return [from, to];
}
/** What may come right before a path: nothing, a space, or an opening bracket or quote. */
const BEFORE = /[\s([{<"'`=,]/;
const LOCATION =
  /^([^:#%]+?)(?::(\d{1,7})(?::(\d{1,5})|-\d{1,7})?|#L(\d{1,7})(?:C(\d{1,5}))?(?:-L?\d{1,7})?)?$/;

/**
 * A path with an optional `:line` or `:line:column`, as compilers and agents write them, or a
 * `#L12`, `#L12C3` or `#L12-L20` anchor, as editors and GitHub do.
 */
function fileToken(token: string, options: LinkOptions): FileTarget | null {
  const match = LOCATION.exec(token);
  if (!match) return null;
  const path = match[1]!;
  if (!plausiblePath(path, options)) return null;
  const lineText = match[2] ?? match[4];
  const columnText = match[3] ?? match[5];
  const line = lineText === undefined ? undefined : Number(lineText);
  const column = columnText === undefined ? undefined : Number(columnText);
  return {
    path,
    ...(line !== undefined && line > 0 && { line }),
    ...(line !== undefined && line > 0 && column !== undefined && column > 0 && { column }),
  };
}

/** Links in `text`, in order and never overlapping. Linear in the text's length. */
export function findLinks(text: string, options: LinkOptions): ChatLink[] {
  const links: ChatLink[] = [];
  const taken: [number, number][] = [];
  for (const match of text.matchAll(URL_RUN)) {
    taken.push([match.index, match.index + match[0].length]);
    // Longer than any address worth opening, even with a sentence's punctuation after it.
    if (match[0].length > MAX_URL + 64) continue;
    // A mark inside an address, not after it, can make the rest read as another address.
    const after = match.index + match[0].length;
    if (hasBidi(text.charAt(after)) && /\S/.test(text.charAt(after + 1))) continue;
    const url = webLink(trimUrl(match[0]));
    if (url) links.push({ kind: "web", start: match.index, end: match.index + url.length, url });
  }
  let next = 0;
  for (const match of text.matchAll(TOKEN)) {
    const at = match.index;
    const length = match[0].length;
    // Both lists run in order, so one pointer finds any address this token overlaps.
    while (next < taken.length && taken[next]![1] <= at) next++;
    if (next < taken.length && taken[next]![0] < at + length) continue;
    if (at > 0 && !BEFORE.test(text[at - 1]!)) continue;
    if (length > MAX_PATH + 32 || !match[0].includes("/")) continue;
    const [from, to] = trimToken(match[0]);
    let start = at + from;
    let token = match[0].slice(from, to);
    // `--- a/src/x.ts` in a diff names `src/x.ts`.
    const lineStart = text.lastIndexOf("\n", at - 1) + 1;
    if (/^[ab]\//.test(token) && DIFF_HEADER.test(text.slice(lineStart, lineStart + 11))) {
      start += 2;
      token = token.slice(2);
    }
    // A Markdown link written out, `[label](src/a.ts)`, names the path inside it.
    const markdown = /^\[[^[\]]*\]\(([^()]*)\)$/.exec(token);
    if (markdown) {
      start += token.length - markdown[1]!.length - 1;
      token = markdown[1]!;
    }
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
export function fileLinkTarget(target: string, options: FileLinkOptions): FileTarget | null {
  if (target.length > MAX_PATH + 64) return null;
  let path = target;
  let line: number | undefined;
  let column: number | undefined;
  if (!options.literal) {
    // A web address, or any scheme but `file:`, isn't a file here.
    if (/^[a-zA-Z][\w+.-]*:(?!\d)/.test(target) && !/^file:/i.test(target)) return null;
    let from = 0;
    let to = target.length;
    while (from < to && "\"'`".includes(target[from]!)) from++;
    while (to > from && "\"'`".includes(target[to - 1]!)) to--;
    path = target.slice(from, to);
    // A file URL names a file here only without a host, or with `localhost`.
    if (/^file:/i.test(path)) {
      const url = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(path);
      if (!url) return null;
      path = url[1]!;
    }
  }
  const hash = options.literal ? -1 : path.indexOf("#");
  if (hash >= 0) {
    const fragment = /^#L(\d{1,7})(?:C(\d{1,5}))?(?:-L?\d+)?$/.exec(path.slice(hash));
    if (fragment) {
      line = Number(fragment[1]);
      column = fragment[2] === undefined ? undefined : Number(fragment[2]);
    }
    path = path.slice(0, hash);
  }
  if (!options.literal)
    try {
      path = decodeURIComponent(path);
    } catch {
      return null;
    }
  // `:12`, `:12:3`, or a range `:12-20` that opens at its first line.
  const suffix = /:(\d{1,7})(?::(\d{1,5})|-\d{1,7})?$/.exec(path);
  if (suffix && line === undefined) {
    line = Number(suffix[1]);
    column = suffix[2] === undefined ? undefined : Number(suffix[2]);
    path = path.slice(0, suffix.index);
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a path with controls is refused.
  if (!path || path.length > MAX_PATH || /[\u0000-\u001f\u007f]/.test(path)) return null;
  if (!path.startsWith("/") && !path.startsWith("~/") && !options.relative) return null;
  if (path.startsWith("~") && !path.startsWith("~/")) return null;
  // A folder can't be shown, and a web host written without its scheme, `example.com` or
  // `github.com/owner/repo`, is no file here (a script such as `run.sh` is).
  if (path.endsWith("/")) return null;
  const first = path.split("/", 1)[0]!;
  if (!options.literal && HOST.test(first) && (path.includes("/") || !/\.sh$/i.test(first)))
    return null;
  return {
    path,
    ...(line !== undefined && line > 0 && { line }),
    ...(line !== undefined && line > 0 && column !== undefined && column > 0 && { column }),
  };
}
