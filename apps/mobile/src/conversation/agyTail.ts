/**
 * Antigravity's screen as the live tail under a running step reads it. Its spinner line over the
 * input box (`⣟  Running command... 10s`, with a `└` detail line under it) changes every frame
 * and has its own bar, so it is chrome, not output. Its tool rows carry a key hint that the phone
 * can't use (`● Running (pnpm test) (ctrl+o to expand)`), and one tool's row is redrawn as it
 * goes (`Running (…)`, then `Ran (…)`), which would read as two jobs.
 */

/**
 * Its spinner lines: a braille spinner and what it does, `⣟  Running command... 5s` or a longer
 * line about its subagents. Conversation text doesn't start with one.
 */
const SPINNER = /^[\u2801-\u28ff]\s/u;
/**
 * A key hint at the end of a tool row, whole or cut off by the screen's edge:
 * `(ctrl+o to expand)`, `(ctrl+b …`.
 */
const KEY_HINT = /\s*\((?:ctrl|alt|shift)\+\w{1,8}(?:\s[^()]*?)?(?:\)|…|\.\.\.)?\s*$/i;
/**
 * A tool row, `○` while it runs and `●` once done: `○ Running (uv run x.py)`, `● Ran (uv run x.py)`,
 * `○ Editing 1 file (LEDGER.jsonl)`; its verb, and its subject inside the brackets.
 */
const TOOL_ROW = /^[●○]\s+([A-Z][a-z]+)(?: \d{1,4} [a-z]+)? \((.+?)\)?$/;
/** Verbs whose done form isn't the running one with `-ed`: `Running` becomes `Ran`. */
const DONE: Record<string, string> = {
  Running: "Ran",
  Reading: "Read",
  Writing: "Wrote",
  Finding: "Found",
  Getting: "Got",
  Making: "Made",
};

/** Rows with the spinner and its detail blanked and key hints cut; row positions are kept. */
export function agyTailRows(rows: readonly string[]): string[] {
  let spinning = false;
  return rows.map((raw) => {
    const line = raw.trim();
    if (SPINNER.test(line)) {
      spinning = true;
      return "";
    }
    if (spinning && line.startsWith("└")) return "";
    spinning = false;
    return /^[●○]\s/.test(line) ? raw.replace(KEY_HINT, "") : raw;
  });
}

/**
 * What job a tail line is about: its tool row's verb and subject, and whether the screen's edge
 * cut the subject.
 */
function subject(line: string): { verb: string; text: string; cut: boolean } | null {
  const match = TOOL_ROW.exec(line.trim());
  if (!match) return null;
  const text = match[2]!.replace(/(?:…|\.\.\.)$/, "").trim();
  return text ? { verb: match[1]!, text, cut: text !== match[2]!.trim() } : null;
}

/** The same verb, or a running verb and its done form: `Editing` then `Edited`. */
function sameOperation(earlier: string, later: string): boolean {
  if (earlier === later) return true;
  if (!earlier.endsWith("ing")) return false;
  return later === (DONE[earlier] ?? `${earlier.slice(0, -3)}ed`);
}

/**
 * An earlier tool row redrawn as the same operation goes on, or drawn again the same; a cut
 * subject matches the whole one it starts. Plain lines are output, each kept: two that share a
 * bracket, `Expected (42)` and `Received (42)`, or one printed again.
 */
function sameJob(a: string, b: string): boolean {
  const x = subject(a);
  const y = subject(b);
  if (!x || !y) return false;
  if (a === b) return true;
  if (!sameOperation(x.verb, y.verb)) return false;
  return (
    x.text === y.text ||
    (x.cut && y.text.startsWith(x.text)) ||
    (y.cut && x.text.startsWith(y.text))
  );
}

/**
 * One line per job, newest first kept at its newest place: a row redrawn as its tool goes on
 * replaces the line it showed before. Returns `tail` itself when nothing changes.
 */
export function agyTail(tail: readonly string[]): readonly string[] {
  const kept = tail.filter(
    (line, index) => !tail.slice(index + 1).some((later) => sameJob(line, later)),
  );
  return kept.length === tail.length ? tail : kept;
}
