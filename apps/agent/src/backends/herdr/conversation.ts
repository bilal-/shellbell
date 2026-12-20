import { isAbsolute, normalize } from "node:path";
import { type AgentSessions, agentSessions } from "../../conversation/agent-sessions.js";
import { type CodexThreads, codexThreads, sameFolder } from "../../conversation/codex-threads.js";
import type { AgentTranscriptReference } from "../../conversation/reference.js";

/** Only the known Herdr integrations' explicit reports qualify. Display labels are not identity. */
export function herdrTranscriptReference(value: unknown): AgentTranscriptReference | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const info = value as Record<string, unknown>;
  // Herdr names Antigravity CLI `agy`, reported by its `antigravity_cli` integration.
  const source = info.agent === "agy" ? "herdr:antigravity_cli" : `herdr:${info.agent}`;
  if (info.agent !== "claude" && info.agent !== "codex" && info.agent !== "agy") return null;
  if (info.source !== source || typeof info.value !== "string") return null;
  if (info.agent === "agy" && info.kind !== "id") return null;
  if (info.kind === "id" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(info.value))
    return Object.freeze({ agent: info.agent, kind: "id", value: info.value });
  if (
    info.kind === "path" &&
    info.value.length <= 4096 &&
    isAbsolute(info.value) &&
    normalize(info.value) === info.value &&
    info.value.endsWith(".jsonl") &&
    !Array.from(info.value).some(
      (c) =>
        c.charCodeAt(0) < 32 ||
        (c.charCodeAt(0) >= 127 && c.charCodeAt(0) <= 159) ||
        (c.length === 1 && c.charCodeAt(0) >= 0xd800 && c.charCodeAt(0) <= 0xdfff),
    )
  )
    return Object.freeze({ agent: info.agent, kind: "path", value: info.value });
  return null;
}

/**
 * A pane's proof: Herdr's own report, or for Codex and Gemini without one, the session
 * Shellbell's hook last recorded for this Herdr pane (`agent-sessions.ts`). A Codex that runs
 * its sessions in a shared background process records none; the session its title names is
 * the proof then (`codex-threads.ts`).
 *
 * For Codex, the title wins: Codex 0.166 and later run every window's sessions in one shared
 * background process, whose hooks carry the environment of the window that started it. Herdr
 * and Shellbell's hook can then name another window's session for this pane, even one in another
 * folder. So the session the title names, when it names exactly one, is the pane's; otherwise a
 * reported session is taken only when it started in the pane's folder, or the folder can't be
 * told yet (a session whose file isn't written yet, or a pane that reports no folder).
 */
export function herdrPaneReference(
  info:
    | {
        agent?: unknown;
        agent_session?: unknown;
        pane_id?: unknown;
        terminal_title?: unknown;
        cwd?: unknown;
        foreground_cwd?: unknown;
      }
    | undefined,
  sessions?: AgentSessions,
  threads?: CodexThreads,
): AgentTranscriptReference | null {
  const reported = herdrTranscriptReference(info?.agent_session);
  const agent = info?.agent;
  if (reported?.agent === "codex" || (!reported && agent === "codex"))
    return codexPaneReference(info ?? {}, reported, sessions, threads);
  if (reported || agent !== "gemini" || typeof info?.pane_id !== "string") return reported;
  const record = (sessions ?? agentSessions(agent)).find({ herdr: info.pane_id });
  return record ? Object.freeze({ agent, kind: "id", value: record.session }) : null;
}

function codexPaneReference(
  info: { pane_id?: unknown; terminal_title?: unknown; cwd?: unknown; foreground_cwd?: unknown },
  reported: AgentTranscriptReference | null,
  sessions?: AgentSessions,
  threads?: CodexThreads,
): AgentTranscriptReference | null {
  const known = threads ?? codexThreads();
  const reportedCwd = info.foreground_cwd ?? info.cwd;
  const cwd = typeof reportedCwd === "string" && reportedCwd ? reportedCwd : undefined;
  const titled =
    typeof info.terminal_title === "string" ? known.find(info.terminal_title, cwd) : null;
  if (titled) return Object.freeze({ agent: "codex", kind: "id", value: titled });
  /** A session another window's may be: one that started in another folder isn't this pane's. */
  const here = (session: { kind: "id" | "path"; value: string }) => {
    if (cwd === undefined) return true;
    const folder = known.folder(session);
    return folder === null || sameFolder(folder, cwd);
  };
  if (reported) return here(reported) ? reported : null;
  if (typeof info.pane_id !== "string") return null;
  const record = (sessions ?? agentSessions("codex")).find({ herdr: info.pane_id });
  return record && here({ kind: "id", value: record.session })
    ? Object.freeze({ agent: "codex", kind: "id", value: record.session })
    : null;
}
