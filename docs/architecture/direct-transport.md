# Direct terminal transport and recovery

Normal mobile connections enable secure-v2 WebRTC negotiation. Terminal input and
subscriptions require a committed direct route; direct loss pauses them while
recovery and bounded retries continue. The relay never carries terminal data. Relay
signaling and notification delivery remain available independently of the
terminal route; private-notification enrollment waits for the direct route, so a
phone without one receives generic notifications. Upgraded pairings keep their secure-v2 floor.
[Device/network qualification and independent security review](../before-first-release.md)
remain launch requirements.

## Relay bootstrap and direct cutover

Both endpoints connect outward to the configured relay. An authenticated paired
connection bootstraps secure v2, confirms fresh Noise keys and persists the pairing's
minimum protocol version. Relay coordination becomes usable first; the terminal,
including the computer's hello and session list, waits for a committed direct route.

The phone offers a WebRTC data channel through encrypted v2 relay signaling.
Bounded SDP and ICE messages bind the session, attempt and proposed generation.
Each native adapter compares the live remote DTLS certificate with the fingerprint
received through that authenticated exchange. The candidate then performs a fresh
Noise handshake and mutual key confirmation over the data channel.

A four-phase prepare/prepared/commit/committed exchange moves the terminal route
at an acknowledged boundary. Cryptographic readiness alone does not admit input.
Only the committed route carries terminal screens, history, input and terminal
acknowledgements. Both relay WebSockets remain open for coordination, pairing,
revocation and push. See [the exact wire profile](direct-transport-wire-v2.md).

The mobile native adapter resolves missing ICE media coordinates from the
accepted authenticated answer before calling WebRTC. A media ID and line index
must identify the same section; missing or ambiguous sections fail the attempt.
This keeps nullable integer fields out of the iOS release bridge and avoids
assuming that the data channel is always media section zero. DTLS certificate
verification and the encrypted cutover remain separate required checks.


## Failure and periodic retries

If a direct attempt fails before cutover, relay coordination remains usable,
but terminal access stays paused. If a committed direct route fails, recovery
establishes a fresh v2 relay session with a new session ID. A terminal snapshot
is requested only on a committed direct route. An ambiguous commit closes routes
rather than accepting input on two paths. Uncertain input is never replayed.

Computers that advertise liveness send an authenticated message every five seconds
on the direct route. Any authenticated computer message on that route counts as
activity.
After 15 seconds of silence, the phone pauses control. If silence lasts 20
seconds, it closes that route and starts the existing reconnect flow, even when
WebRTC still reports the peer open. This covers a stalled path after a computer
network change, such as losing Wi-Fi or a VPN. Recovery waits for a reachable
relay and a fresh direct route. A pause in the phone's own timers resets the
silence check.

The phone retries native negotiation once within a second, since nothing shows without a
direct route, then with jittered exponential backoff, starting around five seconds and
capped at sixty seconds. Attempts wait for outstanding
input acknowledgements. After thirty-two attempts the phone refreshes the relay
connection to bound attempt tracking. Native attempts have a fifteen-second
deadline, and stale callbacks are fenced by attempt ownership.

Closing the endpoint stops retries. Explicitly disabling direct mode stops native
attempts until a new endpoint opens; it does not lower a stored v2 floor. A working
encrypted relay gives the endpoints a signaling path to try again. It cannot make
an incompatible network support a direct route.

A committed direct route can survive relay interruption. If direct then fails,
relay recovery still requires relay reachability. There is no promise of indefinite
relay-free availability or offline terminal replay.

## Native adapters and network dependencies

### Phone network recovery

The mobile app observes native network state. A Wi-Fi/cellular path change retires
the old transport and reconnects through the relay immediately, using fresh
session keys before retrying WebRTC. Pairing survives the change. The focused
terminal keeps its last display and draft; input stays disabled until the new
route is ready. Unacknowledged input remains delivery-unknown and is never replayed.
Relay rate-limit cooldowns and permanent pairing errors still apply.

With no network interface, the app pauses connection attempts and displays
**No internet connection**. It resumes on restoration. A relay outage displays
reconnection status; only authenticated relay presence establishes that the
computer is offline. An unvalidated LAN can still reach a private relay, so an
Internet-validation failure alone does not disable local connections.

Native events trigger fresh readings, with bounded follow-up checks when the
first reading still describes the lost network. Deferred disconnect events do
not directly override a current reading. Foregrounding also refreshes the reading; while offline or
unknown, foreground-only rechecks reconcile missed callbacks. No third-party
reachability probe is added. Android reports system-validated Internet access;
iOS reports network connectivity, which does not prove Internet access. See the
[native network API](https://docs.expo.dev/versions/latest/sdk/network/).

A phone keeps its connections, open chat and open terminal for up to sixty seconds after the
app leaves the screen, so a look at another app returns to the same place. It gives up its
relay lease at once, so pushes arrive meanwhile. iOS usually suspends the app within seconds; the
`shellbell-short-absence` module asks it for more time, of which iOS gives about half a minute.
Android cuts a background app's network within seconds, so on Android 12 and later the
same module runs an expedited job for those sixty seconds: it does nothing
itself and shows no notification, but the network stays while it runs. It ends on return, when the
connections close, or when Android refuses or stops it; the route is then lost as without it.
On return, a terminal stream is asked for again only if the app was suspended for four seconds
or more, by when the computer may have closed it for want of acknowledgements. The computer
drops a route that stays silent for about thirty seconds, so a phone suspended for twenty-five
seconds or more reconnects as soon as it returns. After a shorter absence it keeps the route
and expects to hear from the computer within 6.5 seconds; otherwise it starts recovery. A
signal lost for under 1.5 seconds leaves the routes up; a change of network closes them at
once. Signing in to the relay has twelve seconds before the phone dials again.
Control Center, banners and system sheets do not count as leaving.

WebRTC reports `disconnected` after a few missed checks and usually recovers by itself.
The phone allows it eight seconds before starting recovery; `failed` starts it at once.

Chat keeps the rows already on screen through a reconnect, read-only, and continues from
them when the new subscription shows the same chat.

This is reconnect-and-resynchronize behavior. A handoff may pause terminal input
while the new route authenticates; it does not migrate an in-flight request to
another connection. Device/network qualification remains separate from source
tests.

### WebRTC engines

| Endpoint | Pinned engine | Boundary |
| --- | --- | --- |
| Node service | Own build of node-datachannel 0.33.5 bindings, libdatachannel 0.24.6 and OpenSSL 3.5 LTS ([native/webrtc](../../apps/agent/native/webrtc/README.md)) | Lazy native adapter; reads the live remote certificate fingerprint |
| Android / iOS | `react-native-webrtc@155.0.1` (WebRTC M155) | Native data channel; certificate stats are checked before activation |

The shared protocol endpoint depends on `NativeDirectPeer` / `NativeDirectFactory`,
not either application's engine implementation. The interface remains specifically
WebRTC: offer/answer, SDP, ICE and DTLS. Replacing the engine is possible; adopting
another direct protocol needs a new authenticated signaling profile.

Current adapters use local candidates and Cloudflare STUN for public address
discovery. STUN receives discovery packets and addresses, not terminal data.
A relay configured with TURN issues 24-hour TURN credentials on sign-in
(`auth-ok`); devices ask for fresh ones with `ice-refresh` when fewer than eight
hours remain, on the next attempt or keepalive. The phone adds up to three TURN
URLs (UDP 3478, TCP 3478 and TLS 443) to each new attempt; the computer's
libdatachannel build (libjuice) supports only UDP TURN, so it uses the UDP URL.
A phone on a network that allows only web traffic therefore still reaches a
computer through TURN, but a computer whose own network blocks all UDP cannot.
Each side signals at most 32 candidates and keeps its last six slots for TURN
relay candidates; extra candidates are dropped rather than failing the attempt.
A connection running through TURN keeps the credentials it started with, so it
reconnects through the normal retry path once they expire, at most about once
a day. A TURN server forwards only the DTLS data channel,
inside which Noise protects terminal data, so it cannot read or change it; the
route is still the committed direct route. Without TURN, restricted NAT/firewall
combinations leave terminal access paused; there is no relay terminal fallback.
Changing the relay URL does not change STUN; a custom STUN policy currently
requires adapter configuration and rebuilt clients.

The owner flag `EXPO_PUBLIC_SHELLBELL_DIRECT=1` exposes transport diagnostics and
fault-injection drills. Normal connections attempt direct transport without this
flag. The native data-channel setup does not use the Expo WebRTC config plugin or
media APIs. Android generation removes WebRTC media capture permissions/services
while retaining the camera permission used for QR scanning. Signed artifacts still
need manifest review and iOS device qualification.

## Qualification boundaries

The S22 exercised Wi-Fi loss with mobile data disabled, visible offline messaging,
blocked offline input and restored terminal input/output over a fresh direct
route. The owner diagnostics route `shellbell://dev/transport?run=offline` uses
a newly created iTerm2 fixture and closes it after success. The `run=handoff`
scenario additionally waits for cellular, then Wi-Fi, and needs a direct route
on each. It reports the actual cellular route; preparing this scenario is not cellular qualification.

Physical S22/Mac same-network tests exercised direct screen/input, relay
interruption, forced direct loss, explicit encrypted fallback and retry recovery.
The owner separately reports Fold 7 Wi-Fi/cellular recovery and TestFlight iPad
direct use over Wi-Fi and 5G, including handoff. These observations do not
establish a measured public-network success rate or the wider device matrix.
See the [release checklist](../before-first-release.md) for exact artifact scope.

Published Linux 0.3.0 archives passed native WebRTC loopback checks in isolated
containers; target-host phone connections still need qualification. Source tests
cover forged signaling, certificate mismatch, replay, route commit, revocation
and failure fencing. Neither those tests nor simulator builds establish an
independent cryptographic audit or physical iPhone qualification.

Before public activation, qualify physical iOS, cellular/CGNAT/restrictive networks,
network handover, background/sleep, multiple viewers and prolonged periods without a direct route. Verify
native package notices in final artifacts and the app's Open-source credits; the
computer's WebRTC binary ships the notices of every library compiled into it, and the
mobile package includes native WebRTC notices.
Shared Noise vectors retain their attribution in
[third-party notices](../../THIRD_PARTY_NOTICES.md).

## Reproducible isolated checks

The service's [`webrtc-feasibility.mjs`](../../apps/agent/scripts/webrtc-feasibility.mjs)
and mobile development-only `/dev/webrtc-feasibility` screen exercise the native
primitive with disposable signaling. They do not qualify the integrated route by
themselves. Endpoint, signaling, route and framing tests in
[`packages/protocol/test`](../../packages/protocol/test) exercise the shared state
machine without touching installed identities or real terminals.

Use disposable terminal/pairing fixtures for end-to-end drills. Record exact builds,
OS/network conditions, active route and relay byte measurements; relay bytes should
be signaling and control only. [Capacity planning](relay-capacity.md)
explains why lower terminal traffic does not reduce the number of relay sockets.
