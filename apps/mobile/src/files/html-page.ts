import { utf8 } from "@shellbell/protocol";
import { base64, type FileLoad } from "./file-load";
import { folderOf, isInside, pathFrom } from "./file-page";

/**
 * An HTML file as one self-contained page. The page view can't reach the computer's files, so the
 * style sheets, scripts and pictures next to the file are read here and written into it.
 *
 * The page is untrusted and may run scripts and use the network, as in a browser, so what is
 * written into it is only what a page has a use for: those kinds of file, by their real names,
 * from its own folder and below. It can't ask for a key or a `.env` by calling it a script.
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

const TAG = /<(link|script|img)\b[^>]{0,8000}>/gi;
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

/** A page made for a phone says so; any other would be drawn desktop-wide and tiny. */
function withViewport(html: string): string {
  if (/<meta\b[^>]*\bname\s*=\s*["']?viewport/i.test(html)) return html;
  const meta = '<meta name="viewport" content="width=device-width, initial-scale=1">';
  const place =
    /<head\b[^>]*>/i.exec(html) ?? /<html\b[^>]*>/i.exec(html) ?? /^\s*<!doctype[^>]*>/i.exec(html);
  const at = place ? place.index + place[0].length : 0;
  return html.slice(0, at) + meta + html.slice(at);
}

export async function htmlPage(
  file: { readonly path: string; readonly text: string },
  load: (path: string) => Promise<FileLoad>,
): Promise<string> {
  const folder = folderOf(file.path);
  const wanted = new Map<string, Tag>();
  for (const match of file.text.matchAll(TAG)) {
    const tag = match[1]!.toLowerCase() as Tag;
    const reference = named(tag, match[0]);
    const path = reference && localPath(folder, reference.path);
    if (path && typeFor(tag, path) && wanted.size < PAGE_LIMITS.files) wanted.set(path, tag);
  }
  const loaded = new Map<string, string>();
  const queue = [...wanted];
  let bytes = 0;
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [path, tag] = next;
      const result = await load(path);
      if (!result.ok) continue;
      const { file: found } = result;
      // A link can lead anywhere: the file it really is must pass too.
      const type = typeFor(tag, found.path);
      if (!type || !isInside(folder, found.path) || bytes + found.size > PAGE_LIMITS.bytes)
        continue;
      if (found.kind === "text" && found.truncated) continue;
      bytes += found.size;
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
  return withViewport(html);
}

/**
 * The page's own address: no real host, so nothing answers there, but its links and `#anchors`
 * work as they would in a browser and lead back to paths on the computer.
 */
const PAGE_ORIGIN = "https://file.shellbell.invalid";

export function pageAddress(path: string): string {
  return PAGE_ORIGIN + path.split("/").map(encodeURIComponent).join("/");
}

/** What following `url` from the page at `path` means. */
export function pageLink(
  url: string,
  path: string,
): { kind: "here" } | { kind: "file"; path: string } | { kind: "web" } | { kind: "none" } {
  if (/^about:(?:blank|srcdoc)/i.test(url)) return { kind: "here" };
  if (url === PAGE_ORIGIN || url.startsWith(`${PAGE_ORIGIN}/`)) {
    try {
      const target = decodeURIComponent(url.slice(PAGE_ORIGIN.length).replace(/[?#].*$/, ""));
      if (target === path) return { kind: "here" };
      return target.length > 1 && !target.endsWith("/")
        ? { kind: "file", path: target }
        : { kind: "none" };
    } catch {
      return { kind: "none" };
    }
  }
  return /^https?:/i.test(url) ? { kind: "web" } : { kind: "none" };
}
