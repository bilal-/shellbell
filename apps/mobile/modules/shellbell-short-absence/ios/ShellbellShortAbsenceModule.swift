import ExpoModulesCore
import UIKit

/// Keeps the app running for a short while after it leaves the screen. iOS otherwise suspends it
/// within seconds, and a look at another app can cost a whole new connection.
public final class ShellbellShortAbsenceModule: Module {
  private let absence = ShortAbsence()

  public func definition() -> ModuleDefinition {
    Name("ShellbellShortAbsence")

    Function("begin") { (ms: Double) in
      let absence = self.absence
      DispatchQueue.main.async { absence.begin(seconds: ms / 1000) }
    }
    Function("end") {
      let absence = self.absence
      DispatchQueue.main.async { absence.end() }
    }
    OnDestroy {
      let absence = self.absence
      DispatchQueue.main.async { absence.end() }
    }
  }
}

/// One absence at a time, on the main thread only. iOS decides how long it lasts, about half a
/// minute, and ends the app if a task outlives that, so its own warning ends the task too.
private final class ShortAbsence {
  private var task = UIBackgroundTaskIdentifier.invalid
  private var expire: DispatchWorkItem?

  func begin(seconds: TimeInterval) {
    end()
    task = UIApplication.shared.beginBackgroundTask(withName: "Short absence") { [weak self] in
      self?.end()
    }
    guard task != .invalid else { return }
    let work = DispatchWorkItem { [weak self] in self?.end() }
    expire = work
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
  }

  func end() {
    expire?.cancel()
    expire = nil
    guard task != .invalid else { return }
    UIApplication.shared.endBackgroundTask(task)
    task = .invalid
  }
}
