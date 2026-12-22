import Combine
import Foundation

public enum ControllerPhase: Equatable, Sendable {
  case idle
  case busy(String)
  case approval, conflict, unavailable, unknownDelivery, recovery
}

@MainActor public final class ControllerModel: ObservableObject {
  @Published public private(set) var phase: ControllerPhase = .unavailable
  @Published public private(set) var status: JSONValue = .null
  @Published public private(set) var settings: JSONValue = .null
  @Published public private(set) var devices: [JSONValue] = []
  /// The running service's account of each terminal; nil until read or when it cannot say.
  @Published public private(set) var terminals: [TerminalSetup]?
  /// The running service is too old to report terminals.
  @Published public private(set) var terminalsUnsupported = false
  /// The coding agents found on this computer; nil until read, or when they can't be read.
  @Published public private(set) var agents: [AgentSetup]?
  @Published public private(set) var agentsFailure: String?
  /// Why the last setup, skip or removal failed. Reads don't clear it, so the reason stays in
  /// view while the list reloads; the next change that works does.
  @Published public private(set) var agentsChangeFailure: String?
  @Published public private(set) var diagnostics: [JSONValue] = []
  @Published public private(set) var pairing: JSONValue = .null
  @Published public private(set) var consent: JSONValue = .null
  @Published public private(set) var lastRefresh: Date?
  @Published public private(set) var error: BridgeFailure?
  @Published public private(set) var serviceError: BridgeFailure?
  @Published public private(set) var quitFailed = false
  /// The controller answers, but the last status read failed, so the status shown is out of date.
  /// Service changes and keep-awake need a current status, so they wait for a read that works.
  @Published public private(set) var statusUnreadable = false
  /// The controller connection ended without Reconnect or Quit asking for it. Remote access ended
  /// with it: the desktop service lives exactly as long as this connection.
  @Published public private(set) var connectionLost = false
  /// Told once when the connection is lost, with whether remote access was running at the time.
  public var onConnectionLost: ((_ remoteAccessWasRunning: Bool) -> Void)?
  private var closingOnPurpose = false
  private var quitCheckRequired = false
  /// For a connection replacing a lost one: Quit first confirms remote access ended with it.
  public func requireQuitCheck() { quitCheckRequired = true }
  public var notice: String? {
    if powerResuming && powerResumeAttempts >= 3 && !busy {
      return "Remote access couldn’t resume. Reconnect power to retry, or choose Stop Service."
    }
    if statusUnreadable && !quitFailed {
      return
        "Shellbell can’t read its own status right now, so it can’t keep your Mac awake or change remote access. Try again, or quit and reopen Shellbell."
    }
    if quitFailed {
      return
        "Shellbell is still open because shutdown could not be verified. Retry Quit, or reconnect in Advanced."
    }
    if launchFailures > 0 {
      return
        "Remote access didn’t start, so Shellbell is trying again. If this stays, quit and reopen Shellbell."
    }
    if serviceError == .startupUnavailable {
      return
        "This app build cannot enable automatic startup. You can still open Shellbell manually. Install a properly signed build to start at login."
    }
    if serviceError == .operationFailed {
      return
        "The service change did not finish. Check the service status and recovery controls before trying again."
    }
    if serviceKeepsStopping {
      return
        "Remote access stopped unexpectedly several times, so Shellbell left it off. Start it again at the top of General."
    }
    if connectionLost && phase == .unavailable {
      return
        "Remote access stopped unexpectedly. Shellbell is starting it again; you can also reconnect in Advanced."
    }
    if phase == .idle, settingsRejected, error == .invalidConfig {
      return
        "Shellbell didn’t save these settings. Check that each value is allowed and save again. If it keeps failing, the saved settings file may be damaged; run shellbell doctor in Terminal."
    }
    return phase.notice
  }
  public var settingsApplied: String { settings["applied"].string ?? "unknown" }
  public var canMutate: Bool { canChangePairing && !statusUnreadable }
  /// Closing or answering a pairing doesn't depend on a current status, so a status read that
  /// failed never blocks one: refusing a close would end the connection, and remote access with it.
  private var canChangePairing: Bool {
    phase == .idle && status != .null && connection.isReady && quitCompletion == nil
  }
  public var busy: Bool { if case .busy = phase { true } else { false } }
  /// The desktop service was last seen running under this connection, or was being started.
  /// Remote access is running or starting, so replacing the connection must start it again.
  public var remoteAccessRunning: Bool {
    !manualStopRequested
      && (powerPaused || (launchRequested && !launchHandled) || desktopStartUnsettled
        || launchFailures > 0 || (!stoppedOnPurpose && Self.serving(status)))
  }
  /// The desktop service is running and answering.
  static func serving(_ status: JSONValue) -> Bool {
    status["ownership"]["mode"] == .string("desktop")
      && status["selection"]["mode"] == .string("desktop")
      && status["local"]["kind"] == .string("verified")
  }
  /// The desktop service stopped without being asked: start it again, unless it keeps stopping.
  private func serviceStopped() {
    let window = now().addingTimeInterval(-600)
    unexpectedStops.removeAll { $0 < window }
    guard unexpectedStops.count < 3 else {
      serviceKeepsStopping = true
      return
    }
    unexpectedStops.append(now())
    restartRequested = true
  }
  private var unexpectedStops: [Date] = []
  /// The last service change this app sent was a stop or a change of mode, not a start.
  private var stoppedOnPurpose = false
  private var manualStopRequested = false
  @Published public private(set) var powerPaused = false
  @Published private var powerSuspended = false
  public var powerResuming: Bool { powerPaused && !powerSuspended }
  private var powerEpoch: UInt64 = 0
  private var powerResumeAttempts = 0
  private var powerRetryScheduled = false
  private var powerResumeBusy = false
  private var powerActionIssued = false
  private let powerDiagnostics: PowerDiagnosticLog?

  public func setPowerSuspended(_ suspended: Bool) {
    let changed = powerSuspended != suspended
    let arm =
      suspended && !powerPaused && !manualStopRequested && !stoppedOnPurpose
      && (remoteAccessRunning
        || (status["ownership"]["mode"] == .string("desktop")
          && status["selection"]["mode"] == .string("desktop")
          && status["desktop"]["loaded"] == .bool(true)))
    guard changed || arm else { return }
    powerSuspended = suspended
    powerEpoch &+= 1
    powerResumeAttempts = 0
    powerResumeBusy = false
    powerActionIssued = false
    if arm { powerPaused = true }
    powerDiagnostics?.record(
      .powerService,
      "suspended=\(suspended) resumeWanted=\(powerPaused)")
    if suspended && powerPaused { pendingReads.insert("status") }
    drainFollowup()
  }
  /// Remote access stopped by itself three times in ten minutes, so it was left off.
  @Published public private(set) var serviceKeepsStopping = false
  /// Starting desktop remote access was interrupted: the recorded change is desktop to desktop.
  var interruptedDesktopStart: Bool {
    let owner = status["ownership"]["transition"]
    return owner["source"] == .string("desktop") && owner["target"] == .string("desktop")
      && (status["transition"] == .null || status["transition"]["action"] == .string("start"))
  }
  /// A phone's pairing request can be answered: like `serviceAvailable`, but an out-of-date
  /// status doesn't block it.
  public var canAnswerPairing: Bool {
    canChangePairing && status["local"]["kind"] == .string("verified") && runtime != .null
  }
  public var serviceAvailable: Bool {
    canMutate && status["local"]["kind"] == .string("verified") && runtime != .null
  }

  /// Power readiness is not UI mutation availability. A metadata request may
  /// disable buttons while the last verified desktop process remains healthy.
  public func powerEligibility(power: ExternalPower, isLaptop: Bool) -> PowerEligibility {
    let usablePhase: Bool
    switch phase {
    case .unavailable, .unknownDelivery, .recovery: usablePhase = false
    default: usablePhase = true
    }
    let age = lastRefresh.map { now().timeIntervalSince($0) }
    let fresh = age.map { $0.isFinite && $0 >= 0 && $0 <= 10 } ?? false
    let verified =
      usablePhase && connection.isReady && quitCompletion == nil
      && status["ownership"]["mode"] == .string("desktop")
      && status["ownership"]["consented"] == .bool(true)
      && status["selection"]["mode"] == .string("desktop")
      && status["ownership"]["transition"] == .null && status["transition"] == .null
      && status["local"]["kind"] == .string("verified") && runtime != .null
      && status["desktop"]["loaded"] == .bool(true)
      && (runtime["pid"].number ?? 0) > 0
      && status["desktop"]["pid"] == runtime["pid"]
    return .init(
      power: power, desktopServiceVerified: verified, statusFresh: fresh, isLaptop: isLaptop)
  }

  public var canRestartService: Bool {
    serviceAvailable && status["ownership"]["mode"] != .string("headless")
  }
  public var pairingOwned: Bool { ownedFlow != nil }
  public var expected: JSONValue { .object(["revision": status["revision"], "runtime": runtime]) }
  public var runtime: JSONValue { status["local"]["status"]["process"] }
  private let connection: any ControllerConnection
  private let now: () -> Date
  private var ownedFlow: String?
  private var pairingRuntime: JSONValue = .null
  private var closeRequested = false
  private var refreshDevicesRequested = false
  private var pendingReads: Set<String> = []
  private var conflictNeeds: Set<String> = []
  private var quitCompletion: ((Bool) -> Void)?
  private var launchRequested = false
  private var launchHandled = false
  private var desktopMutationSent = false
  private var quitObserved = false
  private var backgroundReading = false
  private var pendingMutation: (() -> Void)?
  private var restartRequested = false
  /// `afterLoss` restarts remote access lost with an earlier connection. That service stops by
  /// itself once its connection is gone, so wait for it rather than mistake it for a running one.
  /// Any launch also waits for a service this controller doesn't own, such as the one of an app
  /// that is still quitting as this one opens (a new build, or the in-app update).
  public func launchDesktopIfConsented(afterLoss: Bool = false) {
    guard !launchHandled else { return }
    launchRequested = true
    powerDiagnostics?.record(.launch, "phase=requested afterLoss=\(afterLoss)")
    if powerSuspended && !manualStopRequested {
      powerPaused = true
      powerDiagnostics?.record(.powerService, "phase=parkStartup resumeWanted=true")
    }
    stopWaits = 0
    stopWaitsAfterLoss = afterLoss
    launchStartRetries = 0
    drainFollowup()
  }
  private let after: (TimeInterval, @escaping @MainActor () -> Void) -> Void
  /// Status reads made while waiting for an earlier service to stop; nil when not waiting.
  private var stopWaits: Int?
  /// The wait is for a lost connection's own service, which may still say it is this one's.
  private var stopWaitsAfterLoss = false
  /// A launch's desktop.start is in flight: a conflict means a service appeared meanwhile.
  private var launchStarting = false
  private var launchStartRetries = 0
  /// The launch's start met a conflict and waits to start again.
  private var launchRetrying = false
  /// Bumped when Quit, Stop or a reconnect cancels the launch: a retry already scheduled
  /// (a second after a busy refusal) then does nothing.
  private var launchRetryEpoch = 0
  private func cancelLaunchRetry() {
    launchRetrying = false
    // A start still in flight is no longer the launch's: its refusal isn't retried.
    launchStarting = false
    launchRetryEpoch &+= 1
    launchFailures = 0
  }
  /// The launch's start of remote access has failed this many times in a row and is being tried
  /// again. Without this, a start that failed outright (seen after a wake) left the app with no
  /// service, no further status reads and nothing on screen.
  @Published public private(set) var launchFailures = 0
  /// Failures only the owner can resolve. Their own notices say what to do; retrying can't help.
  private static let launchFailuresForOwner: Set<BridgeFailure> = [
    .approvalRequired, .upgradeRequired, .invalidConfig, .startupUnavailable, .deliveryUnknown,
  ]
  /// A conflict or busy refusal usually means an earlier app's service or controller is still
  /// going: the first few are retried at once or after a second. Anything else, and those once
  /// they keep coming, waits longer each time, up to a minute, and keeps trying.
  static func launchRetryDelay(_ failure: BridgeFailure, attempt: Int) -> TimeInterval {
    if attempt < 5, failure == .conflict { return 0 }
    if attempt < 5, failure == .busy { return 1 }
    return min(60, pow(2, Double(min(attempt, 6))))
  }
  /// No status has been read since the retry began: the one held is from before the start.
  private var launchRetryNeedsStatus = false
  private var stopWaitScheduled = false
  /// A desktop.start was sent and hasn't been answered either way. The connection's failure
  /// reaches the request before the loss is reported, so `phase` can't be used for this.
  private var desktopStartUnsettled = false
  public func disconnectForReconnect() {
    launchHandled = true
    launchRequested = false
    cancelLaunchRetry()
    pendingMutation = nil
    restartRequested = false
    closingOnPurpose = true
    connection.close()
  }

  public init(
    connection: any ControllerConnection, diagnostics: PowerDiagnosticLog? = nil,
    now: @escaping () -> Date = Date.init,
    after: @escaping (TimeInterval, @escaping @MainActor () -> Void) -> Void = { delay, action in
      DispatchQueue.main.asyncAfter(deadline: .now() + delay) { MainActor.assumeIsolated(action) }
    }
  ) {
    self.connection = connection
    self.powerDiagnostics = diagnostics
    self.now = now
    self.after = after
    connection.onEvent = { [weak self] in self?.event($0) }
    connection.onClosed = { [weak self] in
      guard let self else { return }
      let lost = !self.closingOnPurpose && self.quitCompletion == nil
      let wasRunning = self.remoteAccessRunning
      self.clearPairing()
      if self.quitCompletion != nil { self.abortQuit(.unavailable) }
      if self.phase != .unknownDelivery { self.phase = .unavailable }
      self.statusUnreadable = false
      if lost {
        self.connectionLost = true
        self.onConnectionLost?(wasRunning)
      }
    }
  }
  public func connect() {
    guard !busy, !backgroundReading, quitCompletion == nil else { return }
    phase = .busy("hello")
    connection.connect { [weak self] result in
      guard let self else { return }
      self.phase = .idle
      if self.quitCompletion != nil {
        self.finishQuit()
        return
      }
      switch result {
      case .success: self.refresh()
      case .failure(let error): self.fail(error)
      }
    }
  }
  public func refresh() { enqueueReads(["status"]) }
  /// UI conflicts and approval can coexist with a verified running service; background reads
  /// keep its evidence fresh without relaxing mutation or conflict gates, one at a time.
  private var mayReadInBackground: Bool {
    (phase == .idle || phase == .conflict || phase == .approval) && !backgroundReading
      && quitCompletion == nil && connection.isReady
  }
  /// After a background read: an action queued behind it marked the app busy, so the app returns
  /// to its observed state first; then Quit finishes, or the queued action or deferred reads run.
  private func continueAfterBackgroundRead(_ queued: (() -> Void)?) {
    if busy { phase = observedPhase }
    if quitCompletion != nil {
      finishQuit()
    } else if let queued {
      queued()
    } else {
      drainFollowup()
    }
  }
  /// Reads status unless one arrived within `age` seconds. Each read costs the controller several
  /// process launches, so a periodic check skips when another reader, such as keep-awake's own
  /// refresh, has just read it.
  public func refreshInBackground(ifOlderThan age: TimeInterval) {
    // A clock set backwards must not skip reads until it catches up.
    if let last = lastRefresh, case let elapsed = now().timeIntervalSince(last), elapsed >= 0,
      elapsed < age
    {
      return
    }
    refreshInBackground()
  }

  public func refreshInBackground() {
    guard mayReadInBackground else { return }
    backgroundReading = true
    connection.request("status", args: nil) { [weak self] result in
      guard let self else { return }
      self.backgroundReading = false
      let releaseRequested = self.closeRequested
      let queued = self.pendingMutation
      self.pendingMutation = nil
      switch result {
      case .success(let value):
        if value != self.status {
          self.acceptStatus(value)
        } else {
          self.lastRefresh = self.now()
          self.statusUnreadable = false
          self.phase = self.observedPhase
        }
        self.continueAfterBackgroundRead(queued)
      case .failure(let error):
        self.failStatusRead(error)
        if self.quitCompletion != nil {
          if releaseRequested { self.disconnectPairingOwner() }
          self.abortQuit(error)
        } else if releaseRequested {
          // A status that couldn't be read leaves the connection as it was: send the close.
          if self.keepsConnection(error) {
            self.drainFollowup()
          } else {
            self.disconnectPairingOwner()
          }
        } else if self.keepsConnection(error), !self.pendingReads.isEmpty {
          // Reads queued behind this one, such as a launch retry's status, still go out. With
          // none, nothing else runs on the status this read couldn't refresh.
          self.drainFollowup()
        }
      }
    }
  }
  public func loadSettings() { enqueueReads(["settings.get"]) }
  public func refreshSettings() { activateWindow("Settings") }
  public func loadDevices() { enqueueReads(["devices"]) }
  /// Reads each terminal's setup without disturbing other controls: a stopped service only
  /// clears the list, it never marks the whole app unavailable.
  public func loadTerminals() { terminalRequest("terminals", args: nil) }
  /// Connect iTerm2: lets the service make macOS and iTerm2 ask. Returns before they answer.
  /// A click while a read is out waits for it, like any other action, instead of being lost.
  public func connectTerminal(_ name: String) {
    if backgroundReading {
      guard pendingMutation == nil, canMutate else { return }
      pendingMutation = { [weak self] in self?.connectTerminal(name) }
      // Like any queued action, other actions wait instead of being dropped.
      phase = .busy("terminals.connect")
      return
    }
    terminalRequest("terminals.connect", args: .object(["name": .string(name)]))
  }
  private func terminalRequest(_ command: String, args: JSONValue?) {
    guard mayReadInBackground, status["local"]["kind"] == .string("verified") else {
      if status != .null, status["local"]["kind"] != .string("verified") { terminals = nil }
      return
    }
    backgroundReading = true
    connection.request(command, args: args) { [weak self] result in
      guard let self else { return }
      self.backgroundReading = false
      if case .success(let value) = result {
        self.terminalsUnsupported = value["supported"] == .bool(false)
        self.terminals = self.terminalsUnsupported ? nil : TerminalSetup.list(value)
      } else {
        self.terminals = nil
      }
      let queued = self.pendingMutation
      self.pendingMutation = nil
      self.continueAfterBackgroundRead(queued)
    }
  }
  public func loadAgents() { agentsRequest("agents", args: nil) }
  /// Adds the helpers that give the phone each agent's full history. The service needn't run:
  /// this only edits the agents' settings. `then` runs once the change has settled.
  public func setupAgents(_ kinds: [String], then: (() -> Void)? = nil) {
    agentsChange(
      "agents.setup", args: .object(["kinds": .array(kinds.map(JSONValue.string))]), then)
  }
  public func skipAgents(_ kinds: [String], then: (() -> Void)? = nil) {
    agentsChange("agents.skip", args: .object(["kinds": .array(kinds.map(JSONValue.string))]), then)
  }
  public func removeAgent(_ kind: String) {
    agentsChange("agents.remove", args: .object(["kind": .string(kind)]), nil)
  }
  private func agentsChange(_ command: String, args: JSONValue, _ then: (() -> Void)?) {
    if backgroundReading {
      guard pendingMutation == nil, canMutate else { return }
      pendingMutation = { [weak self] in self?.agentsChange(command, args: args, then) }
      phase = .busy(command)
      return
    }
    agentsRequest(command, args: args, then: then)
  }
  private func agentsRequest(_ command: String, args: JSONValue?, then: (() -> Void)? = nil) {
    guard mayReadInBackground else { return }
    backgroundReading = true
    connection.request(command, args: args) { [weak self] result in
      guard let self else { return }
      self.backgroundReading = false
      var succeeded = false
      switch result {
      case .success(let value):
        self.agents = AgentSetup.list(value)
        self.agentsFailure = nil
        if args != nil { self.agentsChangeFailure = nil }
        succeeded = true
      case .failure:
        // Never show a stale list after a change that may not have happened.
        self.agents = nil
        if args == nil {
          self.agentsFailure = "Shellbell couldn't check your coding agents."
        } else {
          self.agentsChangeFailure =
            "Shellbell couldn't change your coding agents' settings. You can skip this and set them up later in Settings."
        }
      }
      let queued = self.pendingMutation
      self.pendingMutation = nil
      // A follow-up, such as starting the service after setup, runs like any queued action, and
      // only once the change has worked: after a failure the owner sees why and chooses again.
      self.continueAfterBackgroundRead(queued ?? (succeeded ? then : nil))
    }
  }
  public func loadDiagnostics() { enqueueReads(["diagnostics"]) }
  /// Used by explicit showing and native focus callbacks. Only reads coalesce;
  /// the fixed set bounds deferred work and never replays mutations.
  public func activateWindow(_ name: String) {
    if name == "Advanced" {
      enqueueReads(["status", "settings.get", "diagnostics"])
      return
    }
    let payload = ["Settings": "settings.get", "Devices": "devices", "Diagnostics": "diagnostics"][
      name]
    enqueueReads(payload.map { ["status", $0] } ?? ["status"])
  }
  private func enqueueReads(_ commands: [String]) {
    guard quitCompletion == nil else { return }
    pendingReads.formUnion(commands.filter { phase != .busy($0) })
    drainFollowup()
  }
  private func mutation(
    _ command: String, extra: [String: JSONValue] = [:], recovery: Bool = false,
    pairingChange: Bool = false, success: ((JSONValue) -> Void)? = nil
  ) {
    let admitted =
      canMutate || (pairingChange && canChangePairing)
      || (recovery && !busy && status != .null && connection.isReady && quitCompletion == nil)
    if backgroundReading {
      guard pendingMutation == nil, admitted else { return }
      let basis = expected
      let ownerRevision = status["ownership"]["revision"]
      pendingMutation = { [weak self] in
        guard let self else { return }
        guard self.expected == basis, self.status["ownership"]["revision"] == ownerRevision else {
          let releaseRequested = self.closeRequested
          self.fail(.conflict)
          if releaseRequested { self.disconnectPairingOwner() }
          return
        }
        self.mutation(
          command, extra: extra, recovery: recovery, pairingChange: pairingChange,
          success: success)
      }
      phase = .busy(command)
      return
    }
    guard admitted else { return }
    var args = extra
    args["expect"] = expected
    if command.hasPrefix("desktop.") || command.hasPrefix("ownership.") {
      args["ownerRevision"] = status["ownership"]["revision"]
    }
    send(command, args: .object(args), success: success ?? { self.acceptStatus($0) })
  }
  public func start(mode: String, migrateLegacy: Bool = false, stateDir: String? = nil) {
    var args: [String: JSONValue] = [
      "mode": .string(mode), "migrateLegacy": .bool(migrateLegacy), "consent": .bool(true),
    ]
    if let stateDir { args["stateDir"] = .string(stateDir) }
    mutation("service.start", extra: args)
  }
  public func stop() { mutation("service.stop") }
  public func setupDesktop() { mutation("desktop.setup", extra: ["consent": .bool(true)]) }
  public func startDesktop() {
    powerEpoch &+= 1
    powerResumeAttempts = 0
    powerResumeBusy = false
    manualStopRequested = false
    if powerSuspended {
      powerPaused = true
      stoppedOnPurpose = false
      powerActionIssued = false
      launchHandled = true
      launchRequested = false
      cancelLaunchRetry()
      restartRequested = false
      pendingReads.insert("status")
      drainFollowup()
    } else {
      powerPaused = false
      mutation("desktop.start")
    }
  }
  public func stopDesktop() {
    powerEpoch &+= 1
    powerResumeBusy = false
    let wasPaused = powerPaused
    manualStopRequested = wasPaused
    powerDiagnostics?.record(.powerService, "phase=manualStop resumeWanted=false")
    powerPaused = false
    launchRequested = false
    cancelLaunchRetry()
    launchHandled = true
    restartRequested = false
    if wasPaused && status["local"]["kind"] == .string("absent")
      && status["desktop"]["loaded"] == .bool(false)
    {
      stoppedOnPurpose = true
      return
    }
    mutation("desktop.stop", recovery: true)
  }
  public func setLoginStartup(_ enabled: Bool) {
    mutation("desktop.login.set", extra: ["enabled": .bool(enabled)])
  }
  public func convertOwnership(to target: String = "desktop") {
    mutation(
      "ownership.convert", extra: ["target": .string(target), "consent": .bool(true)],
      recovery: true)
  }
  public func recoverOwnership() {
    guard status["ownership"]["transition"]["id"] != .null else { return }
    mutation(
      "ownership.recover", extra: ["intentId": status["ownership"]["transition"]["id"]],
      recovery: true)
  }
  public func restart() {
    guard canRestartService else { return }
    if status["ownership"]["mode"] == .string("desktop") {
      mutation("desktop.stop") { value in
        self.acceptStatus(value)
        self.restartRequested = true
      }
    } else {
      mutation("service.restart")
    }
  }
  public func remove() { mutation("service.remove", recovery: true) }
  public func recover(action: String, restartPrevious: Bool = false) {
    mutation(
      "service.recover",
      extra: [
        "action": .string(action), "restartPrevious": .bool(restartPrevious),
        "consent": .bool(true),
      ], recovery: true)
  }
  public func saveSettings(
    changes: [String: String], revision: JSONValue, saved: @escaping (JSONValue) -> Void = { _ in }
  ) {
    guard revision != .null else { return }
    let batch = changes.sorted { $0.key < $1.key }.map {
      JSONValue.object(["key": .string($0.key), "value": .string($0.value)])
    }
    mutation(
      "settings.set",
      extra: ["configRevision": revision, "changes": .array(batch)]
    ) {
      self.settings = $0
      saved($0)
    }
  }
  public func revoke(_ fingerprint: String) {
    guard serviceAvailable else { return }
    mutation("devices.revoke", extra: ["phoneFp": .string(fingerprint)]) { _ in
      self.refreshDevicesRequested = true
    }
  }
  public func openPairing() {
    guard serviceAvailable, ownedFlow == nil else { return }
    let owner = runtime
    mutation("pairing.open") { value in
      self.pairing = value
      self.ownedFlow = value["flowId"].string
      self.pairingRuntime = owner
      self.consent = .null
    }
  }
  public func closePairing() {
    guard ownedFlow != nil || phase == .busy("pairing.open") else { return }
    closeRequested = true
    pairing = .null
    consent = .null
    drainFollowup()
  }
  public func confirmPairing(accept: Bool, challengeId: String) {
    guard canAnswerPairing, pairingRuntime == runtime, let ownedFlow, consent != .null,
      consent["flowId"] == .string(ownedFlow),
      consent["challengeId"] == .string(challengeId), !expired
    else { return }
    let challenge = consent
    mutation(
      "pairing.confirm",
      extra: [
        "flowId": .string(ownedFlow), "challengeId": challenge["challengeId"],
        "phoneFp": challenge["phoneFp"], "accept": .bool(accept),
      ], pairingChange: true
    ) { _ in
      if self.consent["challengeId"] == challenge["challengeId"] { self.consent = .null }
      self.refreshDevicesRequested = true
    }
  }
  private var expired: Bool {
    (pairing["expiresAt"].number ?? 0) <= now().timeIntervalSince1970 * 1000
  }
  public func tick() { if pairing != .null && expired { closePairing() } }
  public func quit(_ completion: @escaping (Bool) -> Void) {
    guard quitCompletion == nil else { return }
    powerEpoch &+= 1
    powerResumeBusy = false
    powerPaused = false
    manualStopRequested = true
    restartRequested = false
    launchRequested = false
    cancelLaunchRetry()
    quitCompletion = completion
    quitFailed = false
    quitObserved = false
    pendingReads.removeAll()
    if !busy { finishQuit() }
  }
  private func finishQuit() {
    guard quitCompletion != nil, !busy, !backgroundReading else { return }
    let needsDesktopCheck =
      status["ownership"]["mode"] == .string("desktop") || desktopMutationSent || quitCheckRequired
    if !needsDesktopCheck {
      completeQuit()
      return
    }
    guard connection.isReady else {
      abortQuit(.unavailable)
      return
    }
    if let ownedFlow {
      quitRequest(
        "pairing.close", args: .object(["expect": expected, "flowId": .string(ownedFlow)])
      ) { _ in
        self.clearPairing()
        self.finishQuit()
      }
      return
    }
    if !quitObserved {
      quitRequest("status") { value in
        self.acceptStatus(value)
        self.quitObserved = true
        self.finishQuit()
      }
      return
    }
    guard status["selection"]["mode"] == .string("desktop") else {
      completeQuit()
      return
    }
    quitRequest(
      "desktop.stop",
      args: .object([
        "expect": expected, "ownerRevision": status["ownership"]["revision"],
      ])
    ) { value in
      self.acceptStatus(value)
      guard value["local"]["kind"] == .string("absent"),
        value["desktop"]["loaded"] == .bool(false)
      else {
        self.abortQuit(.operationFailed)
        return
      }
      self.completeQuit()
    }
  }
  private func quitRequest(
    _ command: String, args: JSONValue? = nil, success: @escaping (JSONValue) -> Void
  ) {
    phase = .busy(command)
    connection.request(command, args: args) { [weak self] result in
      guard let self, self.quitCompletion != nil else { return }
      self.phase = .idle
      switch result {
      case .success(let value): success(value)
      case .failure(let error): self.abortQuit(error)
      }
    }
  }
  private func abortQuit(_ error: BridgeFailure) {
    let completion = quitCompletion
    quitCompletion = nil
    quitFailed = true
    fail(error)
    completion?(false)
  }
  private func completeQuit() {
    let completion = quitCompletion
    quitCompletion = nil
    clearPairing()
    closingOnPurpose = true
    connection.close()
    completion?(true)
  }
  private func clearPairing() {
    ownedFlow = nil
    pairing = .null
    consent = .null
    pairingRuntime = .null
    closeRequested = false
    refreshDevicesRequested = false
  }
  private func acceptStatus(_ value: JSONValue) {
    let previous = runtime
    let wasServing = Self.serving(status)
    status = value
    lastRefresh = now()
    statusUnreadable = false
    // A read still queued is the one the retry waits for: this one began before it asked.
    if !pendingReads.contains("status") { launchRetryNeedsStatus = false }
    if Self.serving(value) {
      serviceKeepsStopping = false
      if launchFailures > 0 {
        powerDiagnostics?.record(.launch, "phase=running failuresBefore=\(launchFailures)")
      }
      launchFailures = 0
    } else if wasServing, !stoppedOnPurpose, !manualStopRequested, quitCompletion == nil,
      value["ownership"]["mode"] == .string("desktop"), value["local"]["kind"] == .string("absent"),
      value["desktop"]["loaded"] != .bool(true), value["ownership"]["transition"] == .null,
      value["transition"] == .null
    {
      serviceStopped()
    }
    if previous != runtime && ownedFlow != nil {
      clearPairing()
      connection.close()
      phase = .unavailable
      return
    }
    phase = observedPhase
  }
  private var observedPhase: ControllerPhase {
    if !conflictNeeds.isEmpty { return .conflict }
    if status["transition"]["phase"] == .string("awaiting-approval")
      || status["persistent"]["registration"] == .string("requires-approval")
    {
      return .approval
    }
    return status["transition"] != .null || status["ownership"]["transition"] != .null
      ? .recovery : .idle
  }
  /// The last settings.set was refused for a value; the notice asks for a correction.
  private var settingsRejected = false
  /// A read that was slow, refused as busy or not understood leaves the connection and the
  /// service as they were. Keep the last status, which goes stale and is read again on the next
  /// tick, rather than treating the whole controller as unavailable.
  /// A status read that failed while the controller still answers: keep the connection and say
  /// the status is out of date, instead of calling the whole controller unavailable.
  private func failStatusRead(_ error: BridgeFailure) {
    guard connection.isReady, [.timeout, .busy, .badRequest, .operationFailed].contains(error)
    else {
      fail(error)
      return
    }
    if error != .busy { statusUnreadable = true }
    phase = observedPhase
  }
  private func failRead(_ error: BridgeFailure) {
    guard connection.isReady, [.timeout, .busy, .badRequest].contains(error) else {
      fail(error)
      return
    }
    phase = observedPhase
  }
  private func fail(_ error: BridgeFailure) {
    self.error = error
    switch error {
    case .deliveryUnknown:
      phase = .unknownDelivery
      clearPairing()
    case .approvalRequired: phase = .approval
    case .conflict: phase = .conflict
    case .recoveryRequired, .unsafeState: phase = .recovery
    case .startupUnavailable: phase = observedPhase
    default: phase = .unavailable
    }
    // The connection itself is in question now, which says more than an out-of-date status.
    if phase == .unavailable || phase == .unknownDelivery { statusUnreadable = false }
  }
  private func send(
    _ command: String, args: JSONValue? = nil, success: @escaping (JSONValue) -> Void
  ) {
    guard !busy, !backgroundReading, quitCompletion == nil, connection.isReady else { return }
    phase = .busy(command)
    let lifecycle =
      command.hasPrefix("service.") || command.hasPrefix("desktop.")
      || command.hasPrefix("ownership.")
    if lifecycle { serviceError = nil }
    // Commands that end with the desktop service running, and those that stop it on purpose.
    let toDesktop = command == "ownership.convert" && args?["target"] == .string("desktop")
    let startsRemoteAccess =
      ["desktop.start", "desktop.setup"].contains(command) || toDesktop
      || (command == "ownership.recover"
        && status["ownership"]["transition"]["target"] == .string("desktop"))
    if startsRemoteAccess { desktopStartUnsettled = true }
    let intentBefore = stoppedOnPurpose
    if startsRemoteAccess { manualStopRequested = false }
    if startsRemoteAccess {
      stoppedOnPurpose = false
    } else if ["desktop.stop", "ownership.convert", "service.stop", "service.remove"].contains(
      command)
    {
      stoppedOnPurpose = true
    }
    if ["ownership.convert", "service.stop", "service.remove"].contains(command) {
      // The owner's own choice: a launch start waiting to be tried again no longer is.
      launchHandled = true
      launchRequested = false
      cancelLaunchRetry()
      powerEpoch &+= 1
      powerResumeBusy = false
      powerPaused = false
      if !startsRemoteAccess { manualStopRequested = true }
    }
    if command.hasPrefix("desktop.") || command.hasPrefix("ownership.") {
      desktopMutationSent = true
    }
    if conflictNeeds.isEmpty { error = nil }
    settingsRejected = false
    connection.request(command, args: args) { [weak self] result in
      guard let self else { return }
      let releaseRequested = self.closeRequested
      if startsRemoteAccess, result.failureValue != .deliveryUnknown {
        self.desktopStartUnsettled = false
      }
      // A service that appeared between the launch's status read and its start, such as an
      // earlier app's still stopping: wait for it again, a few times, then leave it.
      let launchCommand = command == "desktop.start" || command == "ownership.recover"
      let launchStart = launchCommand && self.launchStarting
      if launchCommand { self.launchStarting = false }
      // A start refused as busy, such as while the quitting app's controller still holds the
      // owner record, is tried again a second later, on a fresh status. A start that failed any
      // other way is tried again too, more slowly, and the app says so meanwhile.
      if launchStart, let failure = result.failureValue,
        !Self.launchFailuresForOwner.contains(failure)
      {
        let attempt = self.launchStartRetries
        self.launchStartRetries += 1
        let delay = Self.launchRetryDelay(failure, attempt: attempt)
        if ![.conflict, .busy].contains(failure) || attempt >= 5 { self.launchFailures += 1 }
        self.powerDiagnostics?.record(
          .launch,
          "phase=startFailed command=\(command) failure=\(failure.rawValue) attempt=\(attempt + 1) "
            + "retryIn=\(Int(delay))")
        let epoch = self.launchRetryEpoch
        let retry = { [weak self] in
          guard let self, self.launchRetryEpoch == epoch else { return }
          // Not `launchRequested`: a refused start is still not remote access to restore.
          self.launchRetrying = true
          self.launchRetryNeedsStatus = true
          self.stopWaits = 0
          self.stopWaitsAfterLoss = false
        }
        if delay == 0 {
          retry()
          self.pendingReads.insert("status")
        } else {
          self.after(delay) { [weak self] in
            guard let self, self.launchRetryEpoch == epoch else { return }
            retry()
            // Queued even behind a status read still out, which began before this pause: the
            // retry starts only on one read after it.
            self.pendingReads.insert("status")
            self.drainFollowup()
          }
        }
      }
      switch result {
      case .success(let data):
        self.conflictNeeds.remove(command)
        self.phase = self.observedPhase
        if self.conflictNeeds.isEmpty { self.error = nil }
        success(data)
      case .failure(let error):
        if command == "pairing.confirm", !releaseRequested {
          if error == .operationFailed, let answered = args?["challengeId"],
            self.consent["challengeId"] == answered
          {
            self.consent = .null
          }
          self.pendingReads.insert("status")
        }
        if lifecycle {
          self.serviceError = error
          if error == .operationFailed || error == .recoveryRequired {
            self.pendingReads.insert("status")
          }
        }
        if error == .conflict {
          self.conflictNeeds = command == "settings.set" ? ["status", "settings.get"] : ["status"]
        }
        if command == "settings.set", error == .invalidConfig {
          // A refused save leaves the running service as it was. The code also covers a saved file
          // that cannot be read; the notice names both. (From settings.get it can only mean the
          // file, which takes the usual unavailable path.)
          self.error = error
          self.settingsRejected = true
          self.phase = self.observedPhase
        } else if args == nil {
          if command == "status" { self.failStatusRead(error) } else { self.failRead(error) }
        } else if error == .busy, self.connection.isReady {
          // Something else holds the controller for a moment, such as `shellbell pair` in a
          // terminal. The connection is fine: show what is current and let the owner try again.
          self.error = error
          self.phase = self.observedPhase
          self.pendingReads.insert("status")
          // Refused before it ran, so the service is as it was; so is the reason it is running.
          self.stoppedOnPurpose = intentBefore
          if command == "desktop.start" {
            self.powerResumeBusy = true
            self.retryPowerResumeAfterBusy()
          }
        } else if command.hasPrefix("pairing."), releaseRequested || command == "pairing.close",
          self.keepsConnection(error)
        {
          // A pairing request failed as its pairing was being closed, with the connection fine;
          // most likely the status can't be read either. The pairing is dropped here, so read
          // the status again rather than calling the whole controller unavailable.
          self.phase = self.observedPhase
          self.pendingReads.insert("status")
        } else {
          self.fail(error)
        }
        // Closing the owner connection releases any server-side flow even when an
        // expected revision is stale or the failed result leaves delivery unknown.
        // Never retry the mutation that just failed, including pairing.close itself.
        if releaseRequested { self.releasePairing(after: error) }
      }
      if self.quitCompletion != nil { self.finishQuit() } else { self.drainFollowup() }
    }
  }
  /// An uncertain stop closes only this bridge's desktop child, never a headless service.
  private func drivePowerService() -> Bool {
    guard powerPaused, !connectionLost, status != .null else { return false }
    guard status["ownership"]["mode"] == .string("desktop"),
      status["selection"]["mode"] == .string("desktop"),
      status["ownership"]["consented"] == .bool(true)
    else {
      powerPaused = false
      return false
    }
    guard status["ownership"]["transition"] == .null, status["transition"] == .null else {
      return false
    }
    let age = lastRefresh.map { now().timeIntervalSince($0) }
    let fresh = age.map { $0.isFinite && $0 >= 0 && $0 <= 10 } ?? false
    if powerSuspended {
      if fresh && !statusUnreadable && status["local"]["kind"] == .string("absent")
        && status["desktop"]["loaded"] == .bool(false)
      {
        powerDiagnostics?.record(.powerService, "phase=paused verifiedStop=true")
        return false
      }
      guard Self.serving(status) || status["desktop"]["loaded"] == .bool(true) else { return false }
      if powerActionIssued || statusUnreadable || phase == .unavailable || phase == .unknownDelivery
      {
        powerDiagnostics?.record(.powerService, "phase=closeOwnerAfterUnverifiedStop")
        connection.close()
        return true
      }
      guard fresh else { return false }
      guard powerEligibility(power: .ac, isLaptop: true).desktopServiceVerified else {
        powerDiagnostics?.record(.powerService, "phase=closeOwnerForUnverifiedRuntime")
        connection.close()
        return true
      }
      powerActionIssued = true
      powerDiagnostics?.record(.powerService, "phase=pauseDesktop")
      mutation("desktop.stop", recovery: true)
      return true
    }
    if Self.serving(status) {
      powerPaused = false
      powerResumeAttempts = 0
      powerDiagnostics?.record(.powerService, "phase=running verifiedStart=true")
      serviceError = nil
      if error == .busy { error = nil }
      return false
    }
    guard fresh, !statusUnreadable, !powerActionIssued,
      status["local"]["kind"] == .string("absent"),
      status["desktop"]["loaded"] == .bool(false),
      phase == .idle || phase == .conflict || phase == .approval
    else { return false }
    powerActionIssued = true
    powerResumeBusy = false
    powerResumeAttempts += 1
    powerDiagnostics?.record(.powerService, "phase=resumeDesktop attempt=\(powerResumeAttempts)")
    mutation("desktop.start", recovery: true)
    return true
  }

  /// Busy is a positive pre-delivery refusal. Retry only after a fresh status,
  /// with bounded attempts and an epoch fence against later power/manual intent.
  private func retryPowerResumeAfterBusy() {
    guard powerResuming, powerActionIssued, powerResumeBusy, !desktopStartUnsettled,
      powerResumeAttempts < 3, !powerRetryScheduled
    else {
      return
    }
    powerRetryScheduled = true
    let epoch = powerEpoch
    after(1) { [weak self] in
      guard let self else { return }
      self.powerRetryScheduled = false
      guard self.powerEpoch == epoch else {
        self.retryPowerResumeAfterBusy()
        return
      }
      guard self.powerResuming, !self.manualStopRequested, !self.connectionLost else { return }
      self.powerResumeBusy = false
      self.powerActionIssued = false
      self.lastRefresh = nil
      self.pendingReads.insert("status")
      self.drainFollowup()
    }
  }

  private func drainFollowup() {
    guard !busy, !backgroundReading, quitCompletion == nil else { return }
    if closeRequested {
      guard let ownedFlow, canChangePairing else {
        disconnectPairingOwner()
        return
      }
      // Keep the intent until the admitted close settles. An error disconnects
      // the owning client; a success clears the intent together with ownership.
      mutation("pairing.close", extra: ["flowId": .string(ownedFlow)], pairingChange: true) { _ in
        let refresh = self.refreshDevicesRequested
        self.clearPairing()
        self.refreshDevicesRequested = refresh
      }
      return
    } else if refreshDevicesRequested {
      refreshDevicesRequested = false
      pendingReads.insert("devices")
    }
    guard connection.isReady else { return }
    if drivePowerService() { return }
    if restartRequested {
      restartRequested = false
      startDesktop()
      return
    }
    for command in ["status", "settings.get", "devices", "diagnostics"]
    where pendingReads.contains(command) {
      pendingReads.remove(command)
      send(command) { value in
        switch command {
        case "status": self.acceptStatus(value)
        case "settings.get": self.settings = value
        case "devices": self.devices = value.array ?? []
        default: self.diagnostics = value["checks"].array ?? []
        }
      }
      return
    }
    if (launchRequested && !launchHandled || launchRetrying) && status != .null {
      if powerSuspended && powerPaused { return }
      if launchRetrying && launchRetryNeedsStatus {
        // The status read for the retry failed: read again shortly, a bounded number of times.
        guard !stopWaitScheduled else { return }
        let waits = stopWaits ?? 0
        guard waits < 120 else {
          launchRetrying = false
          return
        }
        stopWaits = waits + 1
        stopWaitScheduled = true
        after(0.5) { [weak self] in
          self?.stopWaitScheduled = false
          self?.refresh()
        }
        return
      }
      // A service shutting down still answers as running. After a loss, about 15 seconds covers
      // its own 10-second stop limit; after that it is treated as running. The new controller
      // did not start it, so it may also report it as someone else's. On any launch, a service
      // this controller doesn't own belongs to an app still quitting, or to another copy of the
      // app that keeps running: up to a minute, then it is left running.
      let kind = status["local"]["kind"].string
      let notOwned = kind != nil && kind != "absent" && status["desktop"]["loaded"] != .bool(true)
      let stillStopping =
        stopWaitsAfterLoss
        ? ["verified", "unverified"].contains(kind)
          || (kind == "foreign" && status["desktop"]["loaded"] != .bool(true))
        : notOwned
      if let waits = stopWaits, waits < (stopWaitsAfterLoss ? 30 : 120),
        status["ownership"]["mode"] == .string("desktop"),
        stillStopping
      {
        guard !stopWaitScheduled else { return }
        if waits % 10 == 0 {
          powerDiagnostics?.record(
            .launch,
            "phase=waitForEarlierService kind=\(kind ?? "none") waits=\(waits) "
              + "afterLoss=\(stopWaitsAfterLoss)")
        }
        stopWaits = waits + 1
        stopWaitScheduled = true
        after(0.5) { [weak self] in
          self?.stopWaitScheduled = false
          self?.refresh()
        }
        return
      }
      launchHandled = true
      launchRequested = false
      launchRetrying = false
      stopWaits = nil
      let decision: String
      if status["ownership"]["mode"] != .string("desktop")
        || status["ownership"]["consented"] != .bool(true)
      {
        decision = "notDesktop"
      } else if status["local"]["kind"] != .string("absent") {
        decision = "serviceAlreadyThere"
      } else if status["ownership"]["transition"] == .null, status["transition"] == .null {
        decision = "start"
        launchStarting = true
        startDesktop()
        if phase != .busy("desktop.start") { launchStarting = false }
      } else if interruptedDesktopStart {
        // The app or its controller stopped part-way through starting remote access. Continuing
        // the recorded start is what Continue Setup does; a change of mode still waits for it.
        decision = "continueStart"
        launchStarting = true
        recoverOwnership()
        if phase != .busy("ownership.recover") { launchStarting = false }
      } else {
        decision = "otherChangeInProgress"
      }
      powerDiagnostics?.record(
        .launch,
        "phase=decide decision=\(decision) kind=\(status["local"]["kind"].string ?? "none") "
          + "sent=\(launchStarting) failures=\(launchFailures)")
      // Nothing left to start, or nothing this launch may start: no retry is pending any more.
      if !launchStarting { launchFailures = 0 }
    }
  }
  /// Failures that leave the connection, and the service on it, as they were.
  private func keepsConnection(_ error: BridgeFailure) -> Bool {
    connection.isReady && [.operationFailed, .timeout, .badRequest, .busy].contains(error)
  }
  /// A pairing close was asked for and a request failed. Ending the connection releases the flow
  /// for certain but stops remote access, dropping every phone; so a failure that leaves the
  /// connection as it was only drops the pairing here. Its flow then expires by itself, and no
  /// phone can pair meanwhile, because pairing needs a confirmation this app no longer gives.
  private func releasePairing(after error: BridgeFailure) {
    if keepsConnection(error) { clearPairing() } else { disconnectPairingOwner() }
  }
  private func disconnectPairingOwner() {
    clearPairing()
    connection.close()
  }
  private func event(_ value: JSONValue) {
    guard let ownedFlow, value["flowId"] == .string(ownedFlow), pairingRuntime == runtime else {
      return
    }
    if value["event"] == .string("pairing.closed") {
      clearPairing()
      refreshDevicesRequested = true
      drainFollowup()
    } else if !expired, value["challengeId"] != consent["challengeId"] {
      consent = value
    }
  }
}

extension Result where Failure == BridgeFailure {
  fileprivate var failureValue: BridgeFailure? {
    if case .failure(let error) = self { error } else { nil }
  }
}
