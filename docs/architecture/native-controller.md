# Native macOS controller and lifecycle

The Swift menu-bar app controls the TypeScript terminal service through a private
Node bridge. It owns desktop service consent and lifetime, pairing UI, settings,
explicit recovery and optional power controls. The engine and paired-phone protocol
remain shared with headless installations. See [build and operation commands](../../apps/macos/README.md)
and [release qualification](../before-first-release.md).

## Desktop and headless ownership

A desktop service is a supervised child with a private inherited owner pipe.
First use requires consent; later app launches can start the consented service.
A launch start that fails is tried again, a minute apart at most, until it works or
the owner stops or quits; meanwhile the menu-bar icon turns orange and the menu and
Settings say so. Only failures the owner must resolve (approval, upgrade, invalid
settings) are not retried. Each launch step is logged under the `power` category
as `event=launch`. The controller records why a start failed (the step, the error
code, the service's exit code or signal, a ready timeout) and how long a start that
worked took, in the service's `agent.log` (with the last few stderr lines of a
service that failed, home folder removed) and, as metadata only, in the unified log
under the `controller` category. A spawned service has 30 seconds to answer, with
the whole start held to 50, inside the controller's 60 for a change.
The setup card lists, in plain words, what macOS may ask next and why
(`PermissionGuide`), and the bundle's usage descriptions repeat those reasons in
macOS's own dialogs; see [what macOS may ask you](../install-agent.md#what-macos-may-ask-you).
The Terminals section shows one card per terminal from the service's
`terminals` report (`TerminalSetup`), with plain status, steps and at most one
button. **Connect iTerm2** sends `terminals.connect`, the only path that makes
macOS ask about iTerm2. Reading terminals never marks the app unavailable: a
stopped or older service is described in the section itself. The menu bar adds
"<terminal> needs attention…" only for issues the person must act on.
Closing Settings leaves it running. Quit closes owned pairing, stops the exact
owned service and verifies exit before the UI closes. Failed cleanup keeps the UI
available for retry. Controller death or owner-pipe loss stops Shellbell access,
not the terminal processes it was mirroring.

A headless installation belongs to the current user's OS manager: launchd on
macOS or systemd-user on Linux. Opening or quitting the app neither adopts nor
stops it. Ordinary CLI startup refuses desktop-owned state or an unfinished
ownership conversion before initializing backends or credentials.

Desktop login startup uses `SMAppService.mainApp`. Headless startup is controlled
through its manager. Registration, desired startup preference, observed enablement,
running process, verified local readiness, relay connectivity and backend health
are separate observations. Stop retains future startup policy; disable changes
that policy without implicitly stopping now.

Explicit conversion records intent, stops/disarms the source, verifies absence,
then starts and certifies the destination. The transition ID binds admission of
the destination runtime. Interrupted effects are reobserved and require explicit
recovery rather than blind replay. Keys, pairings and configuration are preserved.
A bundle-backed headless runtime still requires the app at its installed path.

## Local protocols and configuration

Swift-to-Node communication uses the strict native bridge protocol. Node-to-running
service communication uses [local control v2](../local-control-v2.md). These are
separate from the encrypted phone/relay wire protocol.

The bridge enforces hello-first negotiation, increasing IDs, one pending request,
bounded input/output, deadlines and command-specific result validation. Mutations
carry observed runtime/revision expectations. Unknown delivery is not automatically
retried. Pairing consent belongs to its exact socket, flow and challenge; losing
that owner declines consent rather than transferring it to an observer.

Settings edits use validated, coordinated publication. The service retains its
startup configuration except for owner conversation consent. Saving **Full agent
history on your phone** also requests `settings.conversations.apply` with the exact saved
revision, through the already verified local control connection. This field
is on unless saved as false. The agent applies only the persisted consent; other fields in the
same batch remain restart-required. `status.config` reports the resulting digest.
A validated older-service unsupported response does not mean consent changed.
After publication, live-apply failure does not turn a committed save into a
rejected save. The controller reads back saved and applied state; if live state
cannot be queried, it reports unknown. Saved/applied disagreement remains visible,
and unknown delivery is not retried. Each Mac save includes consent deliberately,
so even an unchanged value can converge a previously unapplied opt-out.

## Durable metadata and recovery

Private revisioned records hold service mode, consent, startup preference,
controller selection and recoverable transitions. `service-owner.json` and
`controller.json` use bounded private-record storage, detached snapshots and atomic
publication. Inspection does not create or repair state. Directories are `0700`,
files `0600`; unsafe existing ownership and permissions are refused.

Lock order is **host/user ownership → native record, when present → platform
manager/definition**. Never nest a public lifecycle mutation inside a guard it
must itself acquire, or hold the endpoint guard while launching a child that needs
it. Late transaction callbacks cannot publish after the transaction ends. This
coordinates cooperating same-user processes; it is not adversarial filesystem CAS.

Legacy manager migration/recovery remains in the coordinator for older CLI and
native definitions. A persisted legacy-restore transition includes separate
`restartPrevious` consent before restoring or loading a job. Backup running state
alone cannot establish that consent. Read-only inspection does not continue a
transition; explicit Continue rechecks ownership and refuses missing intent.
Old manual/persistent job metadata is a compatibility/recovery boundary, not the
current desktop lifetime model.

## Power ownership

Power-source notifications have a polling fallback: the desktop's one-second
power driver re-reads the source while controls or their recovery are active
(and while Settings is visible), and the helper's independent watchdog refreshes
its observer. Helper eligibility always uses a fresh source read; a missing
notification subscription or an earlier unknown reading cannot freeze a cached
AC decision. Unknown readings still withdraw protection.

The controller and helper emit metadata-only unified logs under
`sh.bilal.shellbell.host`, categories `power` and `power-helper`. Logs record
source transitions, lid evidence, control intent and health, sanitized failures,
restoration reasons and verified readback. Identical per-event states produce
at most one heartbeat per minute. Observed lid state is diagnostic evidence and does not authorize a system sleep
request. Releasing an override does not prove the Mac slept.

Closed-lid mode excludes battery keep-awake. Enabling it clears the battery
preference and disables that toggle. Turning it off leaves the battery option
unchecked and available. Constructors, controller updates, and update-handoff
save/restore normalize conflicting combinations; the policy also rejects a
battery assertion from an unnormalized conflicting value.

With **Keep this Mac awake** and **Keep awake with lid closed** enabled, the
desktop controller pauses its remote-access service when the lid is closed and
external power is removed. Reconnecting external power resumes access only if
that power pause retained running intent. An observed open lid releases this
gate; battery idle-assertion preferences remain separate. Unknown lid/power
evidence conservatively pauses an armed closed-lid service. Stop Service, Quit
and ownership changes cancel automatic resume; headless services are unaffected.

Power pause is distinct from unexpected service failure. The controller serializes
power stops/starts with other bridge requests, follows the latest power state
when replies arrive, and preserves paused intent across connection recovery.
An uncertain stop closes this controller's owning pipe, ending only its desktop
child. A replacement control connection stays available while startup remains
gated on battery. Lifecycle mutations still require current ownership/revision
evidence. Positive pre-delivery busy refusals allow at most three resume attempts,
each after a fresh status read. A single scheduled retry is fenced against later
power/manual intent; uncertain mutation outcomes are never replayed.
See [power diagnostics](../macos-power-helper-qualification.md#collect-power-diagnostics).

The desktop app owns ordinary IOKit idle-system/display assertions. Its controller
evaluates this app session’s choices against the observed power source, fresh verified
desktop-service ownership and laptop capabilities. Idle prevention works on AC
or with an explicit battery opt-in.
Unknown power pauses all controls. Closed-lid leases remain AC-only even when
battery idle prevention is enabled. Unplugging releases a lid lease while
retaining permitted idle assertions; reconnecting requires a freshly verified
lease before the UI can report closed-lid protection. A one-second driver runs independently of menu
visibility; status and closed-lid renewals run on five-second intervals. Headless
ownership, stale status and unknown power sources cannot acquire protection. Read-only
power-status refresh continues through a UI settings conflict or approval state;
it neither replays a mutation nor clears the editor’s conflict gate.

Power intent is process-local. Fresh launches discard the power-preference record and start idle, battery, display and lid controls off. The exception is an update: a completed Quit records the choices it left on with the app's build number, and only the first launch of a different build within 15 minutes restores them (closed-lid only while the helper is still enabled). Reopening the same build, a later launch or a clock that went backwards starts off. Start at Login does not restore them. Settings window visibility does not reset the current session. Quit, XPC disconnect and lease expiry restore Shellbell’s owned effects; the helper’s durable ownership journal remains for crash cleanup, not to resume protection.

Power intent, owned controls and read-only macOS evidence are separate. Every
ordinary assertion is read back through `IOPMAssertionCopyProperties`, validating
its type and level. An unreadable or inactive handle loses its active claim;
replacement requires successful release of that exact owned handle. Failed release
retains cleanup ownership and can report both known activity and a failed change.
Idle, display and closed-lid health are published independently.

A background observer samples the global override through the same strict
`pmset -g` decoder used by the helper, plus aggregate idle/display requests from
`IOPMCopyAssertionsByProcess`, excluding the desktop process. It retains only
optional booleans. There is one probe in flight, a two-second polling interval and
a two-second subprocess timeout. Evidence expires five seconds after sample start;
sleep/wake notifications invalidate in-flight results. IOKit reads run off the UI
actor. Unknown evidence remains unknown. A closed-lid active claim requires both
an acknowledged live lease and fresh positive global readback. Observation never
registers a helper or changes another app’s controls.

A release in flight cannot claim closed-lid protection, even if the user enables
it again before the reply. Verified idle, conflict or foreign active-lease readback clears recovery
uncertainty without adopting or restoring another connection’s lease. Failures
without that ownership proof retain it.

Optional closed-lid access uses a separate root `ShellbellPowerHelper` through
bounded authenticated XPC. First-time setup is an explicit consent action:
macOS may return `notFound` before it has registered a valid service. This status
permits a registration attempt after signed-bundle admission; it does not prove
that an existing registration or power override has been removed. Pending
administrator approval is reported separately from setup failure.

Both sides require the expected bundle identifier and an externally validated
Developer ID Team ID. The helper derives user identity from
XPC and binds leases to the connection. It accepts fixed operations and never
reads terminal content, service credentials or pairing keys.

The lease engine durably records intent before changing the fixed sleep override,
verifies readback and AC/console eligibility, and expires after fifteen monotonic
seconds without renewal. Its independent watchdog and host notifications recover
owned changes on expiry, connection loss or ineligibility. If the helper observes its leased override turned off, it restores ownership
records and remembers the interruption for that authenticated connection. The
controller pauses new lid acquisition until explicit retry or a changed master/lid
choice. The pause survives service reconnect and a cancelled Quit; lifecycle
cleanup does not acknowledge a power change. Retry and a changed master/lid
choice open a fresh authenticated connection
and require idle readback before a new acquire. Ordinary loss of AC/console eligibility or lease expiry still
uses normal restoration and retry. No shell command history is inspected; rapid
or same-value external writes cannot always be detected or attributed.

Startup recovers journals
without resuming old leases; unsafe journals or unknown external state fail closed.

Managed removal first restores normal lid sleep and releases app controls, then
persists a maintenance hold that prevents new leases through OS unregistration,
client loss or helper restart. Explicit recovery clears it only after proving the
override is off. The sleep-override adapter accepts an omitted `SleepDisabled` key only in
validated complete `pmset -g` output, matching [Apple’s conditional output](https://github.com/apple-oss-distributions/PowerManagement/blob/main/pmset/pmset.m).
Malformed or failed readback stays unverified. Recognized sleep-management
processes conservatively block closed-lid acquisition; ordinary assertions can
coexist. Existing global sleep overrides also block acquisition, irrespective of
process name. Shellbell never clears an override without its ownership journal.
The explicit closed-lid Enable action verifies readiness and recovers an orphaned hold before recording intent. It does not interrupt another active lease or live removal owner; startup and polling never cancel a hold.

Quit waits for serialized power/service cleanup and cannot report
clean success after either fails. See [power-helper qualification](../macos-power-helper-qualification.md).

## Packaging trust

| Artifact | Tooling checks | Separate qualification |
| --- | --- | --- |
| Development app / DMG | Clean committed export, pinned Node archive, inventory, imports, architecture, notices and isolated version/help smoke | Publisher identity, Gatekeeper and actual lifecycle |
| Signed candidate | External expected Team ID, fixed code requirements, inside-out copy-only signing, exact entitlements and detached hashes | Real certificate/runtime qualification |
| Signed / notarized DMG | Image publisher before mount, unchanged embedded candidate, final-byte report and explicit notarized-stage checks | Clean-machine download, quarantine, offline ticket and lifecycle |

Private Node lives at `Contents/Helpers/node`; JavaScript and its license remain
under Resources. The power helper and LaunchDaemon are separately inventoried and
signed. Candidate verification must not infer trust from the candidate's own
manifest. Node's proposed entitlement policy is `allow-jit` only; runtime failure
is not authority to broaden it silently.

Development builds and fake-manager tests do not establish Login Items approval,
logout/reboot, relocation, Intel/minimum-OS behavior or privileged-helper operation.
Follow [signing](../macos-release-signing.md), [the live release checklist](../before-first-release.md)
and the app's managed removal procedure before replacing a configured bundle.
