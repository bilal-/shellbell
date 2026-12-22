import Foundation
import XCTest

@testable import ShellbellCore

@MainActor final class FixtureTransport: BridgeTransport {
  var onData: ((Data) -> Void)?
  var onEnd: (() -> Void)?
  var writes: [JSONValue] = []
  var closed = false
  func write(_ data: Data) throws {
    writes.append(try JSONDecoder().decode(JSONValue.self, from: data))
  }
  func close() { closed = true }
  func emit(_ value: JSONValue) { onData?(try! JSONEncoder().encode(value) + Data([10])) }
  func success(_ id: Int, _ data: JSONValue) {
    emit(.object(["v": .number(1), "id": .number(Double(id)), "ok": .bool(true), "data": data]))
  }
  func hello(_ capabilities: [String] = Wire.capabilities) {
    success(
      1,
      .object([
        "version": .number(1), "agentVersion": .string("0.0.0"),
        "capabilities": .array(capabilities.map(JSONValue.string)),
      ]))
  }
}
@MainActor final class FixtureClock: BridgeScheduling {
  var seconds: [TimeInterval] = []
  var active: [Int: @MainActor () -> Void] = [:]
  func after(_ seconds: TimeInterval, _ action: @escaping @MainActor () -> Void) -> () -> Void {
    self.seconds.append(seconds)
    let id = self.seconds.count
    active[id] = action
    return { self.active[id] = nil }
  }
  func fire() {
    let callbacks = active.values
    active.removeAll()
    for callback in callbacks { callback() }
  }
}

@MainActor final class BridgeClientTests: XCTestCase {
  func testModelDisconnectsRealBridgeAfterFailedOwnedCloseWithoutReplay() throws {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent("Fixtures/native-protocol.json")
    let vectors = try JSONDecoder().decode([JSONValue].self, from: Data(contentsOf: file))
    let status = try XCTUnwrap(vectors.first { $0["name"] == .string("status public status") })[
      "value"]["data"]
    let transport = FixtureTransport()
    let clock = FixtureClock()
    let client = BridgeClient(transport: transport, clock: clock)
    let model = ControllerModel(connection: client)
    model.connect()
    transport.hello()
    transport.success(2, status)
    model.openPairing()
    transport.success(
      3,
      .object([
        "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"), "qrText": .string("fixture"),
        "expiresAt": .number(9_000_000_000_000),
      ]))
    model.closePairing()
    transport.emit(
      .object([
        "v": .number(1), "id": .number(4), "ok": .bool(false),
        "error": .object(["code": .string("conflict")]),
      ]))
    XCTAssertTrue(transport.closed)
    XCTAssertFalse(client.isReady)
    XCTAssertFalse(model.pairingOwned)
    clock.fire()
    XCTAssertEqual(
      transport.writes.map { $0["cmd"].string! },
      ["hello", "status", "pairing.open", "pairing.close"])
  }
  func testHelloFirstAndBusyWithoutQueue() {
    let transport = FixtureTransport()
    let clock = FixtureClock()
    let client = BridgeClient(transport: transport, clock: clock)
    var before: BridgeFailure?
    var busy: BridgeFailure?
    client.request("status") { if case .failure(let e) = $0 { before = e } }
    XCTAssertEqual(before, .handshakeRequired)
    client.connect { _ in }
    client.request("status") { if case .failure(let e) = $0 { busy = e } }
    XCTAssertEqual(busy, .busy)
    XCTAssertEqual(transport.writes.map { $0["cmd"].string! }, ["hello"])
    transport.hello()
    XCTAssertTrue(client.isReady)
    client.request("devices") { _ in }
    XCTAssertEqual(transport.writes.last?["id"], .number(2))
  }
  func testMalformedCapabilitiesAndFutureResponsesCloseOnce() {
    let transport = FixtureTransport()
    let clock = FixtureClock()
    let client = BridgeClient(transport: transport, clock: clock)
    var completions = 0
    client.connect { _ in completions += 1 }
    transport.hello(["status"])
    transport.onEnd?()
    clock.fire()
    XCTAssertFalse(client.isReady)
    XCTAssertTrue(transport.closed)
    XCTAssertEqual(completions, 1)
    let t = FixtureTransport()
    let c = BridgeClient(transport: t, clock: FixtureClock())
    c.connect { _ in }
    t.hello()
    c.request("devices") { _ in }
    t.success(3, .array([]))
    XCTAssertTrue(t.closed)
  }
  func testDeadlinesAndLostMutationNeverReplay() {
    let transport = FixtureTransport()
    let clock = FixtureClock()
    let client = BridgeClient(transport: transport, clock: clock)
    client.connect { _ in }
    transport.hello()
    var error: BridgeFailure?
    client.request(
      "service.stop", args: .object(["expect": .object(["revision": .null, "runtime": .null])])
    ) {
      if case .failure(let e) = $0 { error = e }
    }
    XCTAssertEqual(clock.seconds, [5, 70])
    clock.fire()
    XCTAssertEqual(error, .deliveryUnknown)
    XCTAssertTrue(transport.closed)
    client.connect { _ in }
    XCTAssertEqual(transport.writes.count, 2)
  }
  func testEveryChangeWaitsPastTheControllersOwnLimit() {
    for command in [
      "desktop.start", "desktop.stop", "desktop.login.set", "ownership.convert", "agents.setup",
      "terminals.connect",
    ] {
      let transport = FixtureTransport()
      let clock = FixtureClock()
      let client = BridgeClient(transport: transport, clock: clock)
      client.connect { _ in }
      transport.hello()
      var args: [String: JSONValue] = [
        "expect": .object(["revision": .null, "runtime": .null]), "ownerRevision": .null,
      ]
      if command == "desktop.login.set" { args["enabled"] = .bool(true) }
      if command == "ownership.convert" {
        args["target"] = .string("desktop")
        args["consent"] = .bool(true)
      }
      if command == "agents.setup" { args = ["kinds": .array([.string("codex")])] }
      if command == "terminals.connect" { args = ["name": .string("iterm2")] }
      client.request(command, args: .object(args)) { _ in }
      // The controller's 60 seconds come first, so its own answer arrives before this one.
      XCTAssertEqual(clock.seconds, [5, 70], command)
      client.close()
    }
  }
  func testOwnDeadlineClosesOnlyWhenTheControllerStopsAnswering() {
    let transport = FixtureTransport()
    let clock = FixtureClock()
    let client = BridgeClient(transport: transport, clock: clock)
    client.connect { _ in }
    transport.hello()
    var result: BridgeFailure?
    client.request("devices") { if case .failure(let e) = $0 { result = e } }
    // Longer than the controller's own 5 seconds, so its answer arrives first.
    XCTAssertEqual(clock.seconds, [5, 10])
    clock.fire()
    XCTAssertEqual(result, .timeout)
    XCTAssertTrue(transport.closed)
  }
  func testSlowOrUnexpectedReadFailsOnlyThatRead() {
    let t = FixtureTransport()
    let clock = FixtureClock()
    let c = BridgeClient(transport: t, clock: clock)
    c.connect { _ in }
    t.hello()
    var results: [BridgeFailure] = []
    c.request("agents") { if case .failure(let e) = $0 { results.append(e) } }
    t.emit(.object([
      "v": .number(1), "id": .number(2), "ok": .bool(false),
      "error": .object(["code": .string("timeout")]),
    ]))
    c.request("devices") { if case .failure(let e) = $0 { results.append(e) } }
    t.success(3, .object([:]))
    XCTAssertEqual(results, [.timeout, .badRequest])
    XCTAssertFalse(t.closed)
    XCTAssertTrue(clock.active.isEmpty)
    var devices: JSONValue?
    c.request("devices") { if case .success(let v) = $0 { devices = v } }
    t.success(4, .array([]))
    XCTAssertEqual(devices, .array([]))
    XCTAssertTrue(c.isReady)
  }
  func testUnexpectedOrTimedOutChangeStillCloses() {
    let args = JSONValue.object(["expect": .object(["revision": .null, "runtime": .null])])
    for reply in [
      JSONValue.object([
        "v": .number(1), "id": .number(2), "ok": .bool(false),
        "error": .object(["code": .string("timeout")]),
      ]),
      .object(["v": .number(1), "id": .number(2), "ok": .bool(true), "data": .object([:])]),
    ] {
      let t = FixtureTransport()
      let c = BridgeClient(transport: t, clock: FixtureClock())
      c.connect { _ in }
      t.hello()
      c.request("service.stop", args: args) { _ in }
      t.emit(reply)
      XCTAssertTrue(t.closed)
    }
    let wrongID = FixtureTransport()
    let c = BridgeClient(transport: wrongID, clock: FixtureClock())
    c.connect { _ in }
    wrongID.hello()
    c.request("devices") { _ in }
    wrongID.success(9, .array([]))
    XCTAssertTrue(wrongID.closed)
  }
  func testReplacementPairingChallengeKeepsOwnedBridgeConnected() {
    let transport = FixtureTransport()
    let client = BridgeClient(transport: transport, clock: FixtureClock())
    client.connect { _ in }
    transport.hello()
    client.request("pairing.open", args: .object([
      "expect": .object(["revision": .null, "runtime": .null]),
    ])) { _ in }
    transport.success(2, .object([
      "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"), "qrText": .string("fixture"),
      "expiresAt": .number(9_000_000_000_000),
    ]))
    var challenges: [String] = []
    client.onEvent = { value in challenges.append(value["challengeId"].string ?? "") }
    let first: JSONValue = .object([
      "v": .number(1), "event": .string("pairing.request"),
      "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"),
      "challengeId": .string("bbbbbbbbbbbbbbbbbbbbbb"),
      "phoneFp": .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"), "name": .string("Fixture"),
    ])
    transport.emit(first)
    client.request("pairing.confirm", args: .object([
      "expect": .object(["revision": .null, "runtime": .null]),
      "flowId": first["flowId"], "challengeId": first["challengeId"],
      "phoneFp": first["phoneFp"], "accept": .bool(true),
    ])) { _ in }
    var replacement = first.object!
    replacement["challengeId"] = .string("cccccccccccccccccccccc")
    transport.emit(.object(replacement))
    transport.success(3, .object([:]))
    XCTAssertFalse(transport.closed)
    XCTAssertTrue(client.isReady)
    XCTAssertEqual(challenges, ["bbbbbbbbbbbbbbbbbbbbbb", "cccccccccccccccccccccc"])
    // A late answer to the previous challenge must not clear the replacement.
    transport.emit(.object(replacement))
    XCTAssertTrue(transport.closed, "Duplicate challenge IDs remain protocol errors")
  }

  func testOwnedCloseEventCanArriveBeforeOrAfterItsResponse() {
    for eventFirst in [false, true] {
      let transport = FixtureTransport()
      let client = BridgeClient(transport: transport, clock: FixtureClock())
      client.connect { _ in }
      transport.hello()
      let expected: JSONValue = .object(["revision": .null, "runtime": .null])
      let flow: JSONValue = .string("aaaaaaaaaaaaaaaaaaaaaa")
      client.request("pairing.open", args: .object(["expect": expected])) { _ in }
      transport.success(2, .object([
        "flowId": flow, "qrText": .string("fixture"), "expiresAt": .number(9_000_000_000_000),
      ]))
      var closedEvents = 0
      var closeSucceeded = false
      client.onEvent = { value in
        XCTAssertEqual(value["event"], .string("pairing.closed"))
        closedEvents += 1
      }
      client.request("pairing.close", args: .object(["expect": expected, "flowId": flow])) {
        if case .success = $0 { closeSucceeded = true }
      }
      let closed: JSONValue = .object([
        "v": .number(1), "event": .string("pairing.closed"), "flowId": flow,
      ])
      if eventFirst { transport.emit(closed) }
      transport.success(3, .object([:]))
      if !eventFirst { transport.emit(closed) }
      XCTAssertTrue(closeSucceeded)
      XCTAssertEqual(closedEvents, 1)
      XCTAssertFalse(transport.closed)
      XCTAssertTrue(client.isReady)
      transport.emit(closed)
      XCTAssertTrue(transport.closed, "A duplicate closed event has no owned flow")
    }
  }

  func testPairingResultBeforeOwnedChallengeAndForeignFlowRefused() {
    let transport = FixtureTransport()
    let c = BridgeClient(transport: transport, clock: FixtureClock())
    var order: [String] = []
    c.connect { _ in }
    transport.hello()
    c.onEvent = { _ in order.append("event") }
    c.request(
      "pairing.open", args: .object(["expect": .object(["revision": .null, "runtime": .null])])
    ) { _ in order.append("open") }
    transport.success(
      2,
      .object([
        "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"), "qrText": .string("fixture"),
        "expiresAt": .number(1),
      ]))
    transport.emit(
      .object([
        "v": .number(1), "event": .string("pairing.request"),
        "flowId": .string("aaaaaaaaaaaaaaaaaaaaaa"),
        "challengeId": .string("bbbbbbbbbbbbbbbbbbbbbb"),
        "phoneFp": .string("aaaaaaaaaaaaaaaaaaaaaaaaaa"), "name": .string("Fixture"),
      ]))
    XCTAssertEqual(order, ["open", "event"])
    transport.emit(
      .object([
        "v": .number(1), "event": .string("pairing.closed"),
        "flowId": .string("cccccccccccccccccccccc"),
      ]))
    XCTAssertTrue(transport.closed)
  }
}

@MainActor final class ControllerExitTests: XCTestCase {
  func testQuittingEndsEvenAControllerTooStuckToStop() throws {
    // Stands in for a controller whose event loop is stuck: it ignores a polite stop.
    let stuck = Process()
    stuck.executableURL = URL(fileURLWithPath: "/usr/bin/perl")
    stuck.arguments = ["-e", "$SIG{TERM} = 'IGNORE'; $| = 1; print \"ok\\n\"; sleep 30"]
    let out = Pipe()
    stuck.standardOutput = out
    try stuck.run()
    _ = out.fileHandleForReading.availableData
    OwnedProcesses.track(stuck)
    OwnedProcesses.endAll(within: 0.3)
    stuck.waitUntilExit()
    XCTAssertEqual(stuck.terminationReason, .uncaughtSignal)
    XCTAssertEqual(stuck.terminationStatus, SIGKILL)
    // Nothing new starts once the app is ending, so a step starting as Quit comes can't outlive it.
    let late = Process()
    late.executableURL = URL(fileURLWithPath: "/bin/sleep")
    late.arguments = ["30"]
    XCTAssertFalse(OwnedProcesses.run(late))
    XCTAssertFalse(late.isRunning)
    OwnedProcesses.reopenForTests()
  }
}

final class ControllerDiagnosticsTests: XCTestCase {
  func testKeepsOnlyBoundedPrefixedLines() {
    var lines: [String] = []
    let diagnostics = ControllerDiagnostics { lines.append($0) }
    diagnostics.receive(Data("Shellbell controller unavailable\nshellbell-diag {\"msg\":\"servi".utf8))
    diagnostics.receive(Data("ce start failed\",\"reason\":\"ready-timeout\"}\n".utf8))
    diagnostics.receive(Data("shellbell-diag \u{7}bell\n".utf8))
    diagnostics.receive(Data(("shellbell-diag " + String(repeating: "x", count: 2000) + "\n").utf8))
    XCTAssertEqual(
      lines, ["Controller {\"msg\":\"service start failed\",\"reason\":\"ready-timeout\"}"])
    for _ in 0..<300 { diagnostics.receive(Data("shellbell-diag {}\n".utf8)) }
    XCTAssertEqual(lines.count, ControllerDiagnostics.countLimit)
  }
}
