import Combine
import Foundation

public enum PowerStatus: Equatable {
  case off, waitingForPower, waitingForService, checking, active, restoring
  case setupRequired, helperUnavailable, conflict, recoveryRequired, maintenance, interrupted
}

/// Desktop power orchestration is deliberately independent of window visibility,
/// relay reachability and phone count. The native driver ticks it continuously.
@MainActor public final class PowerController: ObservableObject {
  @Published public private(set) var preferences: PowerPreferences
  @Published public private(set) var status = PowerStatus.off
  @Published public private(set) var lidActive = false
  @Published public private(set) var idleSystemActive = false
  @Published public private(set) var idleDisplayActive = false
  @Published public private(set) var isLaptop = false
  @Published public private(set) var powerSource: ExternalPower = .unknown
  @Published public private(set) var closedLidInterrupted = false
  @Published public private(set) var systemObservation: PowerSystemObservation?
  @Published public private(set) var idleSystemHealth = PowerAssertionHealth.off
  @Published public private(set) var idleDisplayHealth = PowerAssertionHealth.off
  @Published public private(set) var closedLidStatus = PowerStatus.off
  private let diagnostics: PowerDiagnosticLog?
  private let assertions: PowerAssertionController
  private let helperAvailable: () -> Bool
  private let helperFactory: () throws -> any PowerHelperConnection
  private let eligibility: () -> PowerEligibility
  private let observation: () -> PowerSystemObservation?
  private let refreshService: () -> Void
  private let now: () -> TimeInterval
  private var helper: (any PowerHelperConnection)?
  private var helperState: PowerRemoteState?
  private var lease: UUID?
  private var leaseUntil: TimeInterval = 0
  private var renewAt: TimeInterval = 0
  private var nextRefresh: TimeInterval = 0
  private var nextAttempt: TimeInterval = 0
  private var generation: UInt64 = 0
  private var pending: PowerVerb?
  private var needsRecovery = false
  private var restoring = false
  private var connectionFailed = false
  private var stopping = false
  private var quitCompletions: [(Bool) -> Void] = []

  public init(
    preferences: PowerPreferences, diagnostics: PowerDiagnosticLog? = nil,
    assertions: PowerAssertionController,
    helperAvailable: @escaping () -> Bool,
    helperFactory: @escaping () throws -> any PowerHelperConnection,
    eligibility: @escaping () -> PowerEligibility,
    observation: @escaping () -> PowerSystemObservation?, refreshService: @escaping () -> Void,
    now: @escaping () -> TimeInterval
  ) {
    self.preferences = preferences.normalized
    self.diagnostics = diagnostics
    self.assertions = assertions
    self.helperAvailable = helperAvailable
    self.helperFactory = helperFactory
    self.eligibility = eligibility
    self.observation = observation
    self.refreshService = refreshService
    self.now = now
  }

  public func setPreferences(_ value: PowerPreferences) {
    let value = value.normalized
    if value.keepAwake != preferences.keepAwake || value.allowLidSleep != preferences.allowLidSleep
    {
      acknowledgeClosedLidInterruption()
    }
    if preferences != value { preferences = value }
    nextAttempt = 0
    tick()
  }

  /// Keep-awake on, or something still to restore. Otherwise only an open Settings window
  /// needs the system's sleep state, so the app need not keep running `pmset`.
  public var needsSystemObservation: Bool { preferences.keepAwake || status != .off }

  public func tick() {
    if preferences.keepAwake && !stopping && now() >= nextRefresh {
      nextRefresh = now() + 5
      refreshService()
    }
    reconcile()
  }

  public func resume() {
    guard quitCompletions.isEmpty else { return }
    stopping = false
    nextRefresh = 0
    nextAttempt = 0
    tick()
  }

  public func prepareToQuit(_ completion: @escaping (Bool) -> Void) {
    stopping = true
    quitCompletions.append(completion)
    nextAttempt = 0
    reconcile()
  }
  public func retryClosedLid() {
    guard acknowledgeClosedLidInterruption() else { return }
    tick()
  }

  @discardableResult
  private func acknowledgeClosedLidInterruption() -> Bool {
    guard closedLidInterrupted, pending == nil, !needsRecovery, quitCompletions.isEmpty else {
      return false
    }
    // A new authenticated connection acknowledges the observed interruption.
    // Its fresh status must prove idle before an explicit new acquisition.
    dropHelper()
    closedLidInterrupted = false
    nextAttempt = 0
    return true
  }

  /// Use only after verified cleanup when replacing the desktop bridge.
  public func closeConnection() {
    dropHelper()
    updateStatus()
  }

  private var demand: PowerDemand {
    if stopping {
      return .init(preventIdleSystem: false, preventIdleDisplay: false, requestClosedLid: false)
    }
    let requested = powerDemand(preferences, eligibility())
    return .init(
      preventIdleSystem: requested.preventIdleSystem,
      preventIdleDisplay: requested.preventIdleDisplay,
      requestClosedLid: requested.requestClosedLid && !closedLidInterrupted)
  }

  private func reconcile() {
    let laptop = eligibility().isLaptop
    if isLaptop != laptop { isLaptop = laptop }
    assertions.reconcile(demand)
    if idleSystemHealth != assertions.systemHealth { idleSystemHealth = assertions.systemHealth }
    if idleDisplayHealth != assertions.displayHealth {
      idleDisplayHealth = assertions.displayHealth
    }
    if idleSystemActive != assertions.systemActive { idleSystemActive = assertions.systemActive }
    if idleDisplayActive != assertions.displayActive {
      idleDisplayActive = assertions.displayActive
    }
    updateStatus()
    advance()
  }

  private func advance() {
    guard pending == nil else { return }
    let wanted = demand.requestClosedLid
    guard wanted || needsRecovery else {
      finishQuit()
      return
    }
    // Safety cleanup is never delayed by the normal polling/renewal backoff.
    // Try the existing authenticated connection even if approval was revoked.
    if let lease, helper != nil, !wanted || restoring || !helperAvailable() {
      perform(.release, leaseID: lease)
      return
    }
    guard helperAvailable() else {
      updateStatus()
      finishQuit()
      return
    }
    guard now() >= nextAttempt || !quitCompletions.isEmpty else {
      finishQuit()
      return
    }
    if helper == nil {
      do {
        helper = try helperFactory()
        helperState = nil
        connectionFailed = false
      } catch {
        connectionFailed = true
        nextAttempt = now() + 5
        updateStatus()
        finishQuit()
        return
      }
    }
    if let lease {
      if !wanted || restoring {
        perform(.release, leaseID: lease)
      } else if now() >= renewAt {
        perform(.renew, leaseID: lease)
      }
      return
    }
    if helperState == .idle && !needsRecovery && wanted {
      perform(.acquire)
    } else if helperState == .recoveryRequired {
      perform(.recover)
    } else {
      perform(.status)
    }
  }

  private func perform(_ verb: PowerVerb, leaseID: UUID? = nil) {
    guard let helper else { return }
    pending = verb
    diagnostics?.record(.request, "verb=\(verb) hasLease=\(leaseID != nil)")
    if verb == .acquire { needsRecovery = true }
    let sent = now()
    let token = generation
    nextAttempt = sent + 5
    helper.request(verb, leaseID: leaseID) { [weak self] result in
      guard let self, self.generation == token else { return }
      self.pending = nil
      switch result {
      case .failure(let failure):
        self.diagnostics?.record(
          .reply,
          "verb=\(verb) transportFailure=\(PowerDiagnosticLog.failure(failure))")
        self.dropHelper()
        self.connectionFailed = true
        self.restoring = self.needsRecovery
        self.updateStatus()
        self.finishQuit()
      case .success(let reply):
        self.diagnostics?.record(
          .reply,
          "verb=\(verb) ok=\(reply.ok) state=\(reply.state) "
            + "failure=\(reply.error.flatMap(PowerLeaseFailure.init(rawValue:))?.rawValue ?? (reply.error == nil ? "none" : "other"))"
        )
        self.connectionFailed = false
        self.helperState = reply.state
        let interrupted = reply.error == "interrupted"
        let pauseForInterruption =
          interrupted && self.preferences.keepAwake
          && !self.preferences.allowLidSleep
        if pauseForInterruption { self.closedLidInterrupted = true }
        if reply.ok, reply.state == .active, let id = reply.leaseID,
          verb == .acquire || verb == .renew
        {
          self.lease = id
          self.needsRecovery = true
          self.restoring = false
          self.leaseUntil = sent + 15
          self.renewAt = sent + 5
        } else if reply.state == .idle
          || ((reply.state == .conflict || reply.state == .active) && reply.leaseID == nil)
        {
          // No owned sleep override remains to recover. Acquire conflicts
          // are rejected before mutation. A conflict can
          // retain an inactive maintenance hold, but never grants authority
          // to release another controller's override.
          // Active without a lease ID positively identifies another connection's
          // lease; it also proves this connection owns no override to recover.
          self.lease = nil
          self.needsRecovery = false
          self.restoring = false
        } else if reply.ok && reply.state == .maintenance {
          // Maintenance readback proves no override is active. It must remain
          // explicit to cancel, but does not prevent a clean ordinary Quit.
          self.lease = nil
          self.needsRecovery = false
          self.restoring = false
        } else if self.needsRecovery || reply.state == .recoveryRequired
          || reply.state == .unavailable
        {
          self.needsRecovery = true
          self.restoring = true
        }
        if interrupted && !pauseForInterruption && !self.needsRecovery {
          // An explicit off choice acknowledges a late interruption once
          // readback proves cleanup complete. Reconnect/Quit retain the pause.
          self.dropHelper()
          self.closedLidInterrupted = false
        }
        self.updateStatus()
        // Continue only after positive verification, never loop/replay a failed
        // mutation. A late acquire response must be released if intent changed.
        if reply.ok && reply.state == .idle && self.demand.requestClosedLid {
          self.nextAttempt = 0
          self.advance()
        } else if reply.ok && self.lease != nil
          && (!self.demand.requestClosedLid || !self.helperAvailable())
        {
          self.nextAttempt = 0
          self.advance()
        } else if !reply.ok && verb != .release && self.lease != nil
          && !self.demand.requestClosedLid
        {
          // A renew that failed, such as on a timed-out sleep-setting read as Quit came, still
          // holds the lease: release it now rather than report the cleanup as failed. Releasing
          // isn't a replay of the failed request; a failed release is still reported.
          self.nextAttempt = 0
          self.advance()
        } else {
          self.finishQuit()
        }
      }
    }
  }

  private func dropHelper() {
    generation += 1
    let old = helper
    helper = nil
    helperState = nil
    lease = nil
    pending = nil
    old?.close()
  }

  private func updateStatus() {
    let observed = observation()?.fresh(at: now())
    if systemObservation != observed { systemObservation = observed }
    let eligible = eligibility()
    if powerSource != eligible.power { powerSource = eligible.power }
    let requested = demand
    let verifiedLid =
      requested.requestClosedLid && helperAvailable() && lease != nil && !restoring
      && now() < leaseUntil && !connectionFailed && pending != .release
      && observed?.snapshot.sleepDisabled == true
    if lidActive != verifiedLid { lidActive = verifiedLid }
    let lidStatus = observedLidStatus(eligible, requested: requested, verified: verifiedLid)
    if closedLidStatus != lidStatus { closedLidStatus = lidStatus }
    let next: PowerStatus
    if assertions.hasFailure || lidStatus == .recoveryRequired {
      next = .recoveryRequired
    } else if lidStatus == .restoring || lidStatus == .maintenance {
      next = lidStatus
    } else if stopping || !preferences.keepAwake {
      next = .off
    } else if !idlePowerAllowed(preferences, eligible.power) {
      next = .waitingForPower
    } else if !eligible.desktopServiceVerified || !eligible.statusFresh {
      next = .waitingForService
    } else if requested.requestClosedLid
      || (closedLidInterrupted && !preferences.allowLidSleep && eligible.power == .ac)
    {
      next = lidStatus
    } else {
      next = .active
    }
    if status != next { status = next }
    diagnostics?.record(
      .controller,
      [
        "power=\(eligible.power)", "serviceVerified=\(eligible.desktopServiceVerified)",
        "serviceFresh=\(eligible.statusFresh)", "keepAwake=\(preferences.keepAwake)",
        "batteryAllowed=\(preferences.keepAwakeOnBattery)",
        "lidWanted=\(requested.requestClosedLid)",
        "idleSystem=\(idleSystemHealth)", "idleDisplay=\(idleDisplayHealth)",
        "status=\(status)", "lidStatus=\(closedLidStatus)", "lidVerified=\(lidActive)",
        "hasLease=\(lease != nil)", "needsRecovery=\(needsRecovery)", "stopping=\(stopping)",
        "sleepDisabled=\(PowerDiagnosticLog.value(observed?.snapshot.sleepDisabled))",
        "lidClosed=\(PowerDiagnosticLog.value(observed?.snapshot.lidClosed))",
      ].joined(separator: " "))
  }

  private func observedLidStatus(
    _ eligible: PowerEligibility, requested: PowerDemand, verified: Bool
  ) -> PowerStatus {
    if restoring { return .recoveryRequired }
    if needsRecovery && !requested.requestClosedLid { return .restoring }
    if stopping || !preferences.keepAwake || preferences.allowLidSleep || !eligible.isLaptop {
      return .off
    }
    if eligible.power != .ac { return .waitingForPower }
    if !eligible.desktopServiceVerified || !eligible.statusFresh { return .waitingForService }
    if closedLidInterrupted { return .interrupted }
    if helperState == .maintenance { return .maintenance }
    if !helperAvailable() { return .setupRequired }
    if connectionFailed { return .helperUnavailable }
    if helperState == .conflict || (helperState == .active && lease == nil) { return .conflict }
    return verified ? .active : .checking
  }

  private func finishQuit() {
    guard pending == nil, !quitCompletions.isEmpty else { return }
    let success = !needsRecovery && !assertions.hasOwnedAssertions
    let completions = quitCompletions
    quitCompletions = []
    // Failed cleanup leaves the app running. Resume current-session intent on the next
    // tick; outstanding restoration still takes precedence over acquisition.
    // Reconnect, recovery and unsuccessful Quit must not silently pause it.
    if !success { stopping = false }
    for completion in completions { completion(success) }
  }
}
