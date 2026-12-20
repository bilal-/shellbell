---
"shellbell": patch
---

In Herdr, a prompt you cancel with Esc before Claude Code answers leaves Chat a couple of seconds after Claude goes idle, as it leaves the conversation in the terminal. It comes back if Claude answers it after all. Terminals that don't report Claude's state, such as tmux and iTerm2, keep showing it.
