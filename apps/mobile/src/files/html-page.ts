import { utf8 } from "@shellbell/protocol";
import { base64, type FileLoad } from "./file-load";
import { folderOf, isInside, pathFrom } from "./file-page";

/**
 * An HTML file as one self-contained page. The page view can't reach the computer's files, so the
 * style sheets, scripts and pictures next to the file are read here and written into it.
 *
 * The page is untrusted and may run scripts, so what is written into it is only what a page has a
 * use for: those kinds of file, by their real names, from its own folder and below. It can't ask
 * for a key or a `.env` by calling it a script. Its scripts can read what is written in, which a
 * browser would not allow, so the page stays offline until the person reading lets it on the web.
 */
const PAGE_LIMITS = { files: 40, bytes: 12_000_000, atOnce: 2 } as const;

const STYLES = { css: "text/css" } as const;
const SCRIPTS = { js: "text/javascript", mjs: "text/javascript" } as const;
const PICTURES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
} as const;

const TAG = /<(link|script|img)\b[^<>]{0,8000}>/gi;
const REFERENCE = {
  link: /(\shref\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
  script: /(\ssrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
  img: /(\ssrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
} as const;
type Tag = keyof typeof REFERENCE;

const extension = (path: string) => /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";

function typeFor(tag: Tag, path: string): string | null {
  const types: Readonly<Record<string, string>> =
    tag === "link" ? STYLES : tag === "script" ? SCRIPTS : PICTURES;
  return types[extension(path)] ?? null;
}

/** The file next to the page a tag names, or null for the web, data and anything outside. */
function localPath(folder: string, reference: string): string | null {
  const plain = reference.trim().replace(/[?#].*$/, "");
  if (!plain || plain.startsWith("//") || /^[a-z][\w+.-]*:/i.test(plain)) return null;
  try {
    const path = pathFrom(folder, decodeURIComponent(plain));
    return isInside(folder, path) ? path : null;
  } catch {
    return null;
  }
}

function named(tag: string, text: string): { path: string; before: string; whole: string } | null {
  const match = REFERENCE[tag.toLowerCase() as Tag].exec(text);
  if (!match) return null;
  return { path: match[2] ?? match[3] ?? match[4] ?? "", before: match[1]!, whole: match[0] };
}

/**
 * What a page may use while it is offline: itself, and what was written into it. Only a frame
 * with its own words or `blob:` is let in, as those keep these rules; a `data:` one would not.
 */
const OFFLINE =
  "default-src data: blob: 'unsafe-inline' 'unsafe-eval'; frame-src blob:; worker-src blob:; object-src 'none'; form-action 'none'; base-uri 'none'";

const WEB_TAG =
  /<(?:link|script|img|iframe|source|video|audio|embed|object)\b[^<>]{0,8000}?\s(?:src|srcset|href|data)\s{0,20}=\s{0,20}["']?\s{0,20}(?:https?:)?\/\//i;
const WEB_USE =
  /(?:@import\s{0,20}(?:url\()?|url\(|fetch\(|import\(?|from)\s{0,20}["'`]?(?:https?:)?\/\//i;

export interface HtmlDocument {
  readonly html: string;
  /** Whether it, or a style sheet or script beside it, asks for anything from the web. */
  readonly usesWeb: boolean;
}

/** Where a page's own markup begins: past its doctype, before anything that could run. */
function pageStart(html: string): number {
  let at = 0;
  for (;;) {
    while (at < html.length && /\s|\uFEFF/.test(html[at]!)) at++;
    if (!html.startsWith("<!--", at)) break;
    const end = html.indexOf("-->", at + 4);
    if (end < 0) return 0;
    at = end + 3;
  }
  const doctype = /^<!doctype[^<>]{0,1000}>/i.exec(html.slice(at, at + 1100));
  return doctype ? at + doctype[0].length : 0;
}

/** The page with the app's own rules first, where no script of its own can come before them. */
function withRules(html: string, original: string, web: boolean): string {
  const rules = web ? "" : `<meta http-equiv="Content-Security-Policy" content="${OFFLINE}">`;
  // A page made for a phone says so; any other would be drawn desktop-wide and tiny.
  const viewport = /<meta\b[^<>]{0,2000}?\bname\s{0,20}=\s{0,20}["']?viewport/i.test(original)
    ? ""
    : '<meta name="viewport" content="width=device-width, initial-scale=1">';
  const at = pageStart(html);
  return html.slice(0, at) + rules + viewport + html.slice(at);
}

export async function htmlPage(
  file: { readonly path: string; readonly text: string },
  load: (path: string) => Promise<FileLoad>,
  options: { readonly web?: boolean; readonly cancelled?: () => boolean } = {},
): Promise<HtmlDocument> {
  const folder = folderOf(file.path);
  const wanted = new Map<string, Tag>();
  // At the top of the disk, "its own folder" would be the whole computer.
  const tags = folder === "/" ? [] : file.text.matchAll(TAG);
  for (const match of tags) {
    const tag = match[1]!.toLowerCase() as Tag;
    const reference = named(tag, match[0]);
    const path = reference && localPath(folder, reference.path);
    if (path && typeFor(tag, path) && wanted.size < PAGE_LIMITS.files) wanted.set(path, tag);
  }
  const loaded = new Map<string, string>();
  const queue = [...wanted];
  let bytes = 0;
  let usesWeb = WEB_TAG.test(file.text) || WEB_USE.test(file.text);
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      if (options.cancelled?.()) return;
      const [path, tag] = next;
      const result = await load(path);
      if (!result.ok) continue;
      const { file: found } = result;
      // A link can lead anywhere: the file it really is must pass too.
      const type = typeFor(tag, found.path);
      if (!type || !isInside(folder, found.path) || bytes + found.size > PAGE_LIMITS.bytes)
        continue;
      if (found.kind === "text" && found.truncated) continue;
      // Words named as a picture aren't one; an SVG is both.
      if (tag === "img" && found.kind !== "image" && type !== PICTURES.svg) continue;
      bytes += found.size;
      if (found.kind === "text" && WEB_USE.test(found.text)) usesWeb = true;
      loaded.set(
        path,
        found.kind === "image"
          ? found.uri
          : `data:${type};charset=utf-8;base64,${base64(utf8(found.text))}`,
      );
    }
  };
  await Promise.all(Array.from({ length: PAGE_LIMITS.atOnce }, worker));
  const html = file.text.replace(TAG, (text, tag: string) => {
    const reference = named(tag, text);
    const path = reference && localPath(folder, reference.path);
    const data = path && loaded.get(path);
    return data ? text.replace(reference.whole, () => `${reference.before}"${data}"`) : text;
  });
  return { html: withRules(html, file.text, options.web === true), usesWeb };
}

/**
 * The page's own address: no real host, so nothing answers there, but its links and `#anchors`
 * work as they would in a browser and lead back to paths on the computer.
 */
const PAGE_ORIGIN = "https://file.shellbell.invalid";

export function pageAddress(path: string): string {
  return PAGE_ORIGIN + path.split("/").map(encodeURIComponent).join("/");
}

/** What following `url` from the page at `path` means. Only a place within it stays here. */
export function pageLink(
  url: string,
  path: string,
): { kind: "here" } | { kind: "file"; path: string } | { kind: "web" } | { kind: "none" } {
  if (/^about:(?:blank|srcdoc)/i.test(url)) return { kind: "here" };
  if (url.startsWith(`${pageAddress(path)}#`)) return { kind: "here" };
  if (url === PAGE_ORIGIN || url.startsWith(`${PAGE_ORIGIN}/`)) {
    try {
      const named = decodeURIComponent(url.slice(PAGE_ORIGIN.length).replace(/[?#].*$/, ""));
      const target = pathFrom("/", named);
      // Itself again, as from a form: there is no server to ask, so nothing to load.
      return target === path || target === "/" || named.endsWith("/")
        ? { kind: "none" }
        : { kind: "file", path: target };
    } catch {
      return { kind: "none" };
    }
  }
  return /^https?:/i.test(url) ? { kind: "web" } : { kind: "none" };
}
