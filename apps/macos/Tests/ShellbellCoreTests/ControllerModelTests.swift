import Foundation
import XCTest

@testable import ShellbellCore

@MainActor final class FixtureConnection: ControllerConnection {
  var onEvent: ((JSONValue) -> Void)?
  var onClosed: (() -> Void)?
  var isReady = true
  var commands: [(String, JSONValue?)] = []
  var pending: ((Result<JSONValue, BridgeFailure>) -> Void)?
  var closed = false
  var holdHandshake = false
  func connect(_ completion: @escaping (Result<JSONValue, BridgeFailure>) -> Void) {
    if holdHandshake { pending = completion } else { completion(.success(.object([:]))) }
  }
  func request(
    _ command: String, args: JSONValue?,
    completion: @escaping (Result<JSONValue, BridgeFailure>) -> Void
  ) {
    XCTAssertNil(pending, "Bridge requests must never overlap")
    commands.append((command, args))
    pending = completion
  }
  func finish(_ result: Result<JSONValue, BridgeFailure>) {
    let callback = pending
    pending = nil
    callback?(result)
  }
  func close() {
    closed = true
    onClosed?()
  }
}

@MainActor final class ControllerModelTests: XCTestCase {
  func testFailedBackgroundReadClosesPairingAndCompletesQuitOnce() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    openOwnedPairing(c, model)
    model.refreshInBackground()
    model.closePairing()
    var outcomes: [Bool] = []
    model.quit { outcomes.append($0) }
    c.finish(.failure(.operationFailed))
    XCTAssertEqual(outcomes, [false])
    XCTAssertTrue(c.closed)
    XCTAssertFalse(model.pairingOwned)
    XCTAssertEqual(c.commands.map(\.0), ["status", "pairing.open", "status"])
  }

  func testDeferredPairingCloseDisconnectsAfterBackgroundReadFails() {
    for failure in [
      BridgeFailure.conflict, .approvalRequired, .recoveryRequired, .unavailable,
      .deliveryUnknown,
    ] {
      let c = FixtureConnection()
      let model = ControllerModel(connection: c)
      openOwnedPairing(c, model)
      model.refreshInBackground()
      model.closePairing()
      XCTAssertFalse(c.closed)
      c.finish(.failure(failure))
      XCTAssertTrue(c.closed, failure.rawValue)
      XCTAssertFalse(model.pairingOwned, failure.rawValue)
      XCTAssertEqual(c.commands.map(\.0), ["status", "pairing.open", "status"])
    }
  }

  func testDeferredPairingCloseDisconnectsAfterQueuedOwnershipConflict() {
    for recovery in [false, true] {
      let c = FixtureConnection()
      let model = ControllerModel(connection: c)
      model.connect()
      c.finish(.success(desktopSnapshot()))
      model.openPairing()
      c.finish(
        .success(
          .object([
            "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"),
            "qrText": .string("fixture"),
            "expiresAt": .number(9_000_000_000_000),
          ])))
      if recovery {
        model.saveSettings(changes: ["name": "Edited"], revision: .string("A"))
        c.finish(.failure(.conflict))
      }
      model.refreshInBackground()
      if recovery { model.stopDesktop() } else { model.setLoginStartup(false) }
      model.closePairing()
      var changed = desktopSnapshot().object!
      var ownership = changed["ownership"]!.object!
      ownership["revision"] = .string("00000000-0000-4000-8000-000000000003")
      changed["ownership"] = .object(ownership)
      c.finish(.success(.object(changed)))
      XCTAssertTrue(c.closed)
      XCTAssertFalse(model.pairingOwned)
      XCTAssertFalse(c.commands.map(\.0).contains("desktop.stop"))
      XCTAssertFalse(c.commands.map(\.0).contains("desktop.login.set"))
    }
  }

  func testRecoveryClickWaitsForBackgroundStatusInConflictAndApproval() {
    for failure in [BridgeFailure.conflict, .approvalRequired] {
      let c = FixtureConnection()
      let model = ControllerModel(connection: c)
      model.connect()
      c.finish(.success(desktopSnapshot()))
      model.saveSettings(changes: ["name": "Edited"], revision: .string("A"))
      c.finish(.failure(failure))
      model.refreshInBackground()
      model.stopDesktop()
      XCTAssertEqual(c.commands.last?.0, "status")
      XCTAssertEqual(model.phase, .busy("desktop.stop"))
      XCTAssertFalse(model.canMutate)
      c.finish(.success(desktopSnapshot()))
      XCTAssertEqual(c.commands.last?.0, "desktop.stop")
      XCTAssertEqual(c.commands.filter { $0.0 == "desktop.stop" }.count, 1)
      XCTAssertEqual(c.commands.filter { $0.0 == "settings.set" }.count, 1)
      c.finish(.success(desktopSnapshot(running: false)))
      if failure == .conflict { XCTAssertEqual(model.phase, .conflict) }
      XCTAssertNil(c.pending)
    }
  }

  func testBusyChangeLeavesAHealthyConnectionUsable() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.saveSettings(changes: ["name": "Edited"], revision: .string("A"))
    // Another change, such as `shellbell pair` in a terminal, holds the controller.
    c.finish(.failure(.busy))
    XCTAssertNotEqual(model.phase, .unavailable)
    XCTAssertEqual(c.commands.map(\.0), ["status", "settings.set", "status"])
    c.finish(.success(desktopSnapshot()))
    XCTAssertEqual(model.phase, .idle)
  }

  func testBusyStopStillRestartsAServiceThatLaterStopsByItself() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.stopDesktop()
    c.finish(.failure(.busy))
    c.finish(.success(desktopSnapshot()))
    model.refreshInBackground()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
  }

  func testQueuedRecoveryRefusesChangedOwnershipAfterBackgroundRead() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.saveSettings(changes: ["name": "Edited"], revision: .string("A"))
    c.finish(.failure(.conflict))
    model.refreshInBackground()
    model.convertOwnership(to: "headless")
    XCTAssertEqual(model.phase, .busy("ownership.convert"))
    var changed = desktopSnapshot().object!
    var ownership = changed["ownership"]!.object!
    ownership["revision"] = .string("00000000-0000-4000-8000-000000000003")
    changed["ownership"] = .object(ownership)
    c.finish(.success(.object(changed)))
    XCTAssertEqual(c.commands.map(\.0), ["status", "settings.set", "status"])
    XCTAssertEqual(model.phase, .conflict)
    XCTAssertNil(c.pending)
  }

  func testQuitDiscardsRecoveryQueuedBehindBackgroundRead() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.saveSettings(changes: ["name": "Edited"], revision: .string("A"))
    c.finish(.failure(.conflict))
    model.refreshInBackground()
    model.stopDesktop()
    XCTAssertEqual(model.phase, .busy("desktop.stop"))
    var quit: Bool?
    model.quit { quit = $0 }
    c.finish(.success(desktopSnapshot()))
    XCTAssertEqual(c.commands.last?.0, "status")
    XCTAssertFalse(c.commands.map(\.0).contains("desktop.stop"))
    c.finish(.success(desktopSnapshot()))
    XCTAssertEqual(c.commands.last?.0, "desktop.stop")
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(quit, true)
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.stop" }.count, 1)
    XCTAssertTrue(c.closed)
  }

  func testRejectedSettingKeepsTheServiceUsableAndItsPowerEvidence() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.saveSettings(changes: ["quietMs": "0"], revision: .string("A"))
    c.finish(.failure(.invalidConfig))
    // A value the service refused says nothing about the service itself.
    XCTAssertEqual(model.error, .invalidConfig)
    XCTAssertEqual(model.phase, .idle)
    XCTAssertTrue(model.notice?.contains("didn’t save") == true)
    XCTAssertTrue(model.canMutate)
    XCTAssertTrue(model.powerEligibility(power: .ac, isLaptop: true).desktopServiceVerified)
    model.saveSettings(changes: ["quietMs": "5000"], revision: .string("A"))
    XCTAssertEqual(c.commands.filter { $0.0 == "settings.set" }.count, 2)
  }

  func testUnreadableSavedSettingsStayUnavailable() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.loadSettings()
    c.finish(.failure(.invalidConfig))
    // Saving cannot repair a file that cannot be read, so no correction is suggested.
    XCTAssertEqual(model.phase, .unavailable)
    XCTAssertFalse(model.notice?.contains("didn’t save") == true)
  }

  func testBackgroundRefreshRenewsPowerEvidenceWithoutClearingASettingsConflict() {
    let c = FixtureConnection()
    var time = Date(timeIntervalSince1970: 100)
    let model = ControllerModel(connection: c, now: { time })
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.saveSettings(changes: ["name": "Edited"], revision: .string("A"))
    c.finish(.failure(.conflict))
    XCTAssertEqual(model.phase, .conflict)
    XCTAssertFalse(model.canMutate)
    time = Date(timeIntervalSince1970: 111)
    XCTAssertFalse(model.powerEligibility(power: .ac, isLaptop: true).statusFresh)
    let count = c.commands.count
    model.refreshInBackground()
    XCTAssertEqual(c.commands.count, count + 1)
    XCTAssertEqual(c.commands.last?.0, "status")
    c.finish(.success(desktopSnapshot()))
    let eligibility = model.powerEligibility(power: .ac, isLaptop: true)
    XCTAssertTrue(eligibility.desktopServiceVerified)
    XCTAssertTrue(eligibility.statusFresh)
    XCTAssertEqual(model.phase, .conflict)
    XCTAssertEqual(model.error, .conflict)
    XCTAssertFalse(model.canMutate)
    XCTAssertEqual(c.commands.filter { $0.0 == "settings.set" }.count, 1)
    XCTAssertNil(c.pending)
  }

  func testBackgroundRefreshObservesApprovalResolutionWithoutReplayingAMutation() {
    let c = FixtureConnection()
    var time = Date(timeIntervalSince1970: 100)
    let model = ControllerModel(connection: c, now: { time })
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.setLoginStartup(true)
    c.finish(.failure(.approvalRequired))
    XCTAssertEqual(model.phase, .approval)
    time = Date(timeIntervalSince1970: 111)
    let count = c.commands.count
    model.refreshInBackground()
    XCTAssertEqual(c.commands.count, count + 1)
    XCTAssertEqual(c.commands.last?.0, "status")
    c.finish(.success(desktopSnapshot()))
    XCTAssertTrue(model.powerEligibility(power: .ac, isLaptop: true).statusFresh)
    XCTAssertEqual(model.phase, .idle)
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.login.set" }.count, 1)
    XCTAssertNil(c.pending)
  }

  func testPowerEligibilitySurvivesMetadataMutationButExpiresOrDisconnects() {
    let c = FixtureConnection()
    var time = Date(timeIntervalSince1970: 100)
    let model = ControllerModel(connection: c, now: { time })
    model.connect()
    c.finish(.success(desktopSnapshot()))
    XCTAssertTrue(model.powerEligibility(power: .ac, isLaptop: true).desktopServiceVerified)
    model.loadSettings()
    XCTAssertTrue(model.busy)
    XCTAssertFalse(model.canMutate)
    XCTAssertTrue(model.powerEligibility(power: .ac, isLaptop: true).desktopServiceVerified)
    XCTAssertTrue(model.powerEligibility(power: .ac, isLaptop: true).statusFresh)
    time = Date(timeIntervalSince1970: 111)
    XCTAssertFalse(model.powerEligibility(power: .ac, isLaptop: true).statusFresh)
    time = Date(timeIntervalSince1970: 99)
    XCTAssertFalse(model.powerEligibility(power: .ac, isLaptop: true).statusFresh)
    c.onClosed?()
    XCTAssertFalse(model.powerEligibility(power: .ac, isLaptop: true).desktopServiceVerified)
  }

  func testPowerEligibilityRequiresDesktopOwnershipAndMatchingLiveProcess() {
    for mode in ["headless", "desktop"] {
      let c = FixtureConnection()
      let model = ControllerModel(connection: c)
      var fields = desktopSnapshot().object!
      fields["selection"] = .object(["mode": .string(mode)])
      if mode == "desktop" {
        fields["desktop"] = .object(["loaded": .bool(true), "pid": .number(999)])
      }
      model.connect()
      c.finish(.success(.object(fields)))
      XCTAssertFalse(model.powerEligibility(power: .ac, isLaptop: true).desktopServiceVerified)
    }
  }

  static let runtime: JSONValue = .object([
    "pid": .number(101), "agentVersion": .string("0.0.0"),
    "computerFp": .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"), "stateDir": .string("/fixture/state"),
    "serviceInstance": .null,
  ])
  static let snapshot: JSONValue = .object([
    "revision": .string("00000000-0000-4000-8000-000000000001"),
    "selection": .null, "transition": .null, "recoveryAvailable": .bool(false),
    "local": .object(["kind": .string("verified"), "status": .object(["process": runtime])]),
  ])
  func ready(_ c: FixtureConnection, _ m: ControllerModel) {
    m.connect()
    c.finish(.success(Self.snapshot))
  }
  private func desktopSnapshot(running: Bool = true, pending: Bool = false) -> JSONValue {
    var fields = Self.snapshot.object!
    fields["ownership"] = .object([
      "revision": .string("00000000-0000-4000-8000-000000000002"),
      "mode": .string("desktop"), "consented": .bool(true), "startupEnabled": .bool(true),
      "transition": pending ? .object(["id": .string("pending")]) : .null,
    ])
    fields["selection"] = .object(["mode": .string("desktop")])
    fields["desktop"] = .object(["loaded": .bool(running), "pid": running ? .number(101) : .null])
    if !running { fields["local"] = .object(["kind": .string("absent"), "status": .null]) }
    return .object(fields)
  }
  func testLostConnectionReportsWhetherRemoteAccessWasRunning() {
    for running in [true, false] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      var reports: [Bool] = []
      m.onConnectionLost = { reports.append($0) }
      m.connect()
      c.finish(.success(desktopSnapshot(running: running)))
      XCTAssertFalse(m.connectionLost)
      c.isReady = false
      c.close()
      XCTAssertTrue(m.connectionLost)
      XCTAssertEqual(reports, [running])
      XCTAssertEqual(m.phase, .unavailable)
    }
  }
  func testLaunchNotYetStartedCountsAsRemoteAccessToRecover() {
    let c = FixtureConnection()
    c.holdHandshake = true
    let m = ControllerModel(connection: c)
    var reports: [Bool] = []
    m.onConnectionLost = { reports.append($0) }
    m.launchDesktopIfConsented()
    m.connect()
    c.isReady = false
    c.close()
    XCTAssertEqual(reports, [true])
  }
  func testRestoreAfterLossWaitsForTheOldServiceToStop() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented(afterLoss: true)
    m.connect()
    // The lost connection's service is still shutting down and answers as running.
    c.finish(.success(desktopSnapshot(running: true)))
    XCTAssertEqual(c.commands.map(\.0), ["status"])
    XCTAssertEqual(scheduled.count, 1)
    scheduled.removeFirst()()
    XCTAssertEqual(c.commands.map(\.0), ["status", "status"])
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.map(\.0), ["status", "status", "desktop.start"])
    XCTAssertTrue(scheduled.isEmpty)
  }
  func testRestoreAfterLossWaitsForAnOldServiceTheNewControllerDoesNotOwn() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented(afterLoss: true)
    m.connect()
    // A new controller has not started the old service, so it reports it as foreign.
    var old = desktopSnapshot(running: false).object!
    old["local"] = .object(["kind": .string("foreign"), "status": .null])
    c.finish(.success(.object(old)))
    XCTAssertEqual(scheduled.count, 1)
    scheduled.removeFirst()()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.map(\.0), ["status", "status", "desktop.start"])
  }
  func testRestoreAfterLossGivesUpWaitingOnAServiceThatKeepsRunning() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented(afterLoss: true)
    m.connect()
    c.finish(.success(desktopSnapshot(running: true)))
    while !scheduled.isEmpty {
      scheduled.removeFirst()()
      c.finish(.success(desktopSnapshot(running: true)))
    }
    XCTAssertEqual(c.commands.count, 31)
    XCTAssertFalse(c.commands.contains { $0.0 == "desktop.start" })
  }
  /// The status a new controller reads while an earlier app's service still runs.
  private func earlierAppsService(kind: String = "verified") -> JSONValue {
    var old = desktopSnapshot(running: false).object!
    old["local"] = .object(["kind": .string(kind), "status": .null])
    return .object(old)
  }
  func testLaunchWaitsForAnEarlierAppsServiceToStop() {
    for kind in ["verified", "foreign", "unverified"] {
      let c = FixtureConnection()
      var scheduled: [@MainActor () -> Void] = []
      let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
      m.launchDesktopIfConsented()
      m.connect()
      // The app that is quitting still holds its service for a few seconds.
      c.finish(.success(earlierAppsService(kind: kind)))
      for _ in 0..<10 {
        XCTAssertEqual(scheduled.count, 1)
        scheduled.removeFirst()()
        c.finish(.success(earlierAppsService(kind: kind)))
      }
      XCTAssertFalse(c.commands.contains { $0.0 == "desktop.start" })
      scheduled.removeFirst()()
      c.finish(.success(desktopSnapshot(running: false)))
      XCTAssertEqual(c.commands.last?.0, "desktop.start", kind)
    }
  }
  func testLaunchGivesUpOnAnotherServiceAfterAMinute() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(earlierAppsService()))
    while !scheduled.isEmpty {
      scheduled.removeFirst()()
      c.finish(.success(earlierAppsService()))
    }
    XCTAssertEqual(c.commands.count, 121)
    XCTAssertFalse(c.commands.contains { $0.0 == "desktop.start" })
  }
  func testLaunchStartThatMeetsAServiceStillStoppingWaitsAndStartsAgain() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
    // The earlier app's service answered between the status read and the start.
    c.finish(.failure(.conflict))
    XCTAssertEqual(c.commands.last?.0, "status")
    c.finish(.success(earlierAppsService()))
    XCTAssertEqual(scheduled.count, 1)
    scheduled.removeFirst()()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
    c.finish(.success(desktopSnapshot(running: true)))
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 2)
  }
  func testLaunchStartRefusedAsBusyTriesAgainShortly() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
    // The quitting app's controller still holds the owner record for a moment.
    c.finish(.failure(.busy))
    while c.commands.last?.0 == "status", c.pending != nil { c.finish(.success(desktopSnapshot(running: false))) }
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 1)
    XCTAssertFalse(scheduled.isEmpty)
    while !scheduled.isEmpty {
      scheduled.removeFirst()()
      while c.pending != nil, c.commands.last?.0 == "status" {
        c.finish(.success(desktopSnapshot(running: false)))
      }
    }
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 2)
  }
  /// Quit cancels a launch start waiting to be tried again: a Quit that couldn't finish
  /// (the user then chose Cancel) must not start remote access a second later.
  func testQuitCancelsALaunchStartWaitingToRetry() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    c.finish(.failure(.busy))
    XCTAssertFalse(scheduled.isEmpty)
    var quit: Bool?
    m.quit { quit = $0 }
    // Quit's status read fails, so Quit can't finish (the app then asks, and may be cancelled).
    while quit == nil, c.pending != nil, c.commands.last?.0 == "status" {
      c.finish(.failure(.timeout))
    }
    XCTAssertEqual(quit, false)
    while !scheduled.isEmpty {
      scheduled.removeFirst()()
      while c.pending != nil, c.commands.last?.0 == "status" {
        c.finish(.success(desktopSnapshot(running: false)))
      }
    }
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 1)
  }
  /// The same when Quit comes while the launch's start is still in flight and is then refused.
  func testQuitDuringALaunchStartStopsItsRetry() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
    var quit: Bool?
    m.quit { quit = $0 }
    c.finish(.failure(.busy))
    while quit == nil, c.pending != nil, c.commands.last?.0 == "status" {
      c.finish(.failure(.timeout))
    }
    XCTAssertEqual(quit, false)
    while !scheduled.isEmpty {
      scheduled.removeFirst()()
      while c.pending != nil, c.commands.last?.0 == "status" {
        c.finish(.success(desktopSnapshot(running: false)))
      }
    }
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 1)
  }
  func testLaunchRetryWhoseStatusReadFailsReadsAgain() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    c.finish(.failure(.conflict))
    XCTAssertEqual(c.commands.last?.0, "status")
    c.finish(.failure(.timeout))
    // Never a start on the stale status read before the conflict.
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 1)
    XCTAssertFalse(scheduled.isEmpty)
    while !scheduled.isEmpty {
      scheduled.removeFirst()()
      while c.pending != nil, c.commands.last?.0 == "status" {
        c.finish(.success(desktopSnapshot(running: false)))
      }
    }
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 2)
  }
  /// A background status read in flight when the retry's own read is due, which then fails,
  /// must not leave that read queued with nothing to send it.
  func testLaunchRetryReadQueuedBehindAFailedBackgroundReadIsSent() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    c.finish(.failure(.conflict))
    c.finish(.failure(.timeout))
    XCTAssertEqual(m.phase, .conflict)
    XCTAssertEqual(scheduled.count, 1)
    m.refreshInBackground()
    XCTAssertNotNil(c.pending)
    scheduled.removeFirst()()
    c.finish(.failure(.timeout))
    XCTAssertEqual(c.commands.last?.0, "status")
    XCTAssertNotNil(c.pending)
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 2)
  }
  /// A status read that began before the busy refusal's pause is not the retry's fresh status.
  func testLaunchRetryAfterBusyReadsStatusAgainAfterTheReadInFlight() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    c.finish(.failure(.busy))
    // The status read sent with the refusal is still out when the pause ends.
    XCTAssertEqual(c.commands.last?.0, "status")
    XCTAssertEqual(scheduled.count, 1)
    scheduled.removeFirst()()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "status")
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 2)
  }
  /// The read after the pause failing is the retry's read failing: never a start on the one
  /// before the pause.
  func testLaunchRetryAfterBusyWhoseOwnReadFailsReadsAgain() {
    for failure in [BridgeFailure.timeout, .busy] {
      let c = FixtureConnection()
      var scheduled: [@MainActor () -> Void] = []
      let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
      m.launchDesktopIfConsented()
      m.connect()
      c.finish(.success(desktopSnapshot(running: false)))
      c.finish(.failure(.busy))
      scheduled.removeFirst()()
      c.finish(.success(desktopSnapshot(running: false)))
      XCTAssertEqual(c.commands.last?.0, "status")
      c.finish(.failure(failure))
      XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 1, "\(failure)")
      while !scheduled.isEmpty {
        scheduled.removeFirst()()
        while c.pending != nil, c.commands.last?.0 == "status" {
          c.finish(.success(desktopSnapshot(running: false)))
        }
      }
      XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 2, "\(failure)")
    }
  }
  /// A background read that fails with nothing queued behind it starts nothing on the status it
  /// couldn't refresh.
  func testFailedBackgroundReadWithNothingQueuedLeavesTheLaunchWaiting() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    m.refreshInBackground()
    m.launchDesktopIfConsented()
    c.finish(.failure(.timeout))
    XCTAssertNil(c.pending)
    m.refresh()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
  }
  /// Stopping the service in the pause after a busy refusal cancels the launch's retry.
  func testServiceStopDuringABusyLaunchPauseCancelsTheRetry() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    c.finish(.failure(.busy))
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertNil(c.pending)
    m.stop()
    XCTAssertEqual(c.commands.last?.0, "service.stop")
    c.finish(.success(desktopSnapshot(running: false)))
    while !scheduled.isEmpty {
      scheduled.removeFirst()()
      while c.pending != nil, c.commands.last?.0 == "status" {
        c.finish(.success(desktopSnapshot(running: false)))
      }
    }
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 1)
  }
  /// Seen after a wake: the launch's start failed outright, and the app sat with no service, no
  /// further status reads and nothing on screen. A failed launch start is tried again, more
  /// slowly each time, and says so while it keeps failing.
  func testLaunchStartThatFailsIsTriedAgainAndSaysSo() {
    for failure in [BridgeFailure.unavailable, .unsafeState, .operationFailed, .recoveryRequired] {
      let c = FixtureConnection()
      var delays: [TimeInterval] = []
      var scheduled: [@MainActor () -> Void] = []
      let m = ControllerModel(
        connection: c, after: { delay, action in
          delays.append(delay)
          scheduled.append(action)
        })
      m.launchDesktopIfConsented()
      m.connect()
      c.finish(.success(desktopSnapshot(running: false)))
      XCTAssertEqual(c.commands.last?.0, "desktop.start")
      c.finish(.failure(failure))
      // A failure that asks for a fresh status gets one at once; it isn't the retry's.
      while c.pending != nil, c.commands.last?.0 == "status" {
        c.finish(.success(desktopSnapshot(running: false)))
      }
      XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 1, "\(failure)")
      XCTAssertEqual(m.launchFailures, 1, "\(failure)")
      XCTAssertNotNil(m.notice, "\(failure)")
      XCTAssertTrue(m.notice?.contains("trying again") == true, "\(failure)")
      XCTAssertEqual(scheduled.count, 1, "\(failure)")
      // Fails a few more times, each pause longer than the last.
      for attempt in 2...4 {
        scheduled.removeFirst()()
        XCTAssertEqual(c.commands.last?.0, "status", "\(failure)")
        c.finish(.success(desktopSnapshot(running: false)))
        XCTAssertEqual(c.commands.last?.0, "desktop.start", "\(failure)")
        c.finish(.failure(failure))
        while c.pending != nil, c.commands.last?.0 == "status" {
          c.finish(.success(desktopSnapshot(running: false)))
        }
        XCTAssertEqual(m.launchFailures, attempt, "\(failure)")
      }
      XCTAssertEqual(delays, delays.sorted(), "\(failure)")
      XCTAssertGreaterThan(delays.last ?? 0, delays.first ?? 0, "\(failure)")
      // Then it works: the notice goes.
      scheduled.removeFirst()()
      c.finish(.success(desktopSnapshot(running: false)))
      XCTAssertEqual(c.commands.last?.0, "desktop.start")
      c.finish(.success(desktopSnapshot(running: true)))
      XCTAssertEqual(m.launchFailures, 0, "\(failure)")
      XCTAssertNil(m.notice, "\(failure)")
      XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 5, "\(failure)")
    }
  }
  /// Never gives up on a launch start while nothing stops it: the pause stops growing at a minute.
  func testLaunchStartKeepsTryingAtAMinuteApart() {
    for failure in [BridgeFailure.unavailable, .conflict, .busy] {
      let c = FixtureConnection()
      var delays: [TimeInterval] = []
      var scheduled: [@MainActor () -> Void] = []
      let m = ControllerModel(
        connection: c, after: { delay, action in
          delays.append(delay)
          scheduled.append(action)
        })
      m.launchDesktopIfConsented()
      m.connect()
      c.finish(.success(desktopSnapshot(running: false)))
      for _ in 0..<15 {
        XCTAssertEqual(c.commands.last?.0, "desktop.start", "\(failure)")
        c.finish(.failure(failure))
        while c.pending == nil, !scheduled.isEmpty { scheduled.removeFirst()() }
        while c.pending != nil, c.commands.last?.0 == "status" {
          c.finish(.success(desktopSnapshot(running: false)))
          while c.pending == nil, !scheduled.isEmpty { scheduled.removeFirst()() }
        }
      }
      XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 16, "\(failure)")
      XCTAssertEqual(delays.max(), 60, "\(failure)")
      XCTAssertGreaterThan(m.launchFailures, 0, "\(failure)")
      XCTAssertNotNil(m.notice, "\(failure)")
    }
  }
  /// A failure the owner has to act on isn't retried; its own notice says what to do.
  func testLaunchStartNeedingTheOwnerIsNotRetried() {
    for failure in [BridgeFailure.approvalRequired, .upgradeRequired, .invalidConfig] {
      let c = FixtureConnection()
      var scheduled = 0
      let m = ControllerModel(connection: c, after: { _, _ in scheduled += 1 })
      m.launchDesktopIfConsented()
      m.connect()
      c.finish(.success(desktopSnapshot(running: false)))
      c.finish(.failure(failure))
      XCTAssertEqual(scheduled, 0, "\(failure)")
      XCTAssertEqual(m.launchFailures, 0, "\(failure)")
    }
  }
  /// The failed start left its change recorded part-way: the retry continues it.
  func testLaunchRetryContinuesAStartTheFailureLeftPartWay() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    c.finish(.failure(.unavailable))
    scheduled.removeFirst()()
    c.finish(.success(interruptedStart()))
    XCTAssertEqual(c.commands.last?.0, "ownership.recover")
    c.finish(.failure(.unavailable))
    XCTAssertEqual(m.launchFailures, 2)
    XCTAssertEqual(scheduled.count, 1)
    scheduled.removeFirst()()
    c.finish(.success(interruptedStart()))
    XCTAssertEqual(c.commands.last?.0, "ownership.recover")
    c.finish(.success(desktopSnapshot(running: true)))
    XCTAssertEqual(m.launchFailures, 0)
  }
  /// A launch still trying to start remote access is remote access to restore after a loss.
  func testLossDuringFailedLaunchRetryStillRestoresRemoteAccess() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c, after: { _, _ in })
    var reports: [Bool] = []
    m.onConnectionLost = { reports.append($0) }
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    c.finish(.failure(.unavailable))
    c.isReady = false
    c.close()
    XCTAssertEqual(reports, [true])
  }
  /// Stopping remote access on purpose ends the retries and their notice.
  func testStopDuringFailedLaunchRetryEndsIt() {
    let c = FixtureConnection()
    var scheduled: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in scheduled.append(action) })
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    c.finish(.failure(.unavailable))
    XCTAssertEqual(m.launchFailures, 1)
    m.stopDesktop()
    XCTAssertEqual(m.launchFailures, 0)
    while c.pending != nil { c.finish(.success(desktopSnapshot(running: false))) }
    while !scheduled.isEmpty {
      scheduled.removeFirst()()
      while c.pending != nil, c.commands.last?.0 == "status" {
        c.finish(.success(desktopSnapshot(running: false)))
      }
    }
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 1)
  }
  func testOrdinaryLaunchNeverWaitsOnARunningService() {
    let c = FixtureConnection()
    var scheduled = 0
    let m = ControllerModel(connection: c, after: { _, _ in scheduled += 1 })
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: true)))
    XCTAssertEqual(scheduled, 0)
    XCTAssertEqual(c.commands.map(\.0), ["status"])
  }
  func testLossWhileRemoteAccessIsStartingStillRestoresIt() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    var reports: [Bool] = []
    m.onConnectionLost = { reports.append($0) }
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
    // As the real bridge does: the start fails with unknown delivery, then the loss is reported.
    c.isReady = false
    c.finish(.failure(.deliveryUnknown))
    c.close()
    XCTAssertEqual(reports, [true])
  }
  func testRefusedStartIsNotRemoteAccessToRestore() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    var reports: [Bool] = []
    m.onConnectionLost = { reports.append($0) }
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    c.finish(.failure(.conflict))
    c.isReady = false
    c.close()
    XCTAssertEqual(reports, [false])
  }
  private func interruptedStart(source: String = "desktop", target: String = "desktop")
    -> JSONValue
  {
    var fields = desktopSnapshot(running: false).object!
    var owner = fields["ownership"]!.object!
    owner["transition"] = .object([
      "id": .string("00000000-0000-4000-8000-000000000009"), "source": .string(source),
      "target": .string(target), "phase": .string("source-stopped"),
    ])
    fields["ownership"] = .object(owner)
    fields["transition"] = .object([
      "id": .string("00000000-0000-4000-8000-000000000009"), "action": .string("start"),
      "phase": .string("destination-start-requested"),
    ])
    return .object(fields)
  }
  func testLaunchContinuesAnInterruptedStartOfRemoteAccess() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    var reports: [Bool] = []
    m.onConnectionLost = { reports.append($0) }
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(interruptedStart()))
    XCTAssertEqual(c.commands.last?.0, "ownership.recover")
    XCTAssertEqual(
      c.commands.last?.1?["intentId"], .string("00000000-0000-4000-8000-000000000009"))
    // Lost again part-way: still remote access to restore.
    c.isReady = false
    c.finish(.failure(.deliveryUnknown))
    c.close()
    XCTAssertEqual(reports, [true])
  }
  func testLaunchLeavesAnInterruptedModeChangeToTheOwner() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(interruptedStart(source: "headless")))
    XCTAssertEqual(c.commands.map(\.0), ["status"])
  }
  func testPeriodicStatusCheckSkipsWhenStatusWasJustRead() {
    let c = FixtureConnection()
    var clock = Date(timeIntervalSince1970: 1_000_000)
    let m = ControllerModel(connection: c, now: { clock })
    m.connect()
    c.finish(.success(desktopSnapshot()))
    clock += 2
    m.refreshInBackground(ifOlderThan: 4.5)
    XCTAssertEqual(c.commands.map(\.0), ["status"])
    clock += 3
    m.refreshInBackground(ifOlderThan: 4.5)
    XCTAssertEqual(c.commands.map(\.0), ["status", "status"])
    c.finish(.success(desktopSnapshot()))
    // The clock was set back an hour: read anyway rather than wait for it to catch up.
    clock -= 3600
    m.refreshInBackground(ifOlderThan: 4.5)
    XCTAssertEqual(c.commands.map(\.0), ["status", "status", "status"])
  }
  func testServiceThatStopsByItselfIsStartedAgain() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.refreshInBackground()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
  }
  func testRemoteAccessStartedBySetupOrConversionIsStartedAgainAfterAStop() {
    for start in ["desktop.setup", "ownership.convert"] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      m.connect()
      c.finish(.success(Self.snapshot))
      if start == "desktop.setup" { m.setupDesktop() } else { m.convertOwnership(to: "desktop") }
      XCTAssertEqual(c.commands.last?.0, start)
      c.finish(.success(desktopSnapshot()))
      m.refreshInBackground()
      c.finish(.success(desktopSnapshot(running: false)))
      XCTAssertEqual(c.commands.last?.0, "desktop.start", start)
    }
  }
  func testServiceThatKeepsStoppingIsLeftOffWithANotice() {
    let c = FixtureConnection()
    var clock = Date(timeIntervalSince1970: 1_000_000)
    let m = ControllerModel(connection: c, now: { clock })
    m.connect()
    c.finish(.success(desktopSnapshot()))
    for _ in 0..<3 {
      m.refreshInBackground()
      c.finish(.success(desktopSnapshot(running: false)))
      XCTAssertEqual(c.commands.last?.0, "desktop.start")
      c.finish(.success(desktopSnapshot()))
      clock += 60
    }
    m.refreshInBackground()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "status")
    XCTAssertTrue(m.notice?.contains("left it off") == true)
    // Ten minutes on, a stop counts afresh.
    clock += 600
    m.startDesktop()
    c.finish(.success(desktopSnapshot()))
    XCTAssertNil(m.notice)
    m.refreshInBackground()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
  }
  func testServiceStoppedOnPurposeStaysStopped() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.stopDesktop()
    XCTAssertEqual(c.commands.last?.0, "desktop.stop")
    c.finish(.success(desktopSnapshot(running: false)))
    m.refreshInBackground()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertFalse(c.commands.contains { $0.0 == "desktop.start" })
  }
  func testReconnectAndQuitAreNotLosses() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    var reports: [Bool] = []
    m.onConnectionLost = { reports.append($0) }
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.disconnectForReconnect()
    XCTAssertTrue(c.closed)
    XCTAssertFalse(m.connectionLost)
    let q = FixtureConnection()
    let quitting = ControllerModel(connection: q)
    quitting.onConnectionLost = { reports.append($0) }
    quitting.connect()
    q.finish(.success(desktopSnapshot(running: false)))
    quitting.quit { _ in }
    q.finish(.success(desktopSnapshot(running: false)))
    q.finish(.success(desktopSnapshot(running: false)))
    XCTAssertTrue(q.closed)
    XCTAssertFalse(quitting.connectionLost)
    XCTAssertEqual(reports, [])
  }
  func testSlowOrBusyReadKeepsTheConnectionUsable() {
    for failure in [BridgeFailure.timeout, .busy, .badRequest] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      m.connect()
      c.finish(.success(desktopSnapshot()))
      m.refreshInBackground()
      c.finish(.failure(failure))
      XCTAssertEqual(m.phase, .idle, failure.rawValue)
      // Keep-awake still trusts the last status until it goes stale, and reads carry on.
      XCTAssertTrue(
        m.powerEligibility(power: .ac, isLaptop: true).desktopServiceVerified, failure.rawValue)
      m.loadAgents()
      XCTAssertEqual(c.commands.last?.0, "agents", failure.rawValue)
      c.finish(.failure(failure))
      m.refresh()
      XCTAssertEqual(c.commands.last?.0, "status", failure.rawValue)
      c.finish(.failure(failure))
      XCTAssertEqual(m.phase, .idle, failure.rawValue)
      XCTAssertFalse(m.connectionLost)
    }
  }
  func testAStatusThatCantBeReadSaysSoInsteadOfClaimingConnected() {
    // 0.15.0's computer answered every status read with operation-failed: the app kept showing
    // "Connected" with Stop greyed out and said it couldn't reach its controller.
    for failure in [BridgeFailure.operationFailed, .timeout, .badRequest] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      m.connect()
      c.finish(.success(desktopSnapshot()))
      XCTAssertEqual(ServiceControls(status: m.status, readable: !m.statusUnreadable).action, .stop)
      m.refreshInBackground()
      c.finish(.failure(failure))
      XCTAssertTrue(m.statusUnreadable, failure.rawValue)
      XCTAssertEqual(m.phase, .idle, failure.rawValue)
      XCTAssertFalse(m.canMutate, failure.rawValue)
      let controls = ServiceControls(status: m.status, readable: !m.statusUnreadable)
      XCTAssertNil(controls.action, failure.rawValue)
      XCTAssertEqual(controls.title, "Can’t read Shellbell’s status", failure.rawValue)
      XCTAssertTrue(m.notice?.contains("can’t read its own status") == true, failure.rawValue)
      // Try Again reads status; one that works brings everything back.
      m.refresh()
      XCTAssertEqual(c.commands.last?.0, "status", failure.rawValue)
      c.finish(.success(desktopSnapshot()))
      XCTAssertFalse(m.statusUnreadable, failure.rawValue)
      XCTAssertTrue(m.canMutate, failure.rawValue)
      XCTAssertNil(m.notice, failure.rawValue)
    }
  }
  func testAnUnreadableStatusStillClosesAPairingWithoutDroppingPhones() {
    // Ending the connection instead would stop remote access, and every phone with it.
    for failure in [BridgeFailure.operationFailed, .timeout, .badRequest] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      openOwnedPairing(c, m)
      m.refreshInBackground()
      c.finish(.failure(failure))
      XCTAssertTrue(m.statusUnreadable, failure.rawValue)
      m.closePairing()
      XCTAssertEqual(c.commands.last?.0, "pairing.close", failure.rawValue)
      c.finish(.success(.object([:])))
      XCTAssertFalse(c.closed, failure.rawValue)
      XCTAssertFalse(m.pairingOwned, failure.rawValue)
    }
  }
  func testClosingAPairingDuringAStatusReadThatFailsStillKeepsPhonesConnected() {
    for failure in [BridgeFailure.operationFailed, .timeout, .badRequest, .busy] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      openOwnedPairing(c, m)
      m.refreshInBackground()
      m.closePairing()
      c.finish(.failure(failure))
      XCTAssertFalse(c.closed, failure.rawValue)
      XCTAssertEqual(c.commands.last?.0, "pairing.close", failure.rawValue)
      c.finish(.success(.object([:])))
      XCTAssertFalse(c.closed, failure.rawValue)
      XCTAssertFalse(m.pairingOwned, failure.rawValue)
    }
  }
  func testAPairingCloseThatFailsWhileTheConnectionIsFineKeepsPhonesConnected() {
    // A status the controller can't read usually fails the close the same way.
    for failure in [BridgeFailure.operationFailed, .badRequest, .busy] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      openOwnedPairing(c, m)
      m.closePairing()
      XCTAssertEqual(c.commands.last?.0, "pairing.close", failure.rawValue)
      c.finish(.failure(failure))
      XCTAssertFalse(c.closed, failure.rawValue)
      XCTAssertFalse(m.pairingOwned, failure.rawValue)
      XCTAssertEqual(m.pairing, .null, failure.rawValue)
      // Still usable: it reads the status again instead of calling the controller unavailable.
      XCTAssertEqual(c.commands.last?.0, "status", failure.rawValue)
      c.finish(.success(desktopSnapshot()))
      XCTAssertEqual(m.phase, .idle, failure.rawValue)
      XCTAssertTrue(m.canMutate, failure.rawValue)
    }
  }
  func testAPairingRequestFailingAsItsPairingClosesKeepsTheControllerUsable() {
    for failure in [BridgeFailure.operationFailed, .badRequest] {
      // Settings closed while Pair Device was still opening.
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      ready(c, m)
      m.openPairing()
      m.closePairing()
      c.finish(.failure(failure))
      XCTAssertFalse(c.closed, failure.rawValue)
      XCTAssertFalse(m.pairingOwned, failure.rawValue)
      XCTAssertEqual(c.commands.last?.0, "status", failure.rawValue)
      c.finish(.success(Self.snapshot))
      XCTAssertEqual(m.phase, .idle, failure.rawValue)
    }
  }
  func testAPhonesRequestCanBeAnsweredWhileTheStatusCantBeRead() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    openOwnedPairing(c, m)
    c.onEvent?(
      .object([
        "event": .string("pairing.request"), "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"),
        "challengeId": .string("bbbbbbbbbbbbbbbbbbbbbb"),
        "phoneFp": .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"), "name": .string("Fixture"),
      ]))
    m.refreshInBackground()
    c.finish(.failure(.operationFailed))
    XCTAssertTrue(m.statusUnreadable)
    XCTAssertFalse(m.serviceAvailable)
    XCTAssertTrue(m.canAnswerPairing)
    m.confirmPairing(accept: true, challengeId: "bbbbbbbbbbbbbbbbbbbbbb")
    XCTAssertEqual(c.commands.last?.0, "pairing.confirm")
  }
  func testAFirstStatusReadThatFailsSaysSo() {
    XCTAssertEqual(
      ServiceControls(status: .null, readable: false).title, "Can’t read Shellbell’s status")
    XCTAssertEqual(ServiceControls(status: .null).title, "Checking service…")
  }
  func testALostConnectionSaysSoRatherThanUnreadable() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.refreshInBackground()
    c.finish(.failure(.operationFailed))
    XCTAssertTrue(m.statusUnreadable)
    c.onClosed?()
    XCTAssertFalse(m.statusUnreadable)
    XCTAssertEqual(
      m.notice,
      "Remote access stopped unexpectedly. Shellbell is starting it again; you can also reconnect in Advanced."
    )
  }
  func testTheSameStatusReadAgainClearsUnreadable() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.refreshInBackground()
    c.finish(.failure(.operationFailed))
    XCTAssertTrue(m.statusUnreadable)
    m.refreshInBackground()
    c.finish(.success(desktopSnapshot()))
    XCTAssertFalse(m.statusUnreadable)
    XCTAssertTrue(m.canMutate)
  }
  func testABusyStatusReadIsNotCalledUnreadable() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.refreshInBackground()
    c.finish(.failure(.busy))
    XCTAssertFalse(m.statusUnreadable)
  }
  func testOtherReadFailuresStillMarkTheControllerUnavailable() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.refreshInBackground()
    c.finish(.failure(.unavailable))
    XCTAssertEqual(m.phase, .unavailable)
  }
  func testQuitOnAReplacementConnectionConfirmsRemoteAccessEnded() {
    let c = FixtureConnection()
    c.holdHandshake = true
    let m = ControllerModel(connection: c)
    m.connect()
    m.requireQuitCheck()
    var completed: Bool?
    m.quit { completed = $0 }
    c.finish(.success(.object([:])))
    XCTAssertEqual(c.commands.map(\.0), ["status"])
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.map(\.0), ["status", "desktop.stop"])
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(completed, true)
    XCTAssertTrue(c.closed)
  }
  func testDesktopQuitKeepsAppOpenWhenVerifiedShutdownFails() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    var completed: Bool?
    model.quit { completed = $0 }
    XCTAssertEqual(c.commands.last?.0, "status")
    c.finish(.success(desktopSnapshot()))
    XCTAssertEqual(c.commands.last?.0, "desktop.stop")
    XCTAssertNil(completed)
    c.finish(.failure(.operationFailed))
    XCTAssertEqual(completed, false)
    XCTAssertFalse(c.closed)
    XCTAssertTrue(model.notice?.contains("shutdown") == true)
  }
  func testDesktopQuitVerifiesStopAndPreservesLoginPreference() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    var completed: Bool?
    m.quit { completed = $0 }
    c.finish(.success(desktopSnapshot()))
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(completed, true)
    XCTAssertTrue(c.closed)
    XCTAssertEqual(m.status["ownership"]["startupEnabled"], .bool(true))
    XCTAssertFalse(c.commands.map(\.0).contains("desktop.login.set"))
  }
  func testAppLaunchStartsConsentedDesktopOnceButWindowActivationDoesNot() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.launchDesktopIfConsented()
    model.connect()
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
    c.finish(.success(desktopSnapshot()))
    model.launchDesktopIfConsented()
    model.activateWindow("Settings")
    c.finish(.success(desktopSnapshot()))
    c.finish(.success(.object([:])))
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 1)
  }
  func testPendingConversionNeverAutoStartsOnAppLaunch() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(desktopSnapshot(running: false, pending: true)))
    XCTAssertEqual(c.commands.map(\.0), ["status"])
  }
  func testBackgroundRefreshKeepsControlsStableAndDoesNotDropAClick() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.refreshInBackground()
    XCTAssertEqual(c.commands.count, 2)
    XCTAssertEqual(m.phase, .idle)
    m.setLoginStartup(false)
    XCTAssertEqual(c.commands.last?.0, "status")
    c.finish(.success(desktopSnapshot()))
    XCTAssertEqual(c.commands.last?.0, "desktop.login.set")
    XCTAssertEqual(c.commands.last?.1?["enabled"], .bool(false))
    XCTAssertEqual(c.commands.last?.1?["ownerRevision"], desktopSnapshot()["ownership"]["revision"])
    c.finish(.success(desktopSnapshot()))
  }
  func testHeadlessConversionSendsExplicitTargetConsentAndCurrentOwnerRevision() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.convertOwnership(to: "headless")
    XCTAssertEqual(c.commands.last?.0, "ownership.convert")
    XCTAssertEqual(c.commands.last?.1?["target"], .string("headless"))
    XCTAssertEqual(c.commands.last?.1?["consent"], .bool(true))
    XCTAssertEqual(
      c.commands.last?.1?["ownerRevision"], .string("00000000-0000-4000-8000-000000000002"))
  }

  func testDesktopRestartStopsThenStartsWithoutChangingLoginPreference() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.restart()
    XCTAssertEqual(c.commands.last?.0, "desktop.stop")
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
    c.finish(.success(desktopSnapshot()))
    XCTAssertFalse(c.commands.map(\.0).contains("desktop.login.set"))
  }

  func testHeadlessSettingsNeverSendAnUnsupportedNativeRestart() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    var fields = desktopSnapshot().object!
    fields["ownership"] = .object(["mode": .string("headless"), "transition": .null])
    fields["selection"] = .null
    m.connect()
    c.finish(.success(.object(fields)))
    m.restart()
    XCTAssertEqual(c.commands.map(\.0), ["status"])
  }
  func testQueuedClickCannotApplyToChangedOwnershipAfterBackgroundRead() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.refreshInBackground()
    m.setLoginStartup(false)
    var changed = desktopSnapshot().object!
    var owner = changed["ownership"]!.object!
    owner["revision"] = .string("00000000-0000-4000-8000-000000000003")
    changed["ownership"] = .object(owner)
    c.finish(.success(.object(changed)))
    XCTAssertEqual(c.commands.map(\.0), ["status", "status"])
    XCTAssertEqual(m.phase, .conflict)
  }
  func testHeadlessLaunchNeverStartsDesktopAndQuitLeavesServiceAlone() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    var state = desktopSnapshot().object!
    state["selection"] = .null
    state["ownership"] = .object([
      "mode": .string("headless"), "consented": .bool(true), "transition": .null,
    ])
    m.launchDesktopIfConsented()
    m.connect()
    c.finish(.success(.object(state)))
    var completed: Bool?
    m.quit { completed = $0 }
    XCTAssertEqual(completed, true)
    XCTAssertEqual(c.commands.map(\.0), ["status"])
  }
  func testStartupFailureRemainsActionableAcrossBackgroundRefresh() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.start(mode: "persistent")
    c.finish(.failure(.startupUnavailable))
    let notice = m.notice
    XCTAssertTrue(notice?.contains("automatic startup") == true)
    m.refresh()
    c.finish(.success(Self.snapshot))
    XCTAssertEqual(m.notice, notice)
    XCTAssertTrue(m.canMutate)
    XCTAssertEqual(c.commands.filter { $0.0 == "service.start" }.count, 1)
  }
  private func settings(_ revision: String, name: String) -> JSONValue {
    .object([
      "savedRevision": .string(revision),
      "saved": .object([
        "relayUrl": .string("wss://fixture.invalid"), "computerName": .string(name),
        "accent": .string("mint"), "notifyMinCommandMs": .number(100),
        "idleQuietMs": .number(200), "idleMinActiveMs": .number(300),
      ]),
    ])
  }
  func testReopenedEditorWaitsForSettingsAndDirtyDraftRetainsOwnBasisOnActivation() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.loadSettings()
    c.finish(.success(settings("A", name: "Alice")))
    var draft = SettingsDraft()
    m.activateWindow("Settings")
    // A cached emission during reopen cannot seed a fresh editor.
    draft.receive(m.settings, refreshing: m.busy)
    XCTAssertEqual(draft.revision, .null)
    c.finish(.success(Self.snapshot))
    c.finish(.success(settings("B", name: "Bob")))
    draft.receive(m.settings, refreshing: m.busy)
    XCTAssertEqual(draft.values["name"], "Bob")
    XCTAssertEqual(draft.revision, .string("B"))
    draft.values["name"] = "My edit"
    m.activateWindow("Settings")
    c.finish(.success(Self.snapshot))
    c.finish(.success(settings("C", name: "CLI edit")))
    draft.receive(m.settings, refreshing: m.busy)
    XCTAssertEqual(draft.values["name"], "My edit")
    XCTAssertEqual(draft.revision, .string("B"))
    m.saveSettings(changes: draft.values, revision: draft.revision)
    XCTAssertEqual(c.commands.last?.1?["configRevision"], .string("B"))
    c.finish(.failure(.conflict))
    XCTAssertEqual(m.phase, .conflict)
    XCTAssertEqual(draft.values["name"], "My edit")
    m.refreshSettings()
    c.finish(.success(Self.snapshot))
    XCTAssertFalse(m.canMutate)
    c.finish(.success(settings("C", name: "CLI edit")))
    XCTAssertTrue(m.canMutate)
    draft.receive(m.settings)
    XCTAssertEqual(draft.revision, .string("B"))
    // Only explicit discard replaces values and basis together.
    draft.replace(with: m.settings)
    XCTAssertEqual(draft.values["name"], "CLI edit")
    XCTAssertEqual(draft.revision, .string("C"))
    draft.values["name"] = "Saved edit"
    m.saveSettings(changes: draft.values, revision: draft.revision) { draft.replace(with: $0) }
    c.finish(.success(settings("D", name: "Saved edit")))
    XCTAssertEqual(draft.revision, .string("D"))
    XCTAssertEqual(draft.values["name"], "Saved edit")
    m.saveSettings(changes: draft.values, revision: draft.revision)
    XCTAssertEqual(c.commands.last?.1?["configRevision"], .string("D"))
  }
  func testSettingsConflictNeedsBothSettingsAndStatusDespiteUnrelatedReads() {
    for command in ["diagnostics", "devices", "settings.get"] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      ready(c, m)
      m.saveSettings(changes: ["name": "mine"], revision: .string("A"))
      c.finish(.failure(.conflict))
      switch command {
      case "diagnostics": m.loadDiagnostics()
      case "devices": m.loadDevices()
      default: m.loadSettings()
      }
      c.finish(.success(settings("B", name: "external")))
      XCTAssertEqual(m.phase, .conflict, command)
      XCTAssertEqual(m.error, .conflict, command)
      m.refresh()
      c.finish(.success(Self.snapshot))
      if command != "settings.get" {
        XCTAssertFalse(m.canMutate, command)
        m.loadSettings()
        c.finish(.success(settings("B", name: "external")))
      }
      XCTAssertTrue(m.canMutate, command)
      XCTAssertNil(m.error)
    }
  }
  func testActivationRefreshesEachSurfaceAndNeverOpensPairing() {
    for (name, payload) in [
      ("Settings", "settings.get"), ("Devices", "devices"),
      ("Diagnostics", "diagnostics"), ("Pair Device", ""),
    ] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      ready(c, m)
      m.activateWindow(name)
      XCTAssertEqual(c.commands.last?.0, "status")
      for _ in 0..<100 { m.activateWindow(name) }
      c.finish(.success(Self.snapshot))
      if !payload.isEmpty {
        XCTAssertEqual(c.commands.last?.0, payload)
        c.finish(.success(.object([:])))
      }
      XCTAssertNil(c.pending)
      XCTAssertEqual(
        c.commands.map(\.0),
        payload.isEmpty ? ["status", "status"] : ["status", "status", payload])
    }
  }
  func testHeadlessOpeningOnlyInspectsAndQuitNeverStopsService() {
    // Read-only startup must remain independent of the new settings window.
    // Opening remains read-only.
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    ready(c, model)
    XCTAssertEqual(c.commands.map(\.0), ["status"])
    var quit = false
    model.quit { _ in quit = true }
    XCTAssertTrue(quit)
    XCTAssertTrue(c.closed)
    XCTAssertFalse(c.commands.map(\.0).contains("service.stop"))
    XCTAssertFalse(c.commands.map(\.0).contains("service.remove"))
  }

  func testAdvancedActivationLoadsSettingsAlongsideDiagnostics() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.activateWindow("Advanced")
    c.finish(.success(Self.snapshot))
    XCTAssertEqual(c.commands.last?.0, "settings.get")
    guard c.commands.last?.0 == "settings.get" else { return }
    c.finish(.success(settings("A", name: "My Mac")))
    XCTAssertEqual(c.commands.last?.0, "diagnostics")
    c.finish(.success(.object(["checks": .array([])])))
    XCTAssertEqual(m.settings["saved"]["computerName"], .string("My Mac"))
    XCTAssertNil(c.pending)
  }

  func testUnrelatedReadsPreserveConflictUntilStatusRefresh() {
    for command in ["diagnostics", "devices", "settings.get"] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      ready(c, m)
      m.stop()
      c.finish(.failure(.conflict))
      switch command {
      case "diagnostics": m.loadDiagnostics()
      case "devices": m.loadDevices()
      default: m.loadSettings()
      }
      c.finish(.success(.object([:])))
      XCTAssertEqual(m.phase, .conflict, command)
      XCTAssertFalse(m.canMutate, command)
      m.refresh()
      c.finish(.success(Self.snapshot))
      XCTAssertTrue(m.canMutate)
    }
  }

  func testCachedDraftMustNotBorrowLaterSettingsRevision() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.loadSettings()
    c.finish(
      .success(
        .object([
          "savedRevision": .string("A"), "saved": .object(["computerName": .string("Alice")]),
        ])))
    let values = ["name": "Alice"]
    m.loadSettings()
    c.finish(
      .success(
        .object(["savedRevision": .string("B"), "saved": .object(["computerName": .string("Bob")])])
      ))
    m.saveSettings(changes: values, revision: .string("A"))
    XCTAssertEqual(c.commands.last?.1?["configRevision"], .string("A"))
  }

  func testActivationRefreshDefersAndCoalescesWhileMutationIsPending() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.stop()
    for _ in 0..<100 { m.refreshSettings() }
    XCTAssertEqual(c.commands.map(\.0), ["status", "service.stop"])
    c.finish(.success(Self.snapshot))
    XCTAssertEqual(c.commands.last?.0, "status")
    c.finish(.success(Self.snapshot))
    XCTAssertEqual(c.commands.last?.0, "settings.get")
    c.finish(.success(.object([:])))
    XCTAssertNil(c.pending)
    XCTAssertEqual(c.commands.map(\.0), ["status", "service.stop", "status", "settings.get"])
  }
  func testLifecycleUsesCurrentExpectationAndQuitWaitsForOutcome() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.start(mode: "persistent", migrateLegacy: true)
    XCTAssertEqual(c.commands.last?.0, "service.start")
    XCTAssertEqual(c.commands.last?.1?["expect"]["runtime"], Self.runtime)
    XCTAssertEqual(c.commands.last?.1?["migrateLegacy"], .bool(true))
    var quit = false
    m.quit { _ in quit = true }
    XCTAssertFalse(quit)
    XCTAssertFalse(c.closed)
    c.finish(.failure(.deliveryUnknown))
    XCTAssertTrue(quit)
    XCTAssertTrue(c.closed)
    XCTAssertEqual(c.commands.count, 2)
  }
  func testSettingsUnknownAndConflictRequireExplicitRefreshNoRestart() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    ready(c, model)
    model.loadSettings()
    c.finish(
      .success(
        .object([
          "applied": .string("unknown"),
          "savedRevision": .string(String(repeating: "a", count: 64)),
        ])))
    XCTAssertEqual(model.settingsApplied, "unknown")
    model.saveSettings(changes: ["name": "Fixture"], revision: model.settings["savedRevision"])
    XCTAssertEqual(c.commands.last?.0, "settings.set")
    c.finish(.failure(.conflict))
    XCTAssertEqual(model.phase, .conflict)
    XCTAssertFalse(model.canMutate)
    XCTAssertFalse(c.commands.map(\.0).contains("service.restart"))
    model.restart()
    XCTAssertEqual(c.commands.count, 3)
    model.refresh()
    c.finish(.success(Self.snapshot))
    XCTAssertFalse(model.canMutate)
    model.loadSettings()
    c.finish(.success(.object(["savedRevision": .string(String(repeating: "b", count: 64))])))
    XCTAssertTrue(model.canMutate)
  }
  func testOldDisplayedPromptCannotAnswerItsReplacement() {
    for accept in [false, true] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      ready(c, m)
      m.openPairing()
      c.finish(
        .success(
          .object([
            "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"), "qrText": .string("fixture"),
            "expiresAt": .number(9_000_000_000_000),
          ])))
      let shown: JSONValue = .object([
        "event": .string("pairing.request"), "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"),
        "challengeId": .string("bbbbbbbbbbbbbbbbbbbbbb"),
        "phoneFp": .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"), "name": .string("First"),
      ])
      c.onEvent?(shown)
      var newer = shown.object!
      newer["challengeId"] = .string("cccccccccccccccccccccc")
      newer["phoneFp"] = .string("bbbbbbbbbbbbbbbbbbbbbbbbbb")
      newer["name"] = .string("Different phone")
      c.onEvent?(.object(newer))
      let count = c.commands.count
      m.confirmPairing(accept: accept, challengeId: shown["challengeId"].string!)
      XCTAssertEqual(c.commands.count, count)
      XCTAssertEqual(m.consent, .object(newer))
      m.confirmPairing(accept: accept, challengeId: newer["challengeId"]!.string!)
      XCTAssertEqual(c.commands.last?.0, "pairing.confirm")
      XCTAssertEqual(c.commands.last?.1?["phoneFp"], newer["phoneFp"])
      XCTAssertEqual(c.commands.last?.1?["challengeId"], newer["challengeId"])
    }
  }

  func testReplacementChallengeUpdatesConsentAndSurvivesEarlierAnswer() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.openPairing()
    c.finish(
      .success(
        .object([
          "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"), "qrText": .string("fixture"),
          "expiresAt": .number(9_000_000_000_000),
        ])))
    let first: JSONValue = .object([
      "event": .string("pairing.request"), "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"),
      "challengeId": .string("bbbbbbbbbbbbbbbbbbbbbb"),
      "phoneFp": .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"), "name": .string("First"),
    ])
    c.onEvent?(first)
    m.confirmPairing(accept: true, challengeId: m.consent["challengeId"].string ?? "")
    var replacement = first.object!
    replacement["challengeId"] = .string("cccccccccccccccccccccc")
    replacement["name"] = .string("Retry")
    c.onEvent?(.object(replacement))
    XCTAssertEqual(m.consent, .object(replacement))
    c.finish(.success(.object([:])))
    XCTAssertEqual(m.consent, .object(replacement))
    XCTAssertFalse(c.closed)
    c.finish(.success(.array([])))  // Follow-up device list after confirmation.
    m.confirmPairing(accept: true, challengeId: m.consent["challengeId"].string ?? "")
    XCTAssertEqual(c.commands.last?.1?["challengeId"], replacement["challengeId"])
  }

  func testFailedPairingAnswerRecoversStatusAndClosesNormally() {
    for (failure, replacement) in [
      (BridgeFailure.operationFailed, false), (.operationFailed, true), (.busy, false),
    ] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      ready(c, m)
      m.openPairing()
      c.finish(
        .success(
          .object([
            "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"), "qrText": .string("fixture"),
            "expiresAt": .number(9_000_000_000_000),
          ])))
      let challenge: JSONValue = .object([
        "event": .string("pairing.request"), "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"),
        "challengeId": .string("bbbbbbbbbbbbbbbbbbbbbb"),
        "phoneFp": .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"), "name": .string("Fixture"),
      ])
      c.onEvent?(challenge)
      m.confirmPairing(accept: true, challengeId: m.consent["challengeId"].string ?? "")
      var newer = challenge.object!
      newer["challengeId"] = .string("cccccccccccccccccccccc")
      if replacement { c.onEvent?(.object(newer)) }
      c.finish(.failure(failure))
      let expectedConsent: JSONValue =
        replacement ? .object(newer) : (failure == .busy ? challenge : .null)
      XCTAssertEqual(m.consent, expectedConsent)
      XCTAssertEqual(c.commands.last?.0, "status")
      c.finish(.success(Self.snapshot))
      XCTAssertTrue(m.serviceAvailable)
      m.closePairing()
      XCTAssertEqual(c.commands.last?.0, "pairing.close")
      XCTAssertFalse(c.closed)
      c.finish(.success(.object([:])))
      XCTAssertFalse(m.pairingOwned)
      XCTAssertFalse(c.closed)
    }
  }

  func testConfirmationRefreshesDevicesAndRevocationUsesFullFingerprint() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.openPairing()
    c.finish(
      .success(
        .object([
          "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"), "qrText": .string("fixture"),
          "expiresAt": .number(9_000_000_000_000),
        ])))
    c.onEvent?(
      .object([
        "event": .string("pairing.request"), "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"),
        "challengeId": .string("bbbbbbbbbbbbbbbbbbbbbb"),
        "phoneFp": .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"), "name": .string("Fixture"),
      ]))
    m.confirmPairing(accept: true, challengeId: m.consent["challengeId"].string ?? "")
    XCTAssertEqual(c.commands.last?.1?["phoneFp"], .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"))
    c.finish(.success(.object([:])))
    XCTAssertEqual(c.commands.last?.0, "devices")
    c.finish(.success(.array([])))
    m.revoke("aaaaaaaaaaaaaaaaaaaaaaaaaa")
    XCTAssertEqual(c.commands.last?.0, "devices.revoke")
    XCTAssertEqual(c.commands.last?.1?["phoneFp"], .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"))
  }
  func testForeignConsentAndExpiredOrChangedRuntimeCannotConfirm() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c, now: { Date(timeIntervalSince1970: 100) })
    ready(c, m)
    m.openPairing()
    c.finish(
      .success(
        .object([
          "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"), "qrText": .string("fixture"),
          "expiresAt": .number(1),
        ])))
    c.onEvent?(
      .object([
        "event": .string("pairing.request"), "flowId": .string("cccccccccccccccccccccc"),
        "phoneFp": .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"),
      ]))
    XCTAssertEqual(m.consent, .null)
    m.confirmPairing(accept: true, challengeId: m.consent["challengeId"].string ?? "")
    XCTAssertEqual(c.commands.count, 2)
    m.tick()
    XCTAssertEqual(m.pairing, .null)
  }
  func testReadOnlyWindowsDoNotDismissApprovalOrRecoveryState() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    var snapshot = Self.snapshot.object!
    snapshot["transition"] = .object(["phase": .string("awaiting-approval")])
    c.finish(.success(.object(snapshot)))
    XCTAssertEqual(m.phase, .approval)
    m.loadDiagnostics()
    c.finish(.success(.object(["checks": .array([])])))
    XCTAssertEqual(m.phase, .approval)
    XCTAssertFalse(m.canMutate)
  }
  func testClosingPairWindowWhileOpenPendingClosesOnlyItsReturnedFlow() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.openPairing()
    m.closePairing()
    c.finish(
      .success(
        .object([
          "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"), "qrText": .string("fixture"),
          "expiresAt": .number(9_000_000_000_000),
        ])))
    XCTAssertEqual(c.commands.last?.0, "pairing.close")
    XCTAssertEqual(c.commands.last?.1?["flowId"], .string("aaaaaaaaaaaaaaaaaaaaaa"))
  }
  func testReloadSettingsFirstRefreshesExpectedRuntimeThenFetchesSavedRevision() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.refreshSettings()
    XCTAssertEqual(c.commands.last?.0, "status")
    c.finish(.success(Self.snapshot))
    XCTAssertEqual(c.commands.last?.0, "settings.get")
  }
  func testChangedRuntimeClearsConsentAndDisconnectsTheOwningClient() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.openPairing()
    c.finish(
      .success(
        .object([
          "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"), "qrText": .string("fixture"),
          "expiresAt": .number(9_000_000_000_000),
        ])))
    m.refresh()
    var changed = Self.snapshot.object!
    var owner = Self.runtime.object!
    owner["pid"] = .number(102)
    changed["local"] = .object([
      "kind": .string("verified"), "status": .object(["process": .object(owner)]),
    ])
    c.finish(.success(.object(changed)))
    XCTAssertEqual(m.pairing, .null)
    XCTAssertTrue(c.closed)
    XCTAssertEqual(m.phase, .unavailable)
  }
  func testQuitDuringHandshakeDoesNotQueueStatusOrHang() {
    let c = FixtureConnection()
    c.holdHandshake = true
    let m = ControllerModel(connection: c)
    m.connect()
    var quit = false
    m.quit { _ in quit = true }
    XCTAssertFalse(quit)
    c.finish(.success(.object([:])))
    XCTAssertTrue(quit)
    XCTAssertTrue(c.closed)
    XCTAssertTrue(c.commands.isEmpty)
  }
  func testClosingDuringConfirmationStillRefreshesDevicesAfterOwnedClose() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.openPairing()
    c.finish(
      .success(
        .object([
          "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"), "qrText": .string("fixture"),
          "expiresAt": .number(9_000_000_000_000),
        ])))
    c.onEvent?(
      .object([
        "event": .string("pairing.request"), "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"),
        "challengeId": .string("bbbbbbbbbbbbbbbbbbbbbb"),
        "phoneFp": .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"), "name": .string("Fixture"),
      ]))
    m.confirmPairing(accept: true, challengeId: m.consent["challengeId"].string ?? "")
    m.closePairing()
    c.finish(.success(.object([:])))
    XCTAssertEqual(c.commands.last?.0, "pairing.close")
    c.finish(.success(.object([:])))
    XCTAssertEqual(c.commands.last?.0, "devices")
  }
  private func openOwnedPairing(_ c: FixtureConnection, _ m: ControllerModel) {
    ready(c, m)
    m.openPairing()
    c.finish(
      .success(
        .object([
          "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"), "qrText": .string("fixture"),
          "expiresAt": .number(9_000_000_000_000),
        ])))
  }
  func testClosingOwnedPairingDisconnectsWhenObservationRequiresAttention() {
    for error in [BridgeFailure.conflict, .approvalRequired, .recoveryRequired, .unavailable] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      openOwnedPairing(c, m)
      m.loadDiagnostics()
      c.finish(.failure(error))
      XCTAssertTrue(m.pairingOwned)
      m.closePairing()
      XCTAssertTrue(c.closed, error.rawValue)
      XCTAssertFalse(m.pairingOwned, error.rawValue)
      XCTAssertEqual(c.commands.map(\.0), ["status", "pairing.open", "diagnostics"])
    }
  }
  func testDeferredWindowCloseDisconnectsAfterPendingObservationFails() {
    for error in [
      BridgeFailure.conflict, .approvalRequired, .recoveryRequired, .unavailable, .deliveryUnknown,
    ] {
      let c = FixtureConnection()
      let m = ControllerModel(connection: c)
      openOwnedPairing(c, m)
      m.refresh()
      m.closePairing()
      XCTAssertFalse(c.closed)
      c.finish(.failure(error))
      XCTAssertTrue(c.closed, error.rawValue)
      XCTAssertFalse(m.pairingOwned, error.rawValue)
      XCTAssertEqual(c.commands.map(\.0), ["status", "pairing.open", "status"])
    }
  }
  func testDeferredWindowCloseDisconnectsAfterPendingOpenFails() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    ready(c, m)
    m.openPairing()
    m.closePairing()
    c.finish(.failure(.conflict))
    XCTAssertTrue(c.closed)
    XCTAssertFalse(m.pairingOwned)
    XCTAssertEqual(c.commands.map(\.0), ["status", "pairing.open"])
  }
  func testDeferredWindowCloseDisconnectsAfterPendingConfirmationFails() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    openOwnedPairing(c, m)
    c.onEvent?(
      .object([
        "event": .string("pairing.request"), "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"),
        "challengeId": .string("bbbbbbbbbbbbbbbbbbbbbb"),
        "phoneFp": .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"), "name": .string("Fixture"),
      ]))
    m.confirmPairing(accept: true, challengeId: m.consent["challengeId"].string ?? "")
    m.closePairing()
    c.finish(.failure(.conflict))
    XCTAssertTrue(c.closed)
    XCTAssertFalse(m.pairingOwned)
    XCTAssertEqual(c.commands.map(\.0), ["status", "pairing.open", "pairing.confirm"])
  }
  func testFailedOwnedCloseDisconnectsWithoutRetryingMutation() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    openOwnedPairing(c, m)
    m.closePairing()
    XCTAssertEqual(c.commands.last?.0, "pairing.close")
    c.finish(.failure(.conflict))
    XCTAssertTrue(c.closed)
    XCTAssertFalse(m.pairingOwned)
    XCTAssertEqual(c.commands.filter { $0.0 == "pairing.close" }.count, 1)
  }

  func testConnectTerminalWaitsForAReadInFlightInsteadOfBeingDropped() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    // The Terminals page polls; a click can land while that read is still out.
    model.loadTerminals()
    model.connectTerminal("iterm2")
    c.finish(.success(.object(["supported": .bool(true), "terminals": .array([])])))
    XCTAssertEqual(c.commands.map(\.0), ["status", "terminals", "terminals.connect"])
    XCTAssertEqual(c.commands.last?.1, .object(["name": .string("iterm2")]))
  }

  func testStopQueuedBehindATerminalsReadRunsWhenTheReadReturns() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.loadTerminals()
    model.stop()
    c.finish(.success(.object(["supported": .bool(true), "terminals": .array([])])))
    XCTAssertEqual(c.commands.map(\.0), ["status", "terminals", "service.stop"])
  }

  func testAQueuedConnectKeepsOtherActionsWaitingInsteadOfDroppingThem() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.loadTerminals()
    model.connectTerminal("iterm2")
    // While Connect waits, other actions are unavailable rather than silently lost.
    XCTAssertFalse(model.canMutate)
    c.finish(.success(.object(["supported": .bool(true), "terminals": .array([])])))
    XCTAssertEqual(c.commands.map(\.0), ["status", "terminals", "terminals.connect"])
  }

  private func agentsReply(_ state: String, skipped: Bool = false) -> JSONValue {
    .object([
      "agents": .array([
        .object([
          "kind": .string("codex"), "name": .string("Codex"), "state": .string(state),
          "helper": .bool(state == "ready"), "skipped": .bool(skipped),
        ])
      ])
    ])
  }

  func testAgentSetupNeedsNoRunningServiceAndWaitsForAReadInFlight() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.loadAgents()
    model.setupAgents(["codex"])
    c.finish(.success(agentsReply("needs-setup")))
    XCTAssertEqual(c.commands.map(\.0), ["status", "agents", "agents.setup"])
    XCTAssertEqual(c.commands.last?.1, .object(["kinds": .array([.string("codex")])]))
    c.finish(.success(agentsReply("ready")))
    XCTAssertEqual(
      model.agents, [AgentSetup(kind: "codex", name: "Codex", state: .ready, helper: true)])
  }

  func testSetupRunsItsFollowUpOnlyAfterTheChangeSettles() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    var followed = false
    model.skipAgents(["codex"]) { followed = true }
    XCTAssertFalse(followed)
    c.finish(.success(agentsReply("needs-setup", skipped: true)))
    XCTAssertTrue(followed)
    XCTAssertEqual(AgentSetup.offer(model.agents ?? []), [])
  }

  func testAFailedAgentChangeShowsNoStaleList() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.loadAgents()
    c.finish(.success(agentsReply("needs-setup")))
    model.setupAgents(["codex"])
    c.finish(.failure(.operationFailed))
    XCTAssertNil(model.agents)
    XCTAssertNotNil(model.agentsChangeFailure)
  }

  func testSetupScreenNamesTheAgentsAndWarnsAboutCodexTrust() {
    let codex = AgentSetup(kind: "codex", name: "Codex", state: .needsSetup)
    let pitch = AgentSetup.pitch([codex])
    XCTAssertEqual(pitch.title, "Get the most out of Codex on your phone")
    XCTAssertNotNil(pitch.note)
    XCTAssertEqual(
      AgentSetup.offer([codex, AgentSetup(kind: "claude", name: "Claude Code", state: .ready)]),
      [codex])
  }

  func testAFailedSetupDoesNotContinueAsIfItWorked() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    var continued = false
    model.setupAgents(["codex"]) { continued = true }
    c.finish(.failure(.operationFailed))
    // The owner sees why and chooses again; first-run setup doesn't silently carry on.
    XCTAssertFalse(continued)
    XCTAssertNotNil(model.agentsChangeFailure)
  }

  func testASetupFailureStaysVisibleWhenTheListReloads() {
    let c = FixtureConnection()
    let model = ControllerModel(connection: c)
    model.connect()
    c.finish(.success(desktopSnapshot()))
    model.setupAgents(["codex"])
    c.finish(.failure(.operationFailed))
    // The setup step reloads the list right away; that read succeeding must not hide why setup
    // failed, or the owner is shown the same offer with no explanation.
    model.loadAgents()
    c.finish(.success(agentsReply("needs-setup")))
    XCTAssertNotNil(model.agentsChangeFailure)
    model.skipAgents(["codex"])
    c.finish(.success(agentsReply("needs-setup", skipped: true)))
    XCTAssertNil(model.agentsChangeFailure)
  }
  private func finishPowerStatusReads(_ c: FixtureConnection, _ value: JSONValue) {
    for _ in 0..<6 {
      guard c.pending != nil, c.commands.last?.0 == "status" else { return }
      c.finish(.success(value))
    }
    XCTFail("Power policy must not loop status reads.")
  }

  func testClosedLidPowerPauseResumesAcrossRepeatedCycles() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    for _ in 0..<5 {
      m.setPowerSuspended(true)
      XCTAssertEqual(c.commands.last?.0, "desktop.stop")
      XCTAssertTrue(m.powerPaused)
      c.finish(.success(desktopSnapshot(running: false)))
      finishPowerStatusReads(c, desktopSnapshot(running: false))
      XCTAssertTrue(m.remoteAccessRunning, "Paused access retains consented resume intent.")
      XCTAssertEqual(ServiceControls(status: m.status, powerPaused: m.powerPaused).action, .stop)
      XCTAssertTrue(
        ServiceControls(status: m.status, powerPaused: m.powerPaused).title.contains("Paused"))
      m.setPowerSuspended(false)
      XCTAssertEqual(c.commands.last?.0, "desktop.start")
      c.finish(.success(desktopSnapshot()))
      finishPowerStatusReads(c, desktopSnapshot())
      XCTAssertFalse(m.powerPaused)
    }
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.stop" }.count, 5)
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 5)
  }

  func testPowerChangesDuringStopAndStartFollowLatestPowerState() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.setPowerSuspended(true)
    m.setPowerSuspended(false)
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
    m.setPowerSuspended(true)
    c.finish(.success(desktopSnapshot()))
    XCTAssertEqual(c.commands.last?.0, "desktop.stop")
    c.finish(.success(desktopSnapshot(running: false)))
    finishPowerStatusReads(c, desktopSnapshot(running: false))
    XCTAssertTrue(m.powerPaused)
    XCTAssertNil(c.pending)
  }

  func testManualStopCancelsPowerResumeAndManualStartOnBatteryWaits() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.setPowerSuspended(true)
    c.finish(.success(desktopSnapshot(running: false)))
    finishPowerStatusReads(c, desktopSnapshot(running: false))
    m.stopDesktop()
    m.setPowerSuspended(false)
    XCTAssertFalse(m.powerPaused)
    XCTAssertFalse(m.remoteAccessRunning)
    XCTAssertFalse(c.commands.contains { $0.0 == "desktop.start" })
    m.setPowerSuspended(true)
    m.startDesktop()
    finishPowerStatusReads(c, desktopSnapshot(running: false))
    XCTAssertTrue(m.powerPaused)
    XCTAssertFalse(c.commands.contains { $0.0 == "desktop.start" })
    m.setPowerSuspended(false)
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
  }

  func testPowerPausedConnectionRecoveryDefersStartupUntilPowerReturns() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    var resumeWanted = false
    m.onConnectionLost = { resumeWanted = $0 }
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.setPowerSuspended(true)
    c.finish(.success(desktopSnapshot(running: false)))
    finishPowerStatusReads(c, desktopSnapshot(running: false))
    c.close()
    XCTAssertTrue(resumeWanted)
    let fresh = FixtureConnection()
    let recovered = ControllerModel(connection: fresh)
    recovered.setPowerSuspended(true)
    recovered.launchDesktopIfConsented(afterLoss: true)
    recovered.connect()
    fresh.finish(.success(desktopSnapshot(running: false)))
    XCTAssertTrue(recovered.powerPaused)
    XCTAssertFalse(fresh.commands.contains { $0.0 == "desktop.start" })
    recovered.setPowerSuspended(false)
    XCTAssertEqual(fresh.commands.last?.0, "desktop.start")
  }

  func testPowerStopFailureClosesOwnedBridgeWithoutReplayingMutation() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.setPowerSuspended(true)
    c.finish(.failure(.operationFailed))
    XCTAssertTrue(c.closed)
    XCTAssertTrue(m.powerPaused)
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.stop" }.count, 1)
    XCTAssertFalse(c.commands.contains { $0.0 == "desktop.start" })
  }

  func testPowerPolicyDoesNotOperateHeadlessOwnership() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.setPowerSuspended(true)
    m.launchDesktopIfConsented()
    m.connect()
    var headless = desktopSnapshot().object!
    headless["ownership"] = .object(["mode": .string("headless"), "consented": .bool(true)])
    headless["selection"] = .object(["mode": .string("headless")])
    c.finish(.success(.object(headless)))
    finishPowerStatusReads(c, .object(headless))
    XCTAssertFalse(m.powerPaused)
    XCTAssertFalse(c.commands.contains { $0.0.hasPrefix("desktop.") })
    XCTAssertFalse(c.closed)
  }

  func testPowerPauseWaitsForBackgroundReadAndQuitCancelsResumeIntent() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.refreshInBackground()
    m.setPowerSuspended(true)
    XCTAssertEqual(c.commands.last?.0, "status")
    c.finish(.success(desktopSnapshot()))
    XCTAssertEqual(c.commands.last?.0, "desktop.stop")
    c.finish(.success(desktopSnapshot(running: false)))
    finishPowerStatusReads(c, desktopSnapshot(running: false))
    m.quit { _ in }
    XCTAssertFalse(m.powerPaused)
    m.setPowerSuspended(false)
    XCTAssertFalse(c.commands.contains { $0.0 == "desktop.start" })
  }

  func testManualStopDoesNotRegainResumeIntentWhenConnectionIsLost() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    var wanted: Bool?
    m.onConnectionLost = { wanted = $0 }
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.stopDesktop()
    c.close()
    XCTAssertEqual(wanted, false)
  }

  func testPowerPauseClosesOwnedBridgeWhenStatusCannotBeRead() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.refreshInBackground()
    c.finish(.failure(.operationFailed))
    m.setPowerSuspended(true)
    XCTAssertTrue(c.closed)
    XCTAssertTrue(m.powerPaused)
    XCTAssertFalse(c.commands.contains { $0.0 == "desktop.start" })
  }

  func testInterruptedDesktopStartRemainsRecoverableAfterBatteryPause() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.setPowerSuspended(true)
    m.launchDesktopIfConsented(afterLoss: true)
    m.connect()
    c.finish(.success(interruptedStart()))
    XCTAssertFalse(c.commands.contains { $0.0 == "ownership.recover" })
    m.setPowerSuspended(false)
    XCTAssertEqual(c.commands.last?.0, "ownership.recover")
  }

  func testUnverifiedPowerStopIsNotPresentedAsAlreadyPaused() {
    var value = desktopSnapshot().object!
    value["local"] = .object(["kind": .string("unverified"), "status": .null])
    let controls = ServiceControls(status: .object(value), powerPaused: true)
    XCTAssertEqual(controls.title, "Pausing remote access…")
    XCTAssertEqual(controls.action, .stop)
  }

  func testPowerResumeKeepsIntentUntilVerifiedAndBusyRetryObservesFreshStatus() {
    let c = FixtureConnection()
    var timers: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in timers.append(action) })
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.setPowerSuspended(true)
    c.finish(.success(desktopSnapshot(running: false)))
    finishPowerStatusReads(c, desktopSnapshot(running: false))
    m.setPowerSuspended(false)
    XCTAssertTrue(m.powerPaused)
    XCTAssertTrue(m.powerResuming)
    c.finish(.failure(.busy))
    finishPowerStatusReads(c, desktopSnapshot(running: false))
    XCTAssertEqual(timers.count, 1)
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 1)
    timers.removeFirst()()
    XCTAssertEqual(c.commands.last?.0, "status")
    c.finish(.success(desktopSnapshot(running: false)))
    XCTAssertEqual(c.commands.last?.0, "desktop.start")
    c.finish(.success(desktopSnapshot()))
    XCTAssertFalse(m.powerPaused)
    XCTAssertFalse(m.powerResuming)
  }

  func testManualStopCancelsScheduledPowerResumeRetry() {
    let c = FixtureConnection()
    var timer: (@MainActor () -> Void)?
    let m = ControllerModel(connection: c, after: { _, action in timer = action })
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.setPowerSuspended(true)
    c.finish(.success(desktopSnapshot(running: false)))
    finishPowerStatusReads(c, desktopSnapshot(running: false))
    m.setPowerSuspended(false)
    c.finish(.failure(.busy))
    finishPowerStatusReads(c, desktopSnapshot(running: false))
    m.stopDesktop()
    timer?()
    XCTAssertFalse(m.powerPaused)
    XCTAssertFalse(m.remoteAccessRunning)
    XCTAssertNil(c.pending)
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 1)
  }

  func testPowerBusyRetryHasOnlyOnePendingTimerAcrossPowerCycles() {
    let c = FixtureConnection()
    var timers: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in timers.append(action) })
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.setPowerSuspended(true)
    c.finish(.success(desktopSnapshot(running: false)))
    finishPowerStatusReads(c, desktopSnapshot(running: false))
    for _ in 0..<2 {
      m.setPowerSuspended(false)
      c.finish(.failure(.busy))
      finishPowerStatusReads(c, desktopSnapshot(running: false))
      XCTAssertEqual(timers.count, 1)
      m.setPowerSuspended(true)
      finishPowerStatusReads(c, desktopSnapshot(running: false))
    }
    timers.removeFirst()()
    XCTAssertTrue(timers.isEmpty)
    XCTAssertTrue(m.powerPaused)
    XCTAssertNil(c.pending)
  }

  func testPowerResumeBusyRetriesAreBounded() {
    let c = FixtureConnection()
    var timers: [@MainActor () -> Void] = []
    let m = ControllerModel(connection: c, after: { _, action in timers.append(action) })
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.setPowerSuspended(true)
    c.finish(.success(desktopSnapshot(running: false)))
    finishPowerStatusReads(c, desktopSnapshot(running: false))
    m.setPowerSuspended(false)
    for attempt in 1...3 {
      c.finish(.failure(.busy))
      finishPowerStatusReads(c, desktopSnapshot(running: false))
      if attempt < 3 {
        XCTAssertEqual(timers.count, 1)
        timers.removeFirst()()
        c.finish(.success(desktopSnapshot(running: false)))
      }
    }
    XCTAssertTrue(timers.isEmpty)
    XCTAssertNil(c.pending)
    XCTAssertEqual(c.commands.filter { $0.0 == "desktop.start" }.count, 3)
    XCTAssertTrue(m.notice?.contains("couldn’t resume") == true)
  }

  func testPowerPauseClosesLoadedDesktopChildWhenRuntimeBecomesUnverified() {
    let c = FixtureConnection()
    let m = ControllerModel(connection: c)
    m.connect()
    c.finish(.success(desktopSnapshot()))
    m.refreshInBackground()
    var unverified = desktopSnapshot().object!
    unverified["local"] = .object(["kind": .string("unverified"), "status": .null])
    c.finish(.success(.object(unverified)))
    m.setPowerSuspended(true)
    XCTAssertTrue(m.powerPaused)
    XCTAssertTrue(c.closed)
    XCTAssertFalse(c.commands.contains { $0.0 == "desktop.stop" })
    XCTAssertFalse(c.commands.contains { $0.0 == "desktop.start" })
  }

}
