import Darwin
import Foundation
import os

/// Why the controller connection ended. Command names and failure codes only, never content.
let bridgeLog = Logger(subsystem: "sh.bilal.shellbell.host", category: "controller")

@MainActor public protocol BridgeTransport: AnyObject {
  var onData: ((Data) -> Void)? { get set }
  var onEnd: (() -> Void)? { get set }
  func write(_ data: Data) throws
  func close()
}

@MainActor public protocol BridgeScheduling {
  func after(_ seconds: TimeInterval, _ action: @escaping @MainActor () -> Void) -> () -> Void
}

@MainActor public protocol ControllerConnection: AnyObject {
  var onEvent: ((JSONValue) -> Void)? { get set }
  var onClosed: (() -> Void)? { get set }
  var isReady: Bool { get }
  func connect(_ completion: @escaping (Result<JSONValue, BridgeFailure>) -> Void)
  func request(
    _ command: String, args: JSONValue?,
    completion: @escaping (Result<JSONValue, BridgeFailure>) -> Void)
  func close()
}

@MainActor public final class BridgeClient: ControllerConnection {
  public var onEvent: ((JSONValue) -> Void)?
  public var onClosed: (() -> Void)?
  public private(set) var isReady = false
  private let transport: any BridgeTransport
  private let clock: any BridgeScheduling
  private var framer = LineFramer()
  private var nextID: UInt64 = 1
  private var ended = false
  private var flowID: String?
  private var challenge: String?
  private struct Pending {
    let id: UInt64
    let command: String
    let mutation: Bool
    let challengeID: String?
    let completion: (Result<JSONValue, BridgeFailure>) -> Void
  }
  private var pending: Pending?
  private var cancelDeadline: (() -> Void)?
  public init(transport: any BridgeTransport, clock: any BridgeScheduling) {
    self.transport = transport
    self.clock = clock
    transport.onData = { [weak self] in self?.receive($0) }
    transport.onEnd = { [weak self] in self?.terminate(.unavailable) }
  }
  public func connect(_ completion: @escaping (Result<JSONValue, BridgeFailure>) -> Void) {
    guard !ended, nextID == 1 else {
      completion(.failure(.unavailable))
      return
    }
    request("hello", completion: completion)
  }
  public func request(
    _ command: String, args: JSONValue? = nil,
    completion: @escaping (Result<JSONValue, BridgeFailure>) -> Void
  ) {
    guard !ended else {
      completion(.failure(.unavailable))
      return
    }
    guard pending == nil else {
      completion(.failure(.busy))
      return
    }
    guard isReady || (command == "hello" && nextID == 1) else {
      completion(.failure(.handshakeRequired))
      return
    }
    guard nextID <= Wire.maxID, !(isReady && command == "hello") else {
      terminate(.badRequest)
      completion(.failure(.badRequest))
      return
    }
    var fields: [String: JSONValue] = [
      "v": .number(1), "id": .number(Double(nextID)), "cmd": .string(command),
    ]
    if let args { fields["args"] = args }
    let value = JSONValue.object(fields)
    guard Wire.valid(value, kind: "request"), let encoded = try? JSONEncoder().encode(value),
      encoded.count <= LineFramer.lineLimit
    else {
      completion(.failure(.badRequest))
      return
    }
    pending = Pending(
      id: nextID, command: command, mutation: args != nil,
      challengeID: args?["challengeId"].string, completion: completion)
    nextID += 1
    // The controller answers its own deadline first (5 seconds for a read, which fails only
    // that request; 60 for a change). Waiting longer lets that answer arrive; this one means the
    // controller itself stopped.
    cancelDeadline = clock.after(args != nil ? 70 : command == "hello" ? 5 : 10) { [weak self] in
      self?.terminate(.timeout)
    }
    do { try transport.write(encoded + Data([10])) } catch { terminate(.unavailable) }
  }
  public func close() { terminate(.unavailable) }
  private func terminate(_ reason: BridgeFailure) {
    guard !ended else { return }
    bridgeLog.notice(
      "Controller connection closed: \(reason.rawValue, privacy: .public) during \(self.pending?.command ?? "none", privacy: .public)"
    )
    ended = true
    isReady = false
    flowID = nil
    challenge = nil
    cancelDeadline?()
    cancelDeadline = nil
    let request = pending
    pending = nil
    transport.onData = nil
    transport.onEnd = nil
    transport.close()
    request?.completion(.failure(request?.mutation == true ? .deliveryUnknown : reason))
    onClosed?()
  }
  private func receive(_ bytes: Data) {
    guard !ended else { return }
    do {
      for line in try framer.append(bytes) {
        guard !ended else { return }
        let value = try Wire.parse(line)
        if value.object?["event"] != nil {
          guard isReady, Wire.valid(value, kind: "event"), let flowID,
            value["flowId"].string == flowID
          else { throw BridgeFailure.badRequest }
          if value["event"] == .string("pairing.request") {
            let replacement = value["challengeId"].string
            guard replacement != challenge else { throw BridgeFailure.badRequest }
            challenge = replacement
          } else {
            self.flowID = nil
            challenge = nil
          }
          onEvent?(value)
          continue
        }
        guard let request = pending, value["id"] == .number(Double(request.id)) else {
          throw BridgeFailure.badRequest
        }
        guard Wire.valid(value, kind: "response", command: request.command) else {
          // A read answer the app doesn't understand changes nothing: fail only that read.
          // Closing would also end remote access, whose service lives with this connection.
          guard !request.mutation, request.command != "hello" else { throw BridgeFailure.badRequest }
          bridgeLog.error("Unexpected answer to \(request.command, privacy: .public)")
          cancelDeadline?()
          cancelDeadline = nil
          pending = nil
          request.completion(.failure(.badRequest))
          continue
        }
        cancelDeadline?()
        cancelDeadline = nil
        pending = nil
        if value["ok"] == .bool(true) {
          if request.command == "hello" { isReady = true }
          if request.command == "pairing.open" {
            flowID = value["data"]["flowId"].string
            challenge = nil
          }
          if request.command == "pairing.confirm", challenge == request.challengeID {
            challenge = nil
          }
          if request.command == "pairing.close" {
            // The matching closed event may follow this response in a later read.
            // It releases flow ownership, just as in the agent bridge.
            challenge = nil
          }
          request.completion(.success(value["data"]))
        } else {
          let error = BridgeFailure(rawValue: value["error"]["code"].string!)!
          request.completion(.failure(error))
          // A read the controller gave up on changed nothing; it has said so and carries on.
          if [.deliveryUnknown, .handshakeRequired, .unsupportedVersion].contains(error)
            || (error == .timeout && (request.mutation || request.command == "hello"))
          {
            terminate(error)
          }
        }
      }
    } catch { terminate(.badRequest) }
  }
}

@MainActor public final class DispatchBridgeClock: BridgeScheduling {
  public init() {}
  public func after(_ seconds: TimeInterval, _ action: @escaping @MainActor () -> Void) -> () ->
    Void
  {
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + seconds)
    timer.setEventHandler { MainActor.assumeIsolated { action() } }
    timer.resume()
    return { timer.cancel() }
  }
}

/// Main-queue nonblocking descriptors preserve callback order without spawning a task per byte/event.
/// The OS pipe and one bounded write buffer provide backpressure; stderr is deliberately discarded.
@MainActor public final class ProcessBridgeTransport: BridgeTransport {
  public var onData: ((Data) -> Void)?
  public var onEnd: (() -> Void)?
  private let process: Process
  private let input: Pipe
  private let output: Pipe
  private var reader: (any DispatchSourceRead)?
  private var writer: (any DispatchSourceWrite)?
  private var queued = Data()
  private var closed = false
  public init(plan: LaunchPlan) throws {
    process = Process()
    input = Pipe()
    output = Pipe()
    process.executableURL = URL(fileURLWithPath: plan.executable)
    process.arguments = plan.arguments
    process.environment = plan.environment
    process.currentDirectoryURL = URL(fileURLWithPath: plan.home)
    process.standardInput = input
    process.standardOutput = output
    let errors = Pipe()
    process.standardError = errors
    process.terminationHandler = { ended in
      let how = ended.terminationReason == .uncaughtSignal ? "signal" : "status"
      bridgeLog.notice(
        "Controller exited with \(how, privacy: .public) \(ended.terminationStatus, privacy: .public)")
    }
    guard OwnedProcesses.run(process) else { throw BridgeFailure.unavailable }
    input.fileHandleForReading.closeFile()
    output.fileHandleForWriting.closeFile()
    errors.fileHandleForWriting.closeFile()
    ControllerDiagnostics.forward(errors.fileHandleForReading)
    let readFD = output.fileHandleForReading.fileDescriptor
    let writeFD = input.fileHandleForWriting.fileDescriptor
    _ = fcntl(readFD, F_SETFL, O_NONBLOCK)
    _ = fcntl(writeFD, F_SETFL, O_NONBLOCK)
    _ = fcntl(writeFD, F_SETNOSIGPIPE, 1)
    let source = DispatchSource.makeReadSource(fileDescriptor: readFD, queue: .main)
    source.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.readAvailable() } }
    source.setCancelHandler { [handle = output.fileHandleForReading] in try? handle.close() }
    reader = source
    source.resume()
  }
  public func write(_ data: Data) throws {
    guard !closed, queued.isEmpty, data.count <= LineFramer.queueLimit else {
      throw BridgeFailure.busy
    }
    queued = data
    flush()
    if closed { throw BridgeFailure.unavailable }
  }
  private func flush() {
    guard !closed else { return }
    while !queued.isEmpty {
      let n = queued.withUnsafeBytes {
        Darwin.write(input.fileHandleForWriting.fileDescriptor, $0.baseAddress, $0.count)
      }
      if n > 0 {
        queued.removeFirst(n)
      } else if n < 0 && errno == EINTR {
        continue
      } else if n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) {
        break
      } else {
        end()
        return
      }
    }
    if queued.isEmpty {
      writer?.cancel()
      writer = nil
    } else if writer == nil {
      let source = DispatchSource.makeWriteSource(
        fileDescriptor: input.fileHandleForWriting.fileDescriptor, queue: .main)
      source.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.flush() } }
      writer = source
      source.resume()
    }
  }
  private func readAvailable() {
    guard !closed else { return }
    var bytes = [UInt8](repeating: 0, count: 16_384)
    for _ in 0..<16 {
      let count = Darwin.read(output.fileHandleForReading.fileDescriptor, &bytes, bytes.count)
      if count > 0 {
        onData?(Data(bytes.prefix(count)))
        if closed { return }
      } else if count < 0 && errno == EINTR {
        continue
      } else if count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) {
        return
      } else {
        end()
        return
      }
    }
  }
  private func end() {
    let callback = onEnd
    close()
    callback?()
  }
  public func close() {
    guard !closed else { return }
    closed = true
    reader?.cancel()
    reader = nil
    writer?.cancel()
    writer = nil
    queued.removeAll()
    try? input.fileHandleForWriting.close()
    // EOF releases this coordinator's control client. It never owns the background service PID.
    if process.isRunning { process.terminate() }
  }
}

/// Processes this app started that must not outlive it: controllers, and an install's download
/// and copy steps. Not the swap that replaces the app, which must.
public enum OwnedProcesses {
  nonisolated(unsafe) private static var started: [Process] = []
  nonisolated(unsafe) private static var ending = false
  private static let guardLock = NSLock()

  /// Starts `process` and records it, as one step that quitting can't come between. Once the app
  /// is ending nothing new starts. Returns whether it is running.
  static func run(_ process: Process) -> Bool {
    guardLock.withLock {
      guard !ending, (try? process.run()) != nil else { return false }
      started.removeAll { !$0.isRunning }
      started.append(process)
      return true
    }
  }
  /// Tests end everything more than once in one process.
  static func reopenForTests() { guardLock.withLock { ending = false } }
  static func track(_ process: Process) {
    guardLock.withLock {
      started.removeAll { !$0.isRunning }
      started.append(process)
    }
  }

  /// The app is exiting: asks each to stop, then forces any still running after `seconds`, so
  /// even a controller too stuck to notice the app leaving ends. Remote access runs only while a
  /// controller of this app does, so ending them ends it.
  public static func endAll(within seconds: TimeInterval = 3) {
    let running = guardLock.withLock {
      ending = true
      defer { started.removeAll() }
      return started.filter(\.isRunning)
    }
    for process in running { process.terminate() }
    let deadline = Date().addingTimeInterval(seconds)
    while running.contains(where: \.isRunning) && Date() < deadline { usleep(50_000) }
    for process in running where process.isRunning { kill(process.processIdentifier, SIGKILL) }
  }
}

/// Copies the controller's start diagnostics into the unified log, so a failed start of remote
/// access says why next to the app's own lines. Only lines with the diagnostic prefix are kept:
/// they carry codes, stages and durations, never content or paths. Everything else on the
/// controller's stderr is still discarded. Bounded per controller.
final class ControllerDiagnostics: @unchecked Sendable {
  static let prefix = "shellbell-diag "
  static let lineLimit = 1024
  static let countLimit = 200
  private var pending = Data()
  private var logged = 0
  private let log: (String) -> Void

  init(log: @escaping (String) -> Void) { self.log = log }

  /// Reads until end of file on the handle's own queue; the handler runs one call at a time.
  static func forward(_ handle: FileHandle) {
    let diagnostics = ControllerDiagnostics { line in
      bridgeLog.notice("\(line, privacy: .public)")
    }
    handle.readabilityHandler = { handle in
      let data = handle.availableData
      if data.isEmpty {
        handle.readabilityHandler = nil
        try? handle.close()
        return
      }
      diagnostics.receive(data)
    }
  }

  func receive(_ data: Data) {
    pending.append(data)
    while let newline = pending.firstIndex(of: 10) {
      let line = pending[pending.startIndex..<newline]
      pending.removeSubrange(pending.startIndex...newline)
      accept(line)
    }
    // A line longer than the limit is dropped, not split.
    if pending.count > Self.lineLimit { pending.removeAll() }
  }

  private func accept(_ bytes: Data) {
    guard logged < Self.countLimit, bytes.count <= Self.lineLimit,
      let line = String(data: bytes, encoding: .utf8), line.hasPrefix(Self.prefix),
      line.unicodeScalars.allSatisfy({ $0.value >= 32 && $0.value != 127 })
    else { return }
    logged += 1
    log("Controller " + line.dropFirst(Self.prefix.count))
  }
}
