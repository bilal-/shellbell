# Privacy

This notice describes how the unmodified Shellbell apps and reference relay
implementations handle data. Terminal content is encrypted between your paired
devices. Connection, pairing and notification metadata is needed to operate the
service.

The project relay and an independently operated relay are different services.
[Miambi](https://miambi.ai) hosts the project relay pro bono.
For questions about the project relay, contact [Bilal](https://bilal.sh).
If you choose another relay, its operator controls that deployment, its logs,
backups and handling of the metadata it receives. This notice does not establish
or guarantee another operator's practices. Read their privacy information before
connecting; the app cannot verify their server configuration or retention policy.

## End-to-end encryption

Terminal data sent between your phone and your computer: screen contents, history, typed input, session
titles, commands: is end-to-end encrypted with a per-connection key the relay never has. The
terminal data travels only over the direct WebRTC connection, or through a TURN
server when one is configured. The relay forwards only encrypted signaling and
control, which it cannot decrypt or inspect. See the [security boundaries](docs/architecture/design.md#threat-boundary) and
[direct transport protocol](docs/architecture/direct-transport-wire-v2.md) for the
design and its limits. Independent protocol review remains open. Encryption does
not protect a compromised device or prevent an authorized device from reading
and controlling its paired computer's terminals.

Private notification context is implemented in the current source. What an installed
client can display depends on its native build, enrollment and push configuration.
Do not infer device qualification from relay deployment; see
[architecture and rollout](docs/private-notifications.md).

Normal mobile connections also encrypt SDP/ICE negotiation inside the paired relay session. The two devices learn candidate network addresses and native certificate fingerprints needed for WebRTC. The relay sees encrypted frame lengths, timing and ordinary authenticated connection metadata. A committed direct route carries terminal ciphertext between the devices; the relay remains available for coordination, push and recovery. The native adapters use local candidates and Cloudflare STUN (`stun.cloudflare.com:3478`) to discover public network addresses. That STUN service sees the requesting device’s source network address and port; it receives no terminal content, pairing keys or encrypted signaling. When the relay issues TURN servers, devices that cannot reach each other directly send the same encrypted data channel through TURN; see [self-hosting](#self-hosting). Durable v2 floors are stored with each device's pairing record. Owner diagnostics retain frame-size counters, not terminal text or negotiation contents.

## Manual computer update checks

From computer 0.9.0, **Check for Updates** in Mac settings and
`shellbell update` contact the public GitHub API and official Shellbell release
assets only when requested. GitHub and its asset CDN receive ordinary request
metadata such as the source IP address, request timing and a Shellbell update-check
user-agent. Requests contain no pairing keys, terminal content, host identity,
notification context or GitHub authentication token. The checker keeps no update
history or persistent cache. A check fetches release metadata; app/archive downloads
require a separate explicit action: **Install and Restart** in Mac settings, the
download link, or a confirmed CLI installation. **Install and Restart** keeps the
downloaded installer in a private folder in the app's caches only until the new app
is checked and copied beside the current one, then deletes it; the replaced app goes
to the owner's Trash. Normal application startup and opening settings do not trigger
a check.

## App agreements stored on your device

The iOS, Android and Mac apps store the version of the Terms of Use you accepted
and when you accepted it. They also remember up to 64 custom relay addresses for
which you agreed to the relay trust notice, along with that notice's version.
These records stay in local app preferences. The apps do not send them to the
relay or include them in notifications. Clearing app preferences removes them.
Accepting the terms does not authorize additional data collection.

The apps ask again when a new terms version requires agreement. A different
custom relay address, a revised trust notice or a cleared record can also prompt
another relay confirmation. This records your choice, not a verification of the
relay operator. The [Terms of Use](TERMS.md) explain service responsibilities and
limits; this Privacy notice remains the data inventory.

## What the relay stores

The reference relay application stores the following categories. Hosting, proxy
and backup records are described separately below; modified deployments can
behave differently:

- Your computer's name, fingerprint, public key and first/last-seen timestamps.
- Paired phones' fingerprints, public keys, names and pairing/last-seen timestamps;
  newer clients also store a one-way identifier derived from the random pairing key.
- Native FCM/APNs tokens, provider, platform, APNs environment, registration generation,
  opt-in settings and supported notification features.
- Short-lived `push_accepted` deduplication records for accepted private notifications:
  an opaque event-derived ID, recipient phone fingerprint (`phoneFp`) and expiry.
- Temporary pairing gate hashes, expiry/admission counters, and active connection/session leases.
- Pending phone-signed revocation proofs and timestamps until the computer
  acknowledges deletion, including when it was online but did not acknowledge.
- Rate-limit counters, including opaque session identifiers, last-ring timestamps
  and bounded per-phone push-attempt timestamps, to stop abuse. Legacy fixed-window
  counters remain reservations until their old window expires.

Node stores these categories partitioned by computer, plus durable deadlines and
a separate SQLite ownership file. It does not persist socket attachments;
Cloudflare retains validated attachments for hibernation. Offline backups contain
pairing/identity metadata, tokens, deadlines, budgets and pending notification
ciphertext. Protect archives and define retention separately: live unpairing or
90-day cleanup does not erase backups, and restore can restore older pairings.

Terminal payloads are end-to-end encrypted, but authentication, pairing control,
connection/lease state and push metadata are visible to the relay. Notification
requests can include an event kind, opaque session identifier, exit code and duration.

Terminal envelopes travel only over the direct route; the relay never carries
them. Computers and phones refuse the older protocol that sent them through the
relay. The relay never receives their plaintext or the keys needed to decrypt them. It does not persist a terminal
transcript or archive ciphertext for later delivery. Session titles, commands,
output and typed input remain sealed between your phone and computer.

Notification reliability also retains short-lived jobs: random job/claim IDs, phone fingerprint
and registration generation, bounded counters, and admission/expiry/due timestamps. Before provider
acceptance, each job retains routing/event metadata and, for private delivery, an
opaque encrypted notification box. Acceptance deletes the job; there are no
provider tickets or receipt polls. At most 20 jobs per phone and 200 per computer persist, for at most one
hour from admission. Terminal outcomes, renewed registration, opt-out, foreground attention and
unpairing delete jobs sooner. A registration generation remains only while the phone is paired.
The journal never copies push tokens, computer names, rendered push payloads, terminal content,
raw provider responses or exception messages.

After provider acceptance deletes a private notification's job and encrypted box,
its separate `push_accepted` record prevents the same event from being resent. It
expires at the original job's expiry, at most one hour after admission, and expiry
cleanup deletes it. Renewed registration, opt-out and unpairing delete it sooner.
This bounded record of provider acceptance contains no notification content and
does not establish that a notification appeared on the device. It is not retained
as a permanent delivery history.

## Local Mac power observation

The Mac controller reads power source, lid state, its own IOKit sleep assertions,
the system sleep override and other processes’ idle/display assertion types and
levels. Aggregate status and freshness timestamps are held in memory; queried
assertion names and other processes’ identifiers are not retained or sent to the
relay. Shellbell does not inspect shell history or command text to detect power
changes. The administrator helper separately inspects console ownership and
recognized sleep-manager process names for conservative closed-lid eligibility;
this evidence stays local and is not command or activity history.

The controller and power helper also write local macOS unified-log diagnostics:
power source and lid state, power preferences, aggregate assertion status,
service-ownership freshness, automatic service pause/resume state, helper
request/result categories, sleep/wake events,
verified override restoration, app version/build and sanitized error types/codes.
Changes are logged immediately; identical per-event states are limited to one
record per minute. Messages omit terminal or notification content, pairing and
identity data, credentials, paths, console-user names and the queried process
names. macOS attaches its own timestamps and process metadata and controls log
retention. These records are not sent to the relay. Exporting logs creates a
separate local copy whose retention and sharing you control.

The Mac app's service log (`agent.log` in its private state folder) keeps each
event's fixed name, sanitized error types, and for terminal agents' on-screen
state the agent kind, the verdict and its reason as short words, and row
numbers. It never records session names, terminal or notification content,
paths or identities, and it is not sent to the relay.

## Plugin registry requests

The headless plugin browser lists Shellbell's local registry without network
access. Explicitly reviewing or installing a plugin fetches its manifest and
optional icon from its public GitHub repository at a pinned revision. GitHub
receives normal request metadata, including the source IP, time, plugin file path
and a Shellbell plugin user-agent. No GitHub credential, pairing key, terminal
content or application state is sent. Shellbell does not install the underlying
application or run a provider's install script. Installed page configuration and
small icon files stay on the computer. See [plugins](docs/plugins.md).

## Local web Pages

When enabled in the current Android and iOS source, Pages sends a registered local tool's
name, description, address, icon and web traffic between paired endpoints over
the encrypted direct route. The relay receives none of these records. Opening a
page may invoke the tool's controls; the tool's own data handling still applies.
The computer reads owner-controlled JSON registrations and optional PNG files,
starts registered programs on demand, and retains bounded startup output only in
memory. It does not send command arguments or query-bearing sign-in entry URLs
to the phone. Startup diagnostics redact HTTP addresses.

Sign-in cookies remain in computer memory, separately scoped to each phone and
server instance, and disappear when that instance stops. Icons are cached in
phone memory. The phone's WebView may keep normal website state according to its
platform behavior; Shellbell does not turn page content into relay records,
notification context or a persistent page archive. A transient reconnect keeps the
visit's origin and local storage so uncertain operations can retain their IDs.
The page is inert while disconnected; leaving it or App Lock clears the visit.
Sites can request external
resources under their own policies. See [Pages](docs/apps.md).

## Files opened from Chat

Tapping a file the agent names in Chat asks the computer for that file, over the
encrypted direct route only; the relay receives none of it. The computer reads
regular files only, up to 1 MB of text or a 10 MB PNG, JPEG, GIF or WebP picture,
never lists folders, and logs neither paths nor content. It never shows Shellbell's
own folder, which holds the computer's keys, its pairings and agent hook scripts,
even through a link that points there. The phone holds the file
in memory while the viewer is open and Shellbell keeps no copy after it closes;
the phone's own image system may keep a shown picture in its memory cache until
the app quits. Web
addresses in Chat open only after you confirm them; addresses on the computer
itself open through Pages.

## What your phone stores

The pairing screen decodes QR codes on the phone. Shellbell does not save camera
frames or upload photographs or video. When you choose Paste code instead, it reads the
clipboard once, on that press, and keeps what it read only if it is a pairing code. A pairing code contains the computer's
public identity, relay address and temporary pairing credentials. Keep it private.
After you confirm the computer, the app uses those credentials to request pairing.
The relay receives authentication and routing data; the secret used to derive
terminal keys is not sent to the relay.

App Lock uses the phone's own Face ID, Touch ID, fingerprint or passcode prompt.
Matching happens in the operating system; Shellbell receives only whether the
check succeeded and stores the on/off choice and lock delay on the phone.

Native network type and connectivity state are observed locally for handoff,
reconnection and offline messages. Shellbell does not request Wi-Fi names or MAC
addresses, persist a network history, or add a third-party reachability probe.

The phone stores pairing/identity secrets, paired-computer records, preferences and a local
session-title cache for legacy notification enrichment. Unpairing removes the title cache.
The phone also saves each agent session's Chat or Terminal choice: the computer's
fingerprint, the session ID, a terminal instance marker and the choice, for at most 200
sessions. A choice is removed when its session leaves the computer's complete list or the
computer is unpaired; it holds no terminal or chat content.
For a v2 pairing, the phone also stores a small signed revocation proof until its relay
accepts the proof or confirms the old pairing is no longer current; it contains no
terminal content or `K_pair`.
The phone keeps its measured terminal viewport size in memory to suggest the
initial cell grid of a new desktop window. Only that bounded grid is sent to the
paired computer, inside the encrypted creation request; pixel dimensions stay
on the phone and neither measurement is persisted by Shellbell.
Terminal screens/history/input are held in memory while in use, not archived as a persistent
transcript or command-history database. A focused raw terminal can retain a native
memory checkpoint through reconnects and terminal-view reloads: normal-buffer
history, the exact starting bytes, and the subsequent byte tail share a 4 MiB cap,
with at most 2.5 MiB and 10,000 rows reserved for history. Native older pages are staged in the same memory budget while a hidden terminal
rebuild preserves the visible view. An unshown page is discarded on document reload.
Closing the view,
changing computer/session, ending the session, or losing pairing/access releases
that checkpoint. It does not survive an app-process restart and is never written
to a transcript file or sent to the relay.

The encrypted session list can also name each session's project (a folder, Git repository or
Herdr workspace name) and, for a recognised coding agent, the task text it shows in its terminal
title. To name a local folder's repository the computer runs bounded local Git queries; it does
not run them for `ssh` or container sessions, nor on macOS for folders the system guards
(Desktop, Documents, Downloads, iCloud Drive and other cloud storage, and external volumes).
On macOS it also reads the local process list to find the program behind a running Herdr
server, which opens Herdr sessions from the phone. On macOS it can also name the desktop apps, such
as Ghostty, running a Herdr or tmux client: it reads the local process list for this and sends
only the app names. The phone shows these names while connected and
does not add project or task text to its title cache, notifications or lock screen.
The computer also keeps bounded per-pair input/create/focus acknowledgement metadata
in memory across relay reconnects (up to 256 completed and 256 unfinished requests).
This ledger contains request IDs and outcomes, not terminal input text; it is retired
on pairing replacement, unpairing or service stop and is never sent to the relay in
plaintext.

Keyboard attachment and screen-reader state are used locally for terminal layout
and accessibility; they are not reported to the relay. Terminal search and
selection stay on the device. Explicit copy actions write selected text or
formatted HTML to the operating system clipboard.

Private delivery also stores derived notification-only keys, enrollment ownership, bounded
replay counters and the hide-details preference. iOS uses a narrow shared Keychain group
with AfterFirstUnlockThisDeviceOnly access for derived keys; pairing/identity keys retain
WhenUnlockedThisDeviceOnly access. Android wraps derived keys using Android Keystore in
credential-protected, backup-excluded storage. Native replay metadata contains no repository,
branch or title cache.

Decrypted context exists briefly in native memory and in OS-displayed notifications. OS
notification history, lock-screen display, notification-access services and user-configured
forwarding are outside Shellbell's encrypted transport boundary. Hide notification details
affects future alerts, not existing notifications or system history. Legacy title enrichment
remains local; it does not send those titles back to the relay/provider.

## Local terminal adapters

Herdr can include an explicit coding-agent session ID or transcript path in its
local pane metadata. The computer retains these references only in memory to
prove conversation ownership. Native linking fields do not appear in phone
session lists, notification context or relay messages.

The computer stores the owner's **Full agent history on your phone** preference in
local configuration. It is on unless the owner turns it off in the Mac app's Advanced
settings or with `shellbell config set conversations off`; a paired phone cannot change it. With consent, a focused phone can request the
proven agent conversation. The computer reads bounded windows from supported
Claude, Codex or Gemini CLI transcript files under the owner's configured agent directories,
including bounded earlier windows when the phone requests older messages,
checks native/file identity again before delivery, and sends presentation records
through the end-to-end encrypted direct connection. The relay carries none of
those records. Displayed user/reply text and bounded tool previews can themselves
contain private information; native branch links, paths and offsets used for
binding stay on the computer. Internal harness context is omitted. Claude Code's
thinking is shown only as Claude Code's own transcript view shows it: a collapsed
"Thinking" row whose text, when the transcript kept any, opens on tap.
Messages seen queued for the agent while it is busy are shown beside the conversation,
at most eight and the first 500 characters of each. The session list says whether each
agent session's chat can be shown, with a random per-conversation ID that names no
file, path or native session.

Agent setup, which the owner accepts or skips on the computer, adds a small hook to
Codex (`~/.codex/hooks.json`) and Gemini CLI (`~/.gemini/settings.json`). The hook writes
one record per session start into the computer's state folder: the agent's process ID,
start time, terminal and pane markers, the session ID and the transcript path. It reads
nothing else from the agent's hook input, which for Gemini can include the prompt, and
never stores that input. Removing the hook deletes its records.

For Claude Code, setup adds a hook to `~/.claude/settings.json` that keeps one small
file per running session in the same place: its state (working, waiting for you or
done), the hook event's name and times, a count of finished turns, the Claude process
ID and the pane markers, and, for questions still open and tool calls still running,
the tool's name and Claude's opaque IDs for the call and any subagent. It reads only
those fields from the hook's input and never stores the prompt, a tool's input or
output, or Claude's reply. Setup also records which hook commands it added, so removal
takes out only those. A file goes when the session ends or its process is gone, and
removing the hook deletes them all.

For Antigravity, setup adds a named hook to `~/.gemini/config/hooks.json` that keeps one
small file per conversation in the same place: the conversation and its main
conversation's IDs, whether the last event was a model call starting or the loop
stopping, whether Antigravity said it was fully idle, the Antigravity process ID and the
pane markers. It never stores the prompt or anything else from the hook's input. A file
goes when its process is gone, and removing the hook deletes them all, along with the
hook script, its launcher and the record of the commands Shellbell added.

Conversation records and delivery state remain in memory, with bounded computer
queues and a phone cap of 2,000 entries or 4 MiB. Shellbell does not create a
conversation archive or add these records to notification payloads or logs.
Leaving the view, opting out, losing the route, revoking the pairing or stopping
the service cancels collection. Leaving a chat keeps its last rows in phone memory
for at most two minutes and three sessions, so going back is instant; they are never
written to disk, and opting out, unpairing, revocation, a memory warning, the session
ending or the app closing clears them sooner. Opt-out discards
queued computer records synchronously and sends a clear control; acknowledgement
of that clear gates a later generation. The original agent-owned transcript is
not changed or deleted by Shellbell.

Owner-enabled terminal plugins execute as trusted local code with the computer
service user's privileges. They can access plaintext terminals and local
secrets, just as a built-in adapter can. Shellbell's asynchronous bounds do not
sandbox plugins. Their module paths stay in local configuration; the phone
receives adapter IDs, labels, capabilities and session data through the encrypted
connection. Plugins must keep their own logging and network access consistent
with the owner's expectations. See the
[adapter contract](docs/architecture/terminal-adapters.md#owner-enabled-local-plugins).

## Logs

The Cloudflare adapter logs direct push provider, APNs environment and controlled
delivery result codes. These diagnostics omit device tokens, notification content,
pairing and session identifiers, and raw provider responses.

The relay reports sanitized storage/provider/overload/invalid-session categories;
Node collapses them to generic runtime failure. It does not log exception
messages, terminal contents, identity/session fingerprints, tokens, secrets or
byte counts. Platform, proxy and host logs remain the operator's responsibility.
A provider-failure category may also reflect local persistence failure; see
[storage and recovery](docs/architecture/relay-storage.md).

The hosted Cloudflare adapter enables Workers Logs. Platform logging can include
request method, status and duration independently of Shellbell's sanitized
application logs. Retention depends on the operator's plan and configuration;
Cloudflare currently documents three days on Workers Free and seven on Workers
Paid. See [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).
Exports, proxy logs and backups can have different retention and must be reviewed
by the operator. Node hosting does not use Workers Logs.

## What a push notification carries

Delivery is `computer service → relay → FCM (Android) or APNs (iOS) → phone`.
The phone separately registers its native token with its paired relay. Expo
libraries run on-device; Expo Push Service is not in the delivery path.

A current generic push notification carries:

- The generic title `Shellbell`.
- A generic body chosen by event kind (a command finishing, a session going quiet, or an agent
  waiting on you), including exit code and command duration when supplied: never the session
  title, the command, or its output.
- A small data payload used only for routing: your computer's fingerprint, an opaque session id,
  and the event kind.

Apple and Google process the push payload to deliver the notification. Generic
push payloads contain no session titles, commands or output.

Pushes also carry a stable identifier derived from the computer fingerprint and opaque session
id already present in the routing payload. It is used for per-session collapse/replacement and
iOS grouping across events and retries, and adds no terminal title, command, or output. An
expiration is fixed at one hour after admission. This reduces stacking without guaranteeing
exactly-once display or delivery order. A direct provider response reports acceptance or rejection, not what
appeared on a device.

### Private delivery additions

Qualified iOS clients receive a generic mutable alert plus an encrypted recipient-specific
box; Android uses a data-only message with one native receiver. The phone authenticates and
decrypts context before displaying it. The relay and the selected provider (Google FCM for Android or Apple APNs for iOS)
see the native token, generic text, routing identities,
generation/event identifiers, nonce and ciphertext: not plaintext repository/branch/session
labels or notification keys. No raw command, question or output preview is included.

Unlike streaming ciphertext, a private notification box is retained temporarily in its
recipient's pending journal job. Provider acceptance clears it; the existing one-hour
journal bound is unchanged. Rich provider expiration is capped at two minutes from admission,
and the phone independently checks authenticated issuance/expiry. No permanent notification
context archive is kept. Background execution and exactly-once display are not guaranteed.

## Deletion

Local unpair first disables reconnect, then revokes native notification state, deletes the
pair secret and removes the computer record. Failure leaves a disconnected **Finish unpairing**
action. Remote removal is best-effort while offline; remove the phone on the computer too
when necessary. Already accepted provider pushes and OS notification history cannot be recalled.


- Successful relay-side revocation removes the live pairing, push registration,
  eligible queued notifications and leases. Offline or failed revocation is not
  proof of deletion; complete **Finish unpairing** and remove the phone on the
  computer when needed.
- After a computer has not connected for 90 days, the reference relay's scheduled
  cleanup removes its application records. This does not delete provider records,
  hosting/proxy logs, backups or data copied outside the application.
- Changing the relay address does not migrate or delete records at the old relay.
  Contact that operator if you need deletion of records they retain.
- Stopping or uninstalling the computer service preserves local identity, pairing
  and configuration files. It is not a credential wipe or remote revocation.
- Backups have the operator's retention policy. Restoring an old backup can restore
  older pairing records; operators must reconcile revocations during recovery.

## Self-hosting

An independently hosted relay receives the same metadata described here, under
that operator's control. Both clients must use its endpoint; see
[self-hosting](docs/self-hosting.md). This does not remove all third-party
services: background notifications use FCM/APNs, and the current native
adapters use Cloudflare STUN for address discovery. STUN receives source
addresses and discovery packets, not terminal content. When a relay issues TURN
servers, as the Cloudflare relay can, two devices that cannot reach each other
directly send their WebRTC data channel through Cloudflare TURN. The TURN server
sees both devices' network addresses and the volume and timing of their traffic;
the terminal content inside stays end-to-end encrypted. The relay stores each
computer's latest TURN credentials, which expire within a day, and removes them
with the computer's other records. Changing the relay URL
does not change STUN, and a self-hosted relay issues TURN servers only if its
operator configures them. TURN is optional: turning it off on the computer
(Mac app Settings, or `shellbell config set turn off`) keeps all terminal
traffic off TURN servers, at the cost of connections from networks that block
direct ones. See [turning TURN off](docs/how-shellbell-connects.md#turning-turn-off).

Only use a custom relay when you understand who runs it and how it handles the
metadata listed above. A relay operator can observe connection addresses,
identifiers, names, timing and notification routing, and can delay or refuse
service. Terminal content remains encrypted between paired endpoints; choosing a
relay does not give its operator the endpoint decryption keys. Encryption does
not hide all metadata or make an operator trustworthy. Public source code does
not prove that a particular server runs that code unchanged.

With direct transport, terminal ciphertext travels between the endpoints while
relay WebSockets remain connected for signaling and control. Current mobile
clients wait for a verified direct route, and the relay never carries their terminal
data. Broader device/network qualification
and independent protocol review remain open in the
[release checklist](docs/before-first-release.md).

## Contact

Questions about privacy, or a request to delete what the hosted relay holds for your computer:
contact [Bilal through his website](https://bilal.sh).

To report a security vulnerability, use the same contact and follow
[`SECURITY.md`](SECURITY.md).

Contact verification is a [public-launch checklist item](docs/before-first-release.md);
Pro-bono help is discretionary; no response time is promised.
