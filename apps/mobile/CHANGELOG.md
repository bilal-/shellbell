# @shellbell/mobile

## 1.5.0

### Minor Changes

- A long agent thread loads whole and you can scroll to its start. Chat keeps the messages you already loaded through a reconnect, a long time away and a visit to Terminal, and comes back to the place you were reading. A page of earlier messages that didn't arrive is asked for again, a thread with one very long reply loads, and one chat's messages are never shown above another's. When a reply arrives while you read further up, Chat says so and "Go to latest message" takes you there, in a long chat too.
- A phone or tablet that can't scan can pair by pasting the code: `shellbell pair --code` prints it as one line, and the Mac app's pairing window has Copy Code. The pairing screens say where the code comes from and what to do next, a failure says what happened, and the first question about notifications can wait. A pairing code stops working when the window that showed it closes.
- Files an agent names open as you would read them. PDF files open in a viewer with pinch zoom and many pages to a screen. Markdown files are drawn as READMEs are written, with tables, pictures, badges and links that open other files, and HTML files open as pages. Markdown and HTML offer Rendered and Raw side by side, with Rendered first. An HTML page stays offline with its scripts off until you turn them on, and a page is never given the camera or the microphone. A file that was loading when the connection dropped carries on by itself.
- A waiting agent's question shows in Chat straight away, without waiting for the terminal to load, in a more compact card. After you answer, the session list and Chat stop saying the agent waits for you; the question closes once the agent's own input box is back, and it is shown again if the agent asks the next one. A question and the words you typed for it are kept through a dropped connection, and Return on a physical keyboard sends the typed answer.
- Shellbell stays connected when you look at another app for a moment and come back, on iPhone, iPad and Android, instead of reconnecting each time. A signal that drops for a second or two no longer shows on screen at all, and the terminal keeps its last picture up while a longer reconnect rebuilds it. When the internet returns, the phone dials again at once rather than waiting out a timer, and on Android it keeps its connection when the phone moves to Wi-Fi or when Android pauses the app's timers. A computer that never finishes the secure session is tried less often, and the phone says when a silent computer may be asleep.
- On an iPad or Android tablet, the session list stays beside the open session and uses the screen's width: busy agents are listed on the home screen, settings sit in one readable column, and the app's words say iPad or device rather than phone. The pairing screens keep their shape on tablets and at large text sizes.

### Patch Changes

- Chat and Terminal do less work while an agent is busy: a new step redraws only the rows it changed, replies are parsed once, and terminal output that changes nothing on screen draws nothing. The computer service stays quiet when idle, and sends less terminal history after a slow connection couldn't take all of it.
- The screen stays above the keyboard after you leave the app with the keyboard up and come back, and through sheets opened over each other. A physical keyboard types into Chat without a tap first, and Shift+Return starts a new line. Screen readers hear questions, results, replies, pairing steps and connection states, tables are read by their cells, and text stays whole at the system's largest sizes. On Android, Back is handled by Shellbell itself.
- The terminal shows its screen first and loads its history after it, and it starts only when you first look at it rather than under every chat. Older lines load when you scroll up past the first one, by touch, wheel or trackpad. Terminal keys that are held up or never left the phone say so, a draft that was not delivered is kept, and a terminal page the system stopped restarts without a tap.
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @shellbell/protocol@0.8.0

## 1.4.0

### Minor Changes

- 59949bd: Chat makes web addresses and file paths tappable. A web address asks before it opens, and one on your computer opens through Pages. A file the agent names, such as `src/app.ts:12` or `~/notes.md`, opens in a read-only viewer: text jumps to its line, and PNG, JPEG, GIF and WebP pictures fit the screen. Folders, missing files and files Shellbell can't show say why in plain words.

### Patch Changes

- f649d43: Antigravity in Chat now shows what its terminal shows: each command by its command line, marked failed when it exits with an error; edits and new files as a diff with their added and removed line counts; its step list as a checklist; whole error and quota messages; when a reply was interrupted, a tool was cancelled or permission was denied; and when you switch models.
- 8e12f5c: Chat is easier to read. Your messages and the agent's replies use the phone's own font, a little larger and with more space between lines, while code, tables, diffs and tool steps keep the terminal font. A code block's copy button sits in its corner instead of on a row of its own. A single tool step between replies shows as one quiet line, and only two or more steps share a card. The button that jumps to the latest message sits at the right edge with a solid background.
- e833c8b: Chat is easier to use with a screen reader and with a thumb. A work card reads out the step
  that is running, how long it has run, how many more are running and what runs in the
  background. Tool steps and notices take a full-size tap while staying compact. When the agent
  asks a question on its menu, only the question the card below is answering shrinks to one
  line; earlier questions stay whole. The todo list updates in place instead of arriving again as
  a new message, and a copied code block or reply shows the check for a moment, then goes back
  to its copy control.
- 6dfe334: A file that hangs while it is read, such as one on a disconnected network share or a cloud file still downloading, now gives up after 15 seconds with a message to try again, instead of leaving other files on the computer unable to open. A log still being written to opens without "The file changed while it was loading": a long log keeps loading as it grows, and a short one is loaded again once before the viewer says it changed.
- 3d10038: When an agent goes idle, the phone no longer throws away the older terminal rows you scrolled through. The agent's history from Herdr now joins below them without repeating rows. If the two can't be lined up, a dim line marks where rows may be missing, and you keep your place when you are scrolled up. After a reconnect, the phone also drops the gap line when the screen lines up with the rows it already has, and notices about lost rows take one line instead of two.
- 69a1887: A link Shellbell won't open now says so instead of opening in the phone's browser, and Chat no longer makes a link of an address with a backslash, a hidden user name or a control character in it. Every way of writing the computer's own loopback address (any `127.x.x.x`, `127.1`, `localhost.`, `[::ffff:127.0.0.1]` and other spellings of `[::1]`) opens on the computer, not on the phone. Link words, the "Open link?" address and the waiting card no longer carry bidirectional characters that could make them read as something else. A file link opened while App Lock is on waits for the unlock before reading anything from the computer. For a request taller than the terminal, the waiting card points to the step above only when Chat holds it whole, and otherwise asks you to read it in the terminal before answering.
- a1523e3: On a question that takes several choices, you can now type your own answer for "Type something else" in the card, and it is sent with the boxes you ticked. Before, the card told you to answer that part in the terminal.
- Updated dependencies [d24d009]
- Updated dependencies [59949bd]
- Updated dependencies [69a1887]
- Updated dependencies [a1523e3]
  - @shellbell/protocol@0.7.0

## 1.3.0

### Minor Changes

- 3622067: Answer an agent's questions from Chat. When Claude Code or Codex waits on a menu, such as approving a command, the waiting card shows the whole dialog with a button for each choice; the computer types the choice only while that dialog is still on screen, and otherwise says the question changed and sends nothing. Codex's questions that don't block show in Chat, and a tap on a choice sends it as your reply. Answers need computer 0.18 or newer.
- b589416: Open registered Apps, including Sous, and local web previews on iPhone and iPad through the existing encrypted direct connection. The iOS native bridge bounds socket buffering, uses platform transport encryption and gives each WebKit visit a private data store.

### Patch Changes

- 6eb4597: Take Expo SDK 57 patch releases.

## 1.2.1

### Patch Changes

- Keep local Firebase configuration paths private and retain iOS debug symbols with private release diagnostics.
- a48e296: Reconnect automatically when a computer stops answering on a direct connection, even when WebRTC still reports that it is open. This helps recover after a Wi-Fi outage, network switch, or VPN disconnect on the computer.

## 1.2.0

### Minor Changes

- Add per-computer **Agents**, **Terminals** and conditional **Apps** tabs. Apps
  appears only when the computer advertises compatible registered applications.
- On Android, open plugin apps and confirmed localhost previews inside Shellbell,
  including internal links, live updates and recovery after reconnecting. A
  compatible computer service is required; older supported services retain
  terminal and chat access. Apps remains disabled on iOS.
- Let theme-aware pages follow Shellbell's dark interface through the standard
  browser color preference. Registered apps omit redundant address subtitles;
  ordinary previews retain their address and computer context.

### Patch Changes

- Ask once for agreement to the revised Terms of Use, naming Miambi as the
  project relay's pro bono host in that role only.
- Update the internal protocol dependency to 0.6.0.

## 1.1.0

### Minor Changes

- Scrolling back through a long Chat conversation asks for earlier messages two screens before the top, so they are usually there before you reach them. Expo SDK 57 patch updates.

## 1.0.0

### Launch candidate changes

- Open Chat the right way every time. Each agent session says before you open it whether its
  chat is found, not started yet or unavailable and why, and the list's spoken hint says
  whether a row opens in Chat or Terminal. A new agent opens an empty Chat whose first message
  starts the conversation, and a slow chat waits on "Opening the chat…" instead of flipping to
  Terminal.
- Switch views from the header. **Show chat** and **Show terminal** sit beside the session menu,
  and the phone remembers your pick for each session across restarts. When the agent exits the
  session shows Terminal and says so; starting the agent again brings Chat back.
- Never type into the wrong place from Chat. A message is checked on the computer just before
  it is typed, and if the agent changed, quit, is waiting for an answer or its screen can't be
  checked, nothing is typed and the phone says why.
- Go back to a chat instantly. A chat you left in the last two minutes shows its last rows, dimmed,
  until the computer catches up; they never show under a different conversation. Messages the
  agent has queued while busy are listed beside the chat.
- Keep each computer's sessions apart. A notification for one computer, tapped while another
  computer's list was open, could leave the first computer's agents on screen.
- Say where a new session opened: a tab in Herdr, tmux or iTerm2, a new window, or a split pane,
  as the computer reports it, naming the app that opened it.
- Update the private protocol dependency to 0.5.0 . These Chat changes need computer 0.15.0.

- Never open the wrong tmux pane from a notification. tmux gives its panes the same numbers again
  after it restarts, so a notification from before a restart could open a different pane. Now a
  notification names the tmux server that rang, and when that server is gone the phone stays on the
  computer's session list and says the terminal closed when tmux restarted.
- Say when your computer stops answering. A computer that went to sleep could leave its last screen,
  chat and session list looking current. Now, after 15 seconds without a word from it, the phone
  dims them, stops sending input and says the computer isn't answering and may be asleep. It clears
  as soon as the computer answers again. Older computers don't send what this needs, so they look
  as before.
- Say which terminals your phone can show. An empty session list, and a short line below the list, explain that the phone shows iTerm2 tabs and terminals running inside tmux or Herdr, so a plain Terminal or Ghostty tab needs tmux or Herdr inside it. A Linux computer names tmux only.
- Say plainly when a Mac has none of iTerm2, tmux or Herdr: Apple's Terminal only lets other apps see plain text and type whole lines, which isn't enough to use a terminal from your phone, so Shellbell needs one of them. When such a Mac can't open a new session, the phone says to install iTerm2, or tmux or Herdr with Ghostty, instead of suggesting an update.
- Explain Terminal mouse in the session menu, as Chat, Terminal and Reading view are, and show no task for Pi's own `π - folder` title.
- Open Gemini CLI and Antigravity sessions in Chat, like Claude Code and Codex, with Gemini's own markers and colours. Terminal stays one tap away.
- Open the Agents and Terminals lists at the top. A group header added above the first row no longer pushes the list part-way down, so the first terminals are never hidden.
- Call the readable view of a coding agent's session Chat, and say what each view is for: Chat shows the whole session sized for your phone, Terminal shows exactly what's on your computer's screen, and Reading view shows the terminal's text as paragraphs that fit your phone. When a session's full history isn't available, the phone says how to set it up on the computer.
- Keep the session lists still under your finger. Rows don't move while you touch the list, and a tap that lands just as rows moved opens nothing, so a burst of updates after a weak connection recovers can't turn a tap into a different session.
- Never reopen a session on a different terminal. When a session ends and its name comes back, the phone reopens it only if it is the same terminal. A restarted tmux server reuses pane names, so the phone now checks which server a pane belongs to.
- Update WebRTC to M155 (react-native-webrtc 155.0.1, from M124), picking up two years of
  WebRTC and BoringSSL security fixes. The direct connection's handlers use WebRTC's typed
  events; nothing else changes for the connection.
- Show how a direct connection travels. Tap Direct above the session list to see whether it
  runs peer to peer on your network, over the internet, or through a relay server that can't
  read it (and over UDP, TCP or TLS), its round trip, and how long it took to set up.
- Add an Agents view to each computer. A switch above the session list shows either the
  sessions running a coding agent or every terminal. Agents lists those waiting for you
  first, then working ones, then the rest by recent activity, with how long each has been
  in its state and a count of agents waiting for you on the switch. An agent whose terminal
  can't report its state says so instead of looking busy. The phone remembers your choice
  for each computer.
- Credit every library the app ships. Settings → Open-source credits now lists the
  JavaScript packages in the app, its native modules, and the Android or iOS libraries the
  build includes, about 190 projects, each with its full licence text and a search box.
  The list is generated from what the app ships and checked in CI, so it stays current.
- Draw Android icons from the terminal font's Material Design glyphs, which the app
  already ships, instead of a separate 1 MB icon font. iOS keeps SF Symbols.
- Make the app about 3 MB smaller once installed. The terminal reuses the font the app
  already ships for its own text instead of carrying a second copy.
- Make the Android app about 5 MB smaller. The pairing scanner uses the barcode model from
  Google Play services instead of a bundled copy for every architecture; Play services
  fetches it when the app installs.
- Say how to see Codex sessions as a conversation. When the computer can't tell which Codex
  conversation a terminal shows, the header says so, and choosing Conversation explains
  the one command to run on the computer.
- Make Conversation read more like the agent's own screen. Replies no longer carry a
  `[copy]` line: long-press a reply to copy it, and its marker turns into a check for a
  moment. Tool work shows the agent's status dot, green when done and amber on failure,
  with `[+]` to open it, and every block sits one blank row apart. Markdown tables are
  drawn with box lines and fitted to the screen, and code or links inside bold text are
  styled instead of showing their backticks.
- Open Claude Code and Codex sessions straight into Conversation. While the computer works
  out which conversation a session is showing, the view says it is opening instead of
  showing the terminal first; if that takes more than eight seconds, or the computer says
  Conversation isn't available, the terminal shows.

- Match Conversation's text to Terminal. It follows the same font size setting, row height
  and marker width, with one blank row between blocks as in the agent's own screen.
- Rework the pairing scanner. The camera runs only while scanning and turns off once a
  code is read; a card shows the computer's name and fingerprint. A code that isn't a
  pairing code is noted over the live camera, which keeps scanning, and an expired code
  is caught before connecting. Each problem names what went wrong with one next step:
  **Try again** reuses the code at most twice, and only before the request reached the
  relay; a pairing approved on the computer but not saved can be saved again without a
  new request; an already paired computer opens directly. Choosing **Pair computer**
  accepts a custom relay shown on the card, with no second prompt.
- Reset the pre-launch marketing version to 1.0.0. This candidate includes all
  earlier 1.1.0 beta changes and the terminal framing fix below. Existing internal
  builds and tags retain their original version and build identities.

- Frame smaller host terminals in the center horizontally while keeping their top
  edge steady. Output reaching the final row no longer moves the grid down the
  screen. Preserve history scrolling through the surrounding margins, horizontal
  panning for larger grids, selection and terminal mouse coordinates.

- Mark each agent in the session list with a badge in its own colour, and use its
  proper name, such as Antigravity for `agy`, in place of a generic sparkle.

- Open each agent in the view that suits it. Claude Code and Codex sessions open in
  Conversation, because their terminal keeps no history to scroll back through.
  Antigravity and plain shells open in Terminal, with Conversation one tap away.

- Lay out Conversation like a chat. Your messages are bubbles, agent replies render
  Markdown (lists, code blocks with Copy, links that show their address first), and the
  tool steps between them fold into one line such as "Ran 4 commands, read 2 files" that
  opens to each step and its output. A running agent shows its current step. Earlier
  messages now load as you scroll up, without tapping.

- Show that a session is waiting for you in the keys row instead of a taller
  panel, so the terminal no longer jumps when an agent starts or stops waiting.
  The row leads with a Waiting label, then Esc, the arrows and Enter. Answer
  chips read from the screen are gone until the computer can check that the
  prompt they answer is still showing.

## 1.1.0

- Drain pending terminal parser work when changing views, preserve selection when
  a stale raw reset is rejected, and clear a raw-renderer error once a fresh seed
  has recovered. A stalled raw renderer offers reload after ten foreground seconds.

### Internal candidate changes

- Keep the terminal viewport steady while received output catches up with rendering; ordinary progress stays in the session header instead of inserting a row above the terminal. Paused output shows its reason and recovery controls over the existing Terminal view without resizing it.
- Align Expo 57.0.31, expo-network 57.0.3, expo-notifications 57.0.24 and expo-router 57.0.29 with the SDK compatibility matrix, including the xcode 4 project-generation dependency.

- Keep bounded terminal scrollback across compatible reconnects and renderer reloads, load proven older native pages, and preserve the visible terminal when an older prefix is evicted. Gaps and retention limits remain visible.
- Add a Conversation view for supported Claude Code and Codex sessions after the computer owner enables **Show agent conversations**. Older conversation pages load separately from terminal history; unsupported or unbound sources stay in Terminal.
- Group the **+** menu by terminal engine, then choose an available desktop app and **Fit phone**, **Custom**, or **Computer default** size. Dimensions are requests that the desktop app may adjust; existing windows are unchanged.
- Make touch flicks scroll with momentum and stop on a new touch. Keep terminal keys accessible when dismissing contextual replies, including Shift + Left.

- Make waiting actions match the prompt: honor displayed menu reply keys, show
  Yes/No only for explicit y/n prompts, and otherwise offer navigation and
  Shift + Left. Keep Enter visible, retain navigation, and restore keys after a reply.
- Fix native startup by keeping browser-only terminal rendering code out of the
  phone's retained-stream imports.
- Remove the lock overlay after unlocking so an invisible native modal cannot
  block navigation or terminal controls.
- Keep arrow keys ahead of letter shortcuts when selecting Shift, Ctrl or Alt in
  the terminal key row.
- Retain bounded terminal history across compatible reconnects and renderer reloads, with visible boundaries when output continuity cannot be proven. Show Catching up, Paused with a reason, and Ended; retry delivery stalls while the view is active. Keep malformed output paused for explicit retry. Herdr history replacements and phone memory limits are labeled.
- Use source-backed cursor and alternate-screen facts for inferred replies and Live keys, while preserving conservative secret-prompt masking in Herdr raw and snapshot views.

- Close the contextual waiting replies to restore all terminal keys, including
  Shift + Left, without sending an answer. The close control stays available in
  compact panes and while disconnected.

- tmux and Herdr sessions stream as the terminal's own output when the computer supports it,
  so the phone's terminal (xterm.js) handles scrolling, history and full-screen programs
  itself, with nothing stitched from snapshots. A waiting agent's numbered choices still
  appear as buttons. Answers the terminal gives to programs' queries are
  never typed into the shell. Reading view, older computers and other terminals keep using
  snapshots, and a stream the computer cannot keep up falls back to them on its own.
- A computer's session list says when a terminal needs a step on that computer, such as
  "iTerm2 needs one more step on your Mac", and where to do it.
- Update the private protocol dependency to 0.4.0. It adds the optional TURN
  setting's relay fields, which the phone does not use; phone behaviour is unchanged.
- Update the private protocol dependency to 0.3.0. The phone speaks only secure v2:
  terminal data travels only on the direct route, and TURN servers from the relay
  are used when a direct connection is blocked.
- Tapping the terminal no longer raises the phone keyboard or lets autocorrect
  type into the shell; the compose bar and Live keys field take typing.
- Tab no longer retypes a draft that is still being sent.
- A notification's pending session open no longer pulls you back after you move
  elsewhere.
- Update Expo to the latest SDK 57 patch releases.
- New output no longer rewrites the whole terminal while an omitted-history row
  is shown, which made the view flicker and jump.
- A Herdr workspace heading names the app showing it, such as `HERDR · web · in
  Ghostty`, and stays visible above a single session when it does.
- A new session opened from a session's menu appears in the app already showing that session,
  such as Ghostty, rather than always in iTerm2.
- When the computer cannot open a new Herdr session, New session and the session
  menu say why, such as a Herdr update or a version mismatch, instead of hiding it.
- History messages say what happened in plain words, such as "Some lines scrolled
  past unseen" and "The terminal changed, so older lines stopped loading".

- Talk to Claude Code and Codex from the command bar: their keys come first
  (Esc, arrows, Enter, ⇧Tab, 1–3, ^C), Return starts a new line, and an empty
  field's Send is Enter. A blocked agent's choices appear as large buttons.

- Give the terminal more of the screen: the session header shows the project,
  its status and a connection dot, and Reading view, search, text selection,
  terminal mouse and New session move into the session menu. Older history loads
  when you scroll to the top, a long press selects text, and Jump to live is a
  small corner button. The connection bar appears only while the terminal is
  paused.

- Load a session's output without tapping Retry output when its first screen
  arrives late, a transfer breaks or the connection pauses briefly. The phone asks
  again a few times before showing Output stopped.

- Keep the add buttons and the bottom of every screen above the Android
  navigation bar after going back from a session that had the keyboard open.

- Offer only new sessions that open in a terminal window on the computer: a new
  iTerm2 tab, then tmux and Herdr in iTerm2 or Ghostty. The options that started
  a tmux or Herdr session only the phone could see are gone, and the sheet shows
  the computer's reason when it refuses or closes a new session.

- Name sessions like Herdr's sidebar: the project (repository, folder or Herdr
  workspace) as the title, and the coding agent with its current task, or the
  folder relative to the home folder, underneath. Herdr groups show the workspace
  name. Task text is shown only in the live list and session menu.

- Type into a terminal through a command bar that opens by default, with a row of
  terminal keys above it that stays visible even when the keyboard leaves little
  room. Tab sends what you have typed so far and then Tab, so the shell can
  complete it. The phone keyboard no longer types into the terminal one key at a
  time; a physical keyboard still does.

- Add Live keys for vim, less, top and other full-screen programs: each key you
  type goes straight to the terminal, with Backspace and Enter working even on
  an empty field, and no autocorrect or predictions. Shellbell turns Live keys on
  by itself when a tmux session starts a full-screen program and off when it
  ends; tapping Live overrides that until the program changes.

- Offer Secret input when the terminal asks for a password or passphrase, and
  from the keys row at any time. The password is hidden while you type, sent
  once with Enter, and never saved to command history.

- Send just the key from the y and n reply chips, without Enter, so a prompt
  that reads one key does not get a stray Enter. Press Enter afterwards for a
  prompt that waits for a whole line.

- Keep text after a joined emoji with a skin tone, such as 👩🏽‍💻, on the row
  instead of cutting it off as if the emoji took four cells.

- Reconnect when the computer does not answer the first encrypted handshake within
  15 seconds, instead of staying on the connecting screen.

- Keep the connection and the open terminal when you leave Shellbell for less
  than five seconds, such as for a share sheet, a permission prompt or a quick
  app switch. After five seconds away the phone still closes its connections.

- Keep Use relay temporarily in effect until the connection closes or the phone
  changes network, so a direct route that works briefly and drops again does not
  pause the terminal and ask again.

- Keep the New session sheet open when the connection drops before the computer
  answers, and say so, so you can check the computer and try again. Shellbell
  never retries by itself, which could open two sessions.

- Leave out a session group's heading when it holds one session with the same
  name, such as HERDR · shellbell above shellbell.

- Show the Herdr, tmux or iTerm2 label on session rows only when the list mixes
  terminals.

- Let the session list scroll its last row clear of the floating + button.

- Stop covering session rows with a floating Terminal paused pill while the
  connection banner at the top of the list already says so.

- Show connection details with a chevron instead of a + that looked like New
  session.

- Call the key Enter everywhere, including the keys row and spoken labels for a
  Mac, and shorten the shell placeholder to Type a command so it fits beside the
  field's buttons on a narrow phone.

- Stop showing a second row of y, n, Enter and Esc under the keys row in a
  Claude Code or Codex session; a waiting agent still gets its large replies.

- Sign this phone's pairing key and require a computer that advertises key
  binding to sign its own, so someone who saw the QR and controls the relay path
  cannot substitute either key. While waiting for approval, show this phone's
  full fingerprint to compare with the computer; Settings shows it in full too.

- Add App Lock, on by default once a computer is paired. Shellbell asks for Face ID,
  Touch ID, a fingerprint or the device passcode at launch and after a chosen time
  away, hides terminals in the app switcher and refuses terminal input while locked.
  Turning it off requires a warning and the phone's own authentication.

- Ask for agreement to the Terms of Use before starting connections. Remember custom relay trust choices by address, and keep Terms and Privacy available in Settings.

- Update the private protocol dependency to 0.2.0; wire compatibility remains negotiated separately.

- Preserve loaded history and reading positions through stream recovery, and stop
  legacy history requests at the oldest retained row.
- Clarify direct typing and draft focus, retaining pending input per connection.
- Show owner-enabled terminal adapters and available desktop launch choices.
- Avoid redundant terminal repaints while scrolling and preserve the reading
  position when the renderer reloads.
- Notify reachable computers before closing an unpaired connection, including
  legacy pairings, while retaining durable revocation and local cleanup.
- Align Expo SDK packages and native build tools with recommended patch versions.

- Keep vertical history swipes working across the full terminal viewport after
  zooming in or out, including empty space below a smaller grid.

- Explain native terminal history read limits without an ineffective Retry
  action; keep already loaded history and live output available.
- Keep computer and session rows aligned and tappable when Android animations are disabled.

- Hide connection, history and selection toolbars while the software keyboard is
  open, keeping more terminal output visible without losing the draft or session.
- Adopt Expo's scene lifecycle for iOS 27 and compile Expo modules from source
  with the selected Xcode toolchain. Keep the app single-window.
- Keep native window and navigation backgrounds dark during adaptive display
  changes. Signed-candidate lifecycle, deep-link and notification qualification
  remains in the mobile QA checklist.
- Keep terminal notification links behind pairing and current-session checks
  during both cold launch and warm URL delivery.
- Use consistent settings controls and native monochrome keyboard icons. Improve
  touch targets, accessible labels and list spacing around system controls.
- Keep a visible route back to Computers and pass the selected session explicitly
  to native header actions.
- Keep all session actions reachable on Android, prevent duplicate requests and
  explain failed actions. Retry reconnects without starting a new pairing.
- Recover camera access through system Settings after permission denial, and give
  replacement toast messages their full reading interval.
- Keep a computer's notifications off when the switch is turned on and off again
  quickly, even if the earlier push token arrives last.
- Create only one phone identity on first launch when Settings opens before
  startup has finished saving it.
- Make Re-pair unpair the computer on this phone first, so scanning its QR code
  again completes pairing instead of asking you to unpair it.

### Minor Changes

- 6975e9e: Add one-use Shift, Ctrl and Alt controls to the terminal key bar, including Shift + arrows, Shift + Tab and modified letter buttons. Keep ordinary typing and keyboard focus in the native composer.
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
- Updated dependencies [3a94500]
- Updated dependencies [874b3ae]
- Updated dependencies [279b85f]
  - @shellbell/protocol@0.1.0

## Earlier 1.0.0 internal candidates

### Major Changes

- c5d0005: Prepare the shared Android and iOS launch release train as 1.0.0. Beta candidates
  use the same numeric marketing version with fresh platform build numbers and
  TestFlight or Play testing channels. Stable promotion requires qualification of
  the launch contract; the version bump does not publish or upload an app.

### Patch Changes

- 93cba0f: Read the mobile native version and both relay runtime version responses from
  their component package metadata. Keep the Cloudflare relay, Node relay and
  shared relay core on one release version.
- 9084eb1: Enable direct WebRTC negotiation in normal mobile connections. Pause terminal input and streaming until a direct route commits, including after direct loss; relay terminal traffic requires an explicit temporary choice. Keep relay signaling and notification enrollment available while the terminal is paused. Show the committed route and connection/retry progress in the app.
  
  Preserve keyboard visibility when tapping or scrolling terminal quick keys so the first tap reaches the key.
- 892bdf7: Keep bottom status rows from terminal applications visible in Live mode even
  when their cursor is higher on the screen. Preserve history reading positions
  and align short occupied grids above the input bar through viewport changes.
- Deliver internal mobile candidates through CI after the source passes checks.
  Reserve native counters from store history, verify artifact versions and store
  assignment, retain build diagnostics, and tag the exact source after both uploads.
- 1d43043: Reconnect paired terminal sessions when the phone switches between Wi-Fi and
  cellular. Pause attempts without a network, show offline state separately from
  computer and relay outages, and preserve unsent drafts without automatic replay.
- 9084eb1: Enable R8 code shrinking, optimization and obfuscation, plus unused-resource shrinking, in Android release builds. Preserve these settings across native regeneration and use the optimizing Android defaults.
  
  Run iOS prebuild and CocoaPods outside Fastlane's Ruby bundle while retaining
  native release configuration.
  
  Include the notification extension bundle name required by App Store validation.
  
  Check the accepted TestFlight build's encryption compliance and internal testing
  state before group assignment, with instructions to resolve blockers on that build.
  Allow an explicit encryption-documentation classification for local internal
  uploads; leaving it unset requires resolving the declaration in App Store Connect.
- 9084eb1: Move Settings to a header gear, add light branding and native version/build information,
  and remove the donation link. Explain automatic terminal scaling and disable manual
  font controls while it is active. Show supported terminal apps in a session picker
  with connection guidance, avoiding Android's native alert button limit.
  
  Advertise installed terminal backends separately from connected ones. A phone can
  launch iTerm2, start tmux's first session, or start Herdr's headless server and first
  workspace. Keep startup requests bounded and preserve existing target validation.
- 1d466c2: Keep screens above system navigation when the keyboard is closed. Add optional
  WebGL rendering with DOM fallback and native web-link opening. Provide explicit
  local build-and-upload commands for internal Play and TestFlight distribution.
- Updated dependencies [9084eb1]
- Updated dependencies [9084eb1]
  - @shellbell/protocol@0.0.2
