---
"shellbell": patch
"@shellbell/mobile": patch
---

A file that hangs while it is read, such as one on a disconnected network share or a cloud file still downloading, now gives up after 15 seconds with a message to try again, instead of leaving other files on the computer unable to open. A log still being written to opens without "The file changed while it was loading": a long log keeps loading as it grows, and a short one is loaded again once before the viewer says it changed.
