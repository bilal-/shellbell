/**
 * A file path as a step's title shows it: relative to the session's folder when it is inside
 * it, else its last folder and name after `…/`, so a narrow screen keeps the file's name. The
 * step's details keep the whole path.
 */
const KEPT_SEGMENTS = 2;

export function titlePath(path: string, cwd?: string): string {
  const folder = folderOf(cwd);
  if (folder?.startsWith("/")) {
    if (path === folder) return ".";
    if (path.startsWith(`${folder}/`)) return path.slice(folder.length + 1) || ".";
  }
  if (!path.startsWith("/")) return path;
  const segments = path.split("/").filter(Boolean);
  // Two or three levels, such as /etc/hosts, are short enough to read whole.
  if (segments.length <= KEPT_SEGMENTS + 1) return path;
  return `…/${segments.slice(-KEPT_SEGMENTS).join("/")}`;
}

/** A folder as a path: Codex writes it as a `file://` URL, with spaces and such escaped. */
function folderOf(cwd: string | undefined): string | undefined {
  if (cwd === undefined) return undefined;
  let folder = cwd;
  const url = /^file:\/\/(?:localhost)?(\/.*)$/.exec(cwd);
  if (url) {
    try {
      folder = decodeURIComponent(url[1]!);
    } catch {
      return undefined;
    }
  }
  return folder.replace(/\/+$/, "");
}
