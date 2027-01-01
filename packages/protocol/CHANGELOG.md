# @shellbell/protocol

## 0.8.0

### Minor Changes

- A long agent thread loads whole and you can scroll to its start. Chat keeps the messages you already loaded through a reconnect, a long time away and a visit to Terminal, and comes back to the place you were reading. A page of earlier messages that didn't arrive is asked for again, a thread with one very long reply loads, and one chat's messages are never shown above another's. When a reply arrives while you read further up, Chat says so and "Go to latest message" takes you there, in a long chat too.
- Files an agent names open as you would read them. PDF files open in a viewer with pinch zoom and many pages to a screen. Markdown files are drawn as READMEs are written, with tables, pictures, badges and links that open other files, and HTML files open as pages. Markdown and HTML offer Rendered and Raw side by side, with Rendered first. An HTML page stays offline with its scripts off until you turn them on, and a page is never given the camera or the microphone. A file that was loading when the connection dropped carries on by itself.
- A waiting agent's question shows in Chat straight away, without waiting for the terminal to load, in a more compact card. After you answer, the session list and Chat stop saying the agent waits for you; the question closes once the agent's own input box is back, and it is shown again if the agent asks the next one. A question and the words you typed for it are kept through a dropped connection, and Return on a physical keyboard sends the typed answer.

## 0.7.0

### Minor Changes

- 59949bd: Chat makes web addresses and file paths tappable. A web address asks before it opens, and one on your computer opens through Pages. A file the agent names, such as `src/app.ts:12` or `~/notes.md`, opens in a read-only viewer: text jumps to its line, and PNG, JPEG, GIF and WebP pictures fit the screen. Folders, missing files and files Shellbell can't show say why in plain words.

### Patch Changes

- d24d009: When you answer an agent's "No, and tell it what to do differently" from Chat, your words are typed only into the agent's own message prompt, and only after a fresh check that the agent is still running there. If the agent quits right after the No, your words are never typed into the terminal's shell.
- 69a1887: A link Shellbell won't open now says so instead of opening in the phone's browser, and Chat no longer makes a link of an address with a backslash, a hidden user name or a control character in it. Every way of writing the computer's own loopback address (any `127.x.x.x`, `127.1`, `localhost.`, `[::ffff:127.0.0.1]` and other spellings of `[::1]`) opens on the computer, not on the phone. Link words, the "Open link?" address and the waiting card no longer carry bidirectional characters that could make them read as something else. A file link opened while App Lock is on waits for the unlock before reading anything from the computer. For a request taller than the terminal, the waiting card points to the step above only when Chat holds it whole, and otherwise asks you to read it in the terminal before answering.
- a1523e3: On a question that takes several choices, you can now type your own answer for "Type something else" in the card, and it is sent with the boxes you ticked. Before, the card told you to answer that part in the terminal.

## 0.6.0

### Minor Changes

- Add the negotiated `web-v1` capability, optional registered-app catalog and
  bounded web-stream/icon messages for encrypted direct transport. Existing
  supported clients can ignore the additional catalog and capability.

## 0.5.0

### Minor Changes

- 1dc762c: Chat on the phone opens right, stays right and never loses a message.
  
  - Each agent session now says whether its chat can be shown before you open it: found, not
    started yet, or not available and why. A new agent's first message can be sent from Chat.
  - A message sent from Chat is checked on the computer just before it is typed: if the agent
    changed, quit, is waiting for an answer or its screen can't be checked, nothing is typed and
    the phone says why.
  - An open chat does no work while nothing changes: no identity checks, folder scans or frames
    while idle, where it used to make several a second. A new message is sent as soon as it is
    written, and a chat on screen takes turns with terminal output instead of waiting behind it.
  - A Herdr pane opening or closing no longer resets every open chat; the chat reopens as soon as
    Herdr settles, with its first page straight after.
  - Messages Claude has queued while busy are reported beside the conversation.
  - New Claude bookkeeping records and agent versions newer than tested no longer show warnings
    in Chat; `shellbell doctor` mentions newer agent versions instead.
  - A new session from the phone opens as a tab in a window or workspace already showing on the
    computer, in Herdr, tmux and iTerm2, and falls back to a new window when none shows. Herdr
    splits work from the phone. The computer tells the phone where each one opened, so its
    notice no longer guesses, and iTerm2 hosting tmux or Herdr opens a new window if its front
    window closes as the tab opens.

## 0.4.0

### Minor Changes

- fd747b5: TURN is now optional on each computer. It stays on by default; turning it off
  (Mac app Settings → General → **Allow TURN fallback**, or
  `shellbell config set turn off`) keeps terminal data off TURN servers:
  
  - The computer tells the relay when it signs in, and the relay gives none of
    that computer's phones TURN servers, clearing any a phone already holds before
    announcing the computer. The relay confirms this in `auth-ok`; with an older
    relay the computer logs a warning.
  - The computer requests no TURN servers and accepts a connection only when it
    can show the route is direct, rechecking while it stays open.
  
  Phones on networks that block direct connections, and some routes through
  strict NATs, cannot reach a computer with TURN off. Older clients and relays
  ignore the new fields.

## 0.3.0

### Minor Changes

- 94ed8a4: Behaviour change: the relay no longer carries terminal data. Terminal screens,
  history, typing, the computer's hello and its session list only travel over the
  direct WebRTC connection; the relay carries sign-in, pairing, connection setup
  and notifications. With no direct connection the terminal stays paused while the
  devices keep retrying, and the phone's "Use relay temporarily" choice is gone.
  Both the computer and the phone refuse terminal data on the relay route, and the
  computer no longer answers the older v1 protocol at all, so a phone app from
  before secure v2 must be updated before it can connect.
  
  Private notifications are enrolled over the direct connection too, so a phone
  that cannot connect directly receives generic notifications until it does.
- ca05da9: Add a TURN fallback for networks that block direct WebRTC connections. A relay
  configured with TURN gives signed-in computers and phones short-lived TURN servers
  when they sign in and on request (`ice-refresh` / `ice-servers`), and each new
  WebRTC attempt uses them alongside STUN. The TURN server only forwards the
  encrypted data channel; terminal data stays end-to-end encrypted and never goes
  through the relay. The Cloudflare relay issues 24-hour Cloudflare TURN credentials
  when the `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` secrets are set; without them, and
  on the Node relay, devices keep using STUN only. Older clients ignore the new
  sign-in fields.

### Patch Changes

- Fix reliability problems found in a whole-repository review:
  
  - The relay answers every sign-in: one waiting for TURN credentials could be left
    signed in without a reply, and an unanswered TURN provider held up later
    sign-ins; it now waits at most five seconds.
  - The Cloudflare and Node relays decode stored notification jobs the same way, so
    a corrupt saved job fails closed on both.
  - A pairing QR code allows five requests even across a computer reconnect, and a
    confirmation already waiting still completes.
  - A failed pairing save no longer erases a phone's notification enrollment.
  - Two first starts at once keep one computer identity instead of overwriting it.
  - A relay URL too long for a pairing code is refused when it is saved.
  - A tmux screen showing a line that looks like tmux's end-of-reply marker no
    longer cuts a capture short or disconnects tmux.
  - Concurrent iTerm2 reconnects share one connection, so a closing socket no longer
    fails requests on the healthy one.
  - During an interrupted conversion, Mac Settings reads and saves the service's
    actual state directory.

## 0.2.0

### Minor Changes

- 5202bd4: Add owner-enabled local terminal adapters and an encrypted capability catalog.
  On macOS, offer new tmux or Herdr sessions in Ghostty or iTerm2, including cold
  startup. Preserve built-in creation for older phones, fence retired adapter
  results and keep healthy session discovery available during adapter failures.

## 0.1.0

### Minor Changes

- 874b3ae: Add optional encrypted terminal mouse clicks for Herdr with a matching CLI/server
  version 0.9.3 or newer. Mobile Mouse mode accepts acknowledged live-cell taps,
  leaves history scrolling local, and disables input during connection pauses.
  The host checks the current pane grid, refuses takeover, releases control after
  each click and never replays a failed request.
- 279b85f: Move terminal interaction and loaded history into xterm.js. Add history search,
  touch selection, styled copy, exact encrypted terminal input and host-native
  paste. Remove native raw-input text diffing and hide phone keyboard accessories
  when a physical keyboard is attached. Older hosts retain command composition.

### Patch Changes

- 3a94500: Reject oversized clipboard and raw input before sending any associated Enter or deletion keys. Check the complete encoded message, including multibyte text, and show a local size error.

## 0.0.2

### Patch Changes

- 9084eb1: Enable direct WebRTC negotiation in normal mobile connections. Pause terminal input and streaming until a direct route commits, including after direct loss; relay terminal traffic requires an explicit temporary choice. Keep relay signaling and notification enrollment available while the terminal is paused. Show the committed route and connection/retry progress in the app.
  
  Preserve keyboard visibility when tapping or scrolling terminal quick keys so the first tap reaches the key.
- 9084eb1: Move Settings to a header gear, add light branding and native version/build information,
  and remove the donation link. Explain automatic terminal scaling and disable manual
  font controls while it is active. Show supported terminal apps in a session picker
  with connection guidance, avoiding Android's native alert button limit.
  
  Advertise installed terminal backends separately from connected ones. A phone can
  launch iTerm2, start tmux's first session, or start Herdr's headless server and first
  workspace. Keep startup requests bounded and preserve existing target validation.
