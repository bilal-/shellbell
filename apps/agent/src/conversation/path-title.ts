/**
 * A file path as a step's title shows it: relative to the session's folder when it is inside
 * it, else its last folder and name after `…/`, so a narrow screen keeps the file's name. The
 * step's details keep the whole path.
 */
const KEPT_SEGMENTS = 2;

export function titlePath(path: string, cwd?: string): string {
  const folder = cwd?.replace(/^file:\/\//, "").replace(/\/+$/, "");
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
