---
"shellbell": patch
---

`shellbell agents setup` no longer adds agent helpers when Shellbell's folder sits under one other people on the computer can change, such as `/tmp`, and says why. Your agents' settings point to those helpers for good, so once such a folder was cleaned, someone else could have put their own script in the helper's place. The usual `~/.shellbell` is unaffected.
