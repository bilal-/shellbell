# Design decisions and security boundaries

Shellbell mirrors and controls existing terminal sessions. Processes, shells and
working directories stay on the computer; the phone presents output and sends
input to the selected session. This page records the current design. Detailed
message schemas belong to [the protocol reference](../protocol.md), and qualification
belongs to [the release checklist](../before-first-release.md).

## Component authority

| Authority | Owner | Boundary |
| --- | --- | --- |
| Wire formats, crypto and limits | `packages/protocol` | Shared by endpoints and relays; no application imports |
| Terminal and host identity | `apps/agent` | Runs as the OS user who owns the terminal backends |
| Relay security and delivery policy | `packages/relay-core` | Routes ciphertext through explicit runtime ports |
| Runtime I/O and durable transactions | Cloudflare / Node relay adapters | Preserve domain operations atomically; no terminal decryption |
| Mobile identity and presentation | `apps/mobile` | SecureStore pairing state, local WebView output and native push receivers |
| Desktop lifecycle and power | `apps/macos` and the agent's native bridge | User-controlled service ownership; privileged power helper is a separate boundary |

See [the overview](README.md) for flows and [extensibility](extensibility.md) for
current constraints. A backend adapter does not need to change relay routing.
A new runtime must implement ownership, queue, transaction and recovery contracts.

## Existing sessions over outbound connections

The service discovers iTerm2, tmux and Herdr sessions on macOS. Linux currently
starts only tmux. Other terminal apps work through tmux when the shell actually
runs inside it; arbitrary desktop tabs are not automatically exposed.

Both devices connect outward to a relay. No incoming computer port or shared LAN
is required for the relay path. The relay is scoped by computer fingerprint, using
one Durable Object per computer on Cloudflare or one coordinator per computer in
the single-process Node runtime. It authenticates public identities and enforces
pairing and resource limits; it is not a shell host or terminal archive.

Normal mobile connections negotiate a secure-v2 WebRTC path using encrypted relay
signaling and move terminal records to a verified direct data channel. Coordination
sockets remain open. Direct failure pauses terminal access while fresh encrypted
relay coordination and bounded direct retries recover the connection. The relay
never carries terminal records.
[Direct transport](direct-transport.md) and [its wire profile](direct-transport-wire-v2.md)
define identity binding, key confirmation and route commit.

## Pairing and cryptographic domains

Endpoints have persistent Ed25519 and X25519 identity material. A temporary QR
contains the public computer identity, relay URL, gate token and a separate pairing
secret. The relay receives a gate hash, not that secret. The phone verifies the
computer fingerprint and the owner approves the phone identity, comparing the
fingerprint shown on both devices. Each side signs its X25519 pairing key with its
Ed25519 identity, so knowing the QR secret is not enough to substitute a key. Pairing grants
control of sessions exposed by that OS user, not just permission to receive alerts.

Legacy terminal transport uses pairing-derived, per-connection keys with fresh
endpoint nonces, authenticated sequence numbers and XChaCha20-Poly1305. Secure v2
adds a fresh Noise handshake for each relay session and direct candidate, explicit
key confirmation and a durable per-pair version floor. Native DTLS certificate
verification binds the direct transport to authenticated signaling. ICE or a
fingerprint copied from SDP alone is insufficient.

Notification keys are separately derived per pairing and enrollment generation.
Native receivers receive that derived key, not identity or pairing private keys.
AES-256-GCM boxes bind recipient, computer, generation, session and event; freshness,
replay, revocation and privacy settings are checked before presentation. See
[private notifications](../private-notifications.md) for the exact contract.

No feature may reuse keys, nonces, counters or domain separators across these
protocols. Computers and phones speak only secure v2; neither answers a v1 handshake, so
terminal data never crosses the relay. Independent secure-v2
security review and signed-device qualification remain release gates.

## Terminal correctness and bounded resources

The service converts backend screens to styled rows and cell widths. The phone
renders this model rather than attaching a new shell or interpreting the backend's
raw output stream. Remote terminal dimensions remain unchanged. Capture epochs,
subscription ownership and request IDs prevent late results from replacing newer
views. Bounded history retains explicit gaps and retention boundaries.

Screen delivery coalesces current state; it does not queue an unlimited transcript.
[Bounded stream records](../stream-history-records.md) and shared limits define
chunking, deadlines, cache ceilings and recovery. The xterm.js WebView uses bundled
assets and a local bridge; it opens no terminal network connection. See
[mobile presentation](mobile-terminal.md) and [renderer maintenance](../mobile-terminal-renderer.md).

Input, focus and session creation use a bounded per-pair outcome ledger. Duplicate
request IDs can join work or retrieve an acknowledgement across reconnects; a
restart or cache eviction can leave the result uncertain. Neither transport nor
UI automatically replays uncertain input. Backend acceptance is not command success.
Raw multiline input is not a guaranteed safe bracketed-paste operation.

The relay bounds frames, authentication, connections, handler work, send queues,
pairing and notification jobs. Terminal data is forwarded without durable replay.
Push claims and budgets are atomic, completion is fenced by generation and expiry,
and external provider work stays outside database transactions. Provider acceptance
can be followed by a lost local commit, so notification delivery is bounded retry,
not exactly once. [Relay storage](relay-storage.md) defines recovery behavior.

## Host ownership and local control

Identity, pairing and configuration state belongs to one OS user and selected
host. Private Unix sockets expose local diagnostics and runtime-bound mutations.
The Swift-to-Node bridge and Node-to-service local-control API have their own
versions; they are separate from the encrypted phone protocol.

Desktop service ownership is supervised by a private controller pipe. Quit or
owner loss removes Shellbell access without ending terminal jobs. Headless service
ownership belongs to launchd or systemd-user and survives the UI independently.
Conversion is explicit, durably recorded and reobserved after interruption.
Registration, startup preference, running process, local readiness, relay health
and backend readiness are distinct facts.

Ordinary keep-awake assertions belong to the desktop app. Closed-lid access uses
a separate root helper with authenticated XPC, fixed operations, expiring leases
and durable recovery. It never handles terminal content or pairing secrets.
Headless installation does not acquire power controls. See
[native lifecycle](native-controller.md) and [power qualification](../macos-power-helper-qualification.md).

## Registered local pages

[Pages](../apps.md) keeps local tools behind a loopback HTTP proxy. Registration
files and their directory chains must be owner-controlled; macOS ACLs are checked
in addition to modes. Literal argv launches run in an owned process group and
are stopped after the last viewer or service shutdown. A paired phone can invoke
whatever controls the tool exposes; this is trusted access, not a web sandbox.

Query-bearing startup addresses remain on the computer. Each phone/server
instance gets an in-memory cookie scope, cleared when the instance stops. The
phone sees the registered name and resolved address outside page content.
Catalogs, icons, HTTP and WebSocket records use only the encrypted direct route.
Icon chunks share its bounded web connection window. No new relay storage or
plaintext tool metadata is introduced.

## Files opened from Chat

Chat turns file paths the agent names into links to a read-only viewer. The phone
asks for one bounded piece at a time (`file.read`); the computer resolves `~` and
relative paths against the session's known folder, opens the real path without
following a late symlink, and serves regular files only, checked on the open file
descriptor, so links to devices, pipes and sockets are refused. Pictures over
10 MB are refused before reading; text stops at 1 MB; a NUL byte makes a file
binary. There is no folder listing, and neither paths nor content are logged. A
paired phone already has a shell, so this adds a view, not a capability; but
Shellbell's own state and agent helper folders (identity, pairings, hook scripts)
are refused as `denied` by their real path, so a link whose label names a
harmless file, or a symlink in a repository, can't put the computer's keys on
the phone's screen. Pieces
travel only on the direct route and carry the file's version, so a file that
changes mid-transfer is reported rather than mixed; the phone loads it once more
from the start before saying so. A text file at or past the 1 MB limit is
versioned by its identity alone, so a log growing past what is shown still
loads, while a replaced or cut file still reads as changed. The computer serves
at most three reads at once across all phones, so a read stuck on a dead network
share can't take every one of Node's file threads; more are answered busy. A
read still waiting after 15 seconds, under the phone's 20, is answered failed
and gives its slot back; until the disk answers, that path is refused, and all
reads are while stuck ones hold three paths.

Markdown and HTML files open as pages, with their source one tap away. Links to a
line, and HTML past the 1 MB limit, open as source. A Markdown page uses Chat's own
renderer: its links and pictures are found from the file's folder, and pictures on
the web are named rather than fetched, so opening one contacts nobody. An HTML page
is untrusted: it runs in a WebView with no bridge to the app, no kept storage and
no file access. Its scripts could read what the phone writes into it and send it away:
a content policy doesn't cover every way out, such as a preconnect or a call between
browsers (WebRTC). So a page opens with its scripts off, in the WebView and in a policy
ahead of the file's first character, and with its frames and link hints disabled, until
the person reading taps Turn on; it then has scripts and the web. It can go somewhere
else only just after a touch, once for each. A patch to the WebView library (`patches/`)
makes Android say which frame is going somewhere, and refuse when the app gives no
answer in 1.5 seconds. Before it loads, the phone writes in the style sheets, scripts and pictures it names, but
only files of those kinds, by their real paths, in the page's own folder or below;
a page can't obtain a key or a `.env` by calling it a script, and one at the top of
the disk gets nothing. Its address is under
the reserved `file.shellbell.invalid`, so its links come back to the app: a file
opens in the viewer, and a web address is shown and confirmed first.

## Threat boundary

| Threat | Intended defense or limit |
| --- | --- |
| Network interception | WSS admission plus endpoint-authenticated content encryption |
| Relay reading terminal content | Pairing/terminal keys remain on the endpoints; relay routes ciphertext |
| Malicious relay substitution or replay | Pairing identity checks, authenticated counters and fresh session context; secure v2 adds signed pair-scoped revocation and downgrade prevention |
| Relay withholding data or revocation | Availability cannot be guaranteed; v1 revocation relies on relay authority, and signed v2 proofs still need delivery |
| Resource abuse | Bounded core admission and queues plus operator-owned ingress protection |
| Someone holding an unlocked phone | App Lock, on by default once paired, asks for the OS biometric or passcode at launch and after the chosen time away, covers the app switcher and refuses terminal control below the UI while locked; turning it off needs that authentication |
| Compromised paired endpoint or OS account | Outside the confidentiality boundary; that endpoint can read and control its sessions |
| Push provider or OS notification history | Private context is encrypted in transit; presentation and already-delivered alerts have platform limits |
| Unsafe upgrades or corrupt state | Preserve credentials, refuse ambiguous ownership, validate durable fields and recover through verified backups |

Encryption does not hide IP addresses, fingerprints, pairing relationships, timing,
frame sizes, computer names or push routing metadata from the relay. Self hosting
changes who operates that metadata store; it does not establish an independent
security audit or organizational access-control policy. [PRIVACY.md](../../PRIVACY.md)
owns the complete data inventory; [SECURITY.md](../../SECURITY.md) owns reporting.

## Release and operational decisions

Computer, relay and mobile have separate release lines. Android and iOS share a
mobile semantic version, while native build numbers and protocol versions have
separate rules. [Versioning](../versioning.md) defines changelogs and compatibility.

Operators own TLS, credentials, access, storage, monitoring, backups and target-host
qualification. The Node reference runtime uses one process and a private local
SQLite volume; multiwriter replicas and automatic Cloudflare migration are not
supplied. [Self hosting](../self-hosting.md) and [adapter contracts](../relay-adapters.md)
explain deployment and extension requirements. Capacity examples are arithmetic,
not measured user guarantees.
