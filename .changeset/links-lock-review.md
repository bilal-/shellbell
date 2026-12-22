---
"shellbell": patch
"@shellbell/mobile": patch
"@shellbell/protocol": patch
---

A link Shellbell won't open now says so instead of opening in the phone's browser, and Chat no longer makes a link of an address with a backslash, a hidden user name or a control character in it. Every way of writing the computer's own loopback address (any `127.x.x.x`, `127.1`, `localhost.`, `[::ffff:127.0.0.1]` and other spellings of `[::1]`) opens on the computer, not on the phone. Link words, the "Open link?" address and the waiting card no longer carry bidirectional characters that could make them read as something else. A file link opened while App Lock is on waits for the unlock before reading anything from the computer. For a request taller than the terminal, the waiting card points to the step above only when Chat holds it whole, and otherwise asks you to read it in the terminal before answering.
