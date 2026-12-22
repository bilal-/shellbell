---
"shellbell": patch
---

Shellbell's Claude Code hook takes each event's time only from its own process, so an environment variable set by a project can no longer make it ignore later events and miss rings.
