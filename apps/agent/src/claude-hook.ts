import { join } from "node:path";

/**
 * Shellbell's Claude Code state hook. Claude Code runs it on the events below, and it keeps one
 * small file per session saying what Claude is doing now: working, asking the owner something,
 * or done. The service reads those files (`claude-hook-state.ts`), so a phone hears that Claude
 * asks something, or has finished, from Claude itself rather than from reading its screen.
 */
export const CLAUDE_HOOK_FORMAT = "shellbell-claude-state 1";

/**
 * The events the hook is added to. Checked against Claude Code 2.1.353 with a throwaway run
 * logging each event's input: every event carries `session_id` and `hook_event_name`, and a
 * subagent's events carry the main session's ID with its own `agent_id`.
 */
export const CLAUDE_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Notification",
  "SubagentStop",
  "Stop",
  "StopFailure",
  "SessionEnd",
] as const;

/** Where the hook keeps its files, in Shellbell's helper folder. */
export function claudeStateDir(helperDir: string): string {
  return join(helperDir, "claude-state");
}

/** The tools whose call waits on a dialog for the owner's answer. */
const QUESTION_TOOLS = "AskUserQuestion | ExitPlanMode";

/**
 * The hook script. It must never slow Claude down or stop it: it reads at most 1 MiB of its
 * input and drops the rest, runs no `ps` and no network call, prints nothing (a hook's output can
 * become context for the model) and always exits successfully.
 *
 * Top-level fields are read only from the part of the input before the tool's own input, so a
 * key inside a tool call can't pass for one; a key inside a string can't either, since its quotes
 * are escaped. What it keeps is the event's name, the state it means, the Claude process (the
 * hook's parent) and the pane markers from its environment. Never the prompt, a tool's input or
 * output, or Claude's reply.
 *
 * A subagent's events carry the main session's ID and its own `agent_id`. They never make the
 * session done or idle: a question a subagent asks is the owner's question, and only that
 * subagent's next step or its end closes it.
 */
export function claudeHookScript(stateDir: string): string {
  const quoted = `'${stateDir.replaceAll("'", `'\\''`)}'`;
  return `#!/bin/sh
# Installed by Shellbell. Tells Shellbell when Claude Code works, asks you something or finishes,
# so your phone knows at once. Remove it with: shellbell agents remove claude
umask 077
dir=${quoted}
[ -d "$dir" ] || { cat >/dev/null 2>&1; exit 0; }
fields=$(head -c 1048576 2>/dev/null | LC_ALL=C awk '
  BEGIN { RS = "\\001"; ws = "[ \\t\\r\\n]*" }
  function value(text, key, pattern,   s) {
    if (!match(text, "\\"" key "\\"" ws ":" ws "\\"" pattern "\\"")) return "-"
    s = substr(text, RSTART, RLENGTH)
    sub(/^[^:]*:[ \\t\\r\\n]*"/, "", s)
    sub(/"$/, "", s)
    return s
  }
  NR == 1 {
    head = $0
    if (match(head, "\\"tool_input\\"" ws ":")) head = substr(head, 1, RSTART - 1)
    # Subagents Claude left running in the background when its turn ended (Stop only).
    running = 0
    if (match($0, "\\"background_tasks\\"" ws ":" ws "\\\\[")) {
      rest = substr($0, RSTART + RLENGTH)
      # Escapes dropped, no string holds a quote: strings, brackets and colons are its tokens.
      gsub(/\\\\./, "", rest)
      depth = 0
      while (depth >= 0 && match(rest, /"[^"]*"|[][{}:]/)) {
        token = substr(rest, RSTART, RLENGTH)
        rest = substr(rest, RSTART + RLENGTH)
        if (token == "{" || token == "[") {
          if (++depth == 1) { agent = 0; live = 0 }
        } else if (token == "}" || token == "]") {
          if (depth-- == 1 && agent && live) running++
        } else if (token == ":") {
          key = last; colon = 1; continue
        } else if (depth == 1 && colon) {
          if (key == "\\"type\\"" && token == "\\"subagent\\"") agent = 1
          if (key == "\\"status\\"" && token == "\\"running\\"") live = 1
        }
        last = token; colon = 0
      }
    }
    printf "%s %s %s %s %s %s %d\\n", value(head, "hook_event_name", "[A-Za-z]+"),
      value(head, "session_id", "[0-9A-Fa-f-]+"), value(head, "agent_id", "[A-Za-z0-9_.-]+"),
      value(head, "notification_type", "[a-z_]+"), value(head, "source", "[a-z_]+"),
      value(head, "tool_name", "[A-Za-z0-9_]+"), running
  }' 2>/dev/null)
# Whatever is left of the input, such as a long tool output, is read and dropped.
cat >/dev/null 2>&1
set -f
# shellcheck disable=SC2086
set -- $fields
event=\${1:--} session=\${2:--} agent=\${3:--} kind=\${4:--} source=\${5:--} tool=\${6:--} running=\${7:-0}
[ \${#session} -eq 36 ] || exit 0
case "$session" in *[!0-9A-Fa-f-]*) exit 0 ;; esac
file="$dir/$session.state"
current= by=- asked=-
[ -f "$file" ] && while IFS= read -r line; do
  case "$line" in
    state=*) current=\${line#state=} ;; by=*) by=\${line#by=} ;; tool=*) asked=\${line#tool=} ;;
  esac
done <"$file"
state=
case "$event" in
  SessionEnd) rm -f "$file" 2>/dev/null; exit 0 ;;
  SessionStart) [ "$source" = compact ] || state=idle ;;
  UserPromptSubmit | PostToolUse | PostToolUseFailure) state=working ;;
  PreToolUse) case "$tool" in ${QUESTION_TOOLS}) state=blocked ;; *) state=working ;; esac ;;
  PermissionRequest) state=blocked ;;
  Notification)
    case "$kind" in
      permission_prompt | elicitation_dialog) state=blocked ;;
      idle_prompt) [ "$current" = blocked ] || state=idle ;;
    esac ;;
  SubagentStop) state=working ;;
  Stop) if [ "$running" -gt 0 ] 2>/dev/null; then state=working; else state=done; fi ;;
  StopFailure) state=done ;;
esac
[ -n "$state" ] || exit 0
if [ "$current" = blocked ]; then
  # A question stays open until the call that asked it is done, or the session's turn ends. A
  # reminder about it is not a new question, and other calls running beside it, the session's
  # or another subagent's, don't answer it.
  [ "$state" = blocked ] && exit 0
  case "$event" in
    UserPromptSubmit | SessionStart) ;;
    Stop | StopFailure) [ "$agent" = - ] || exit 0 ;;
    SubagentStop) [ "$by" != - ] && [ "$agent" = "$by" ] || exit 0 ;;
    PostToolUse | PostToolUseFailure)
      [ "$agent" = "$by" ] || exit 0
      [ "$asked" = - ] || [ "$tool" = "$asked" ] || exit 0 ;;
    *) exit 0 ;;
  esac
elif [ "$agent" != - ]; then
  # A subagent's own work says nothing new about the session; only its questions do.
  [ "$state" = blocked ] || exit 0
fi
pane() { case "$1" in *[!A-Za-z0-9_.:/%,@=+-]*) ;; *) printf '%.512s' "$1" ;; esac; }
if [ "$state" = blocked ]; then by=$agent asked=$tool; else by=- asked=-; fi
tmp="$dir/.$session.$$.tmp"
{
  printf '%s\\n' '${CLAUDE_HOOK_FORMAT}'
  printf 'state=%s\\nevent=%s\\nby=%s\\ntool=%s\\npid=%s\\n' "$state" "$event" "$by" "$asked" "$PPID"
  printf 'tmux_pane=%s\\n' "$(pane "\${TMUX_PANE:-}")"
  printf 'iterm=%s\\n' "$(pane "\${ITERM_SESSION_ID:-}")"
  printf 'herdr_pane=%s\\n' "$(pane "\${HERDR_PANE_ID:-}")"
} >"$tmp" 2>/dev/null && mv -f "$tmp" "$file" 2>/dev/null
rm -f "$tmp" 2>/dev/null
exit 0
`;
}
