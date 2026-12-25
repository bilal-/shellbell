/** What the viewer can show as a page rather than as source, and where a page's links lead. */

export type PageKind = "markdown" | "html";

export function pageKind(path: string): PageKind | null {
  if (/\.(?:md|markdown|mdown|mkd)$/i.test(path)) return "markdown";
  if (/\.(?:html?|xhtml)$/i.test(path)) return "html";
  return null;
}

/** The folder a file is in, from its resolved path. */
export function folderOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

/** A path as a document in `folder` means it: its own links start there, not at the session. */
export function pathFrom(folder: string, path: string): string {
  if (path.startsWith("~/")) return path;
  const parts: string[] = [];
  for (const part of (path.startsWith("/") ? path : `${folder}/${path}`).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** Whether a resolved path is inside `folder`. */
export function isInside(folder: string, path: string): boolean {
  return path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);
}
