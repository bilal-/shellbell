---
"shellbell": patch
---

Codex and Antigravity in tmux or iTerm2 no longer send "Went quiet. Waiting for you?" when you type at them on the computer, even before their state is known. If reading their screen fails just after a change, it tries again a few times instead of waiting for the next change, and it waits longer for a slow iTerm2. With `--verbose`, the log notes why each agent's screen reads as it does, without its text.
