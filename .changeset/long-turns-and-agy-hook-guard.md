---
"shellbell": patch
---

In tmux and iTerm2, a Claude Code turn with a tool call that runs longer than ten minutes still rings when it finishes, and a question left open for over half an hour still shows as waiting, for as long as that Claude is still running. Antigravity's hook now does nothing quietly, rather than fail, in sessions that were already open when you removed it; run `shellbell agents setup agy` to update an existing hook. Antigravity is no longer shown as waiting when Shellbell catches a half-drawn reply that quotes a menu, or a full-screen view whose list sits far above its own "esc to go back".
