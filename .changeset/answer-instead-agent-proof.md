---
"shellbell": patch
"@shellbell/protocol": patch
---

When you answer an agent's "No, and tell it what to do differently" from Chat, your words are typed only into the agent's own message prompt, and only after a fresh check that the agent is still running there. If the agent quits right after the No, your words are never typed into the terminal's shell.
