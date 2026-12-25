import Foundation
import ExpoModulesCore
import GameController

public class ShellbellTerminalInputModule: Module {
    private var observers: [NSObjectProtocol] = []
    /// Read when Return goes down: Shift is often up again before the app hears of the Return.
    private var shiftedReturn = false
    private var returnIsDown = false
    private var returnUpAt = -Double.infinity

    /// Only for a Return still held, or just let go: the Send key on the screen has no Shift.
    private var returnHadShift: Bool {
        shiftedReturn && (returnIsDown || ProcessInfo.processInfo.systemUptime - returnUpAt < 1)
    }

    private func watchReturn() {
        shiftedReturn = false
        returnIsDown = false
        GCKeyboard.coalesced?.keyboardInput?.keyChangedHandler = { [weak self] input, _, key, pressed in
            guard let self, key == .returnOrEnter || key == .keypadEnter else { return }
            self.returnIsDown = pressed
            guard pressed else {
                self.returnUpAt = ProcessInfo.processInfo.systemUptime
                return
            }
            self.shiftedReturn = [GCKeyCode.leftShift, .rightShift].contains {
                input.button(forKeyCode: $0)?.isPressed == true
            }
        }
    }

    private func stop() {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
    }

    public func definition() -> ModuleDefinition {
        Name("ShellbellTerminalInput")
        Events("keyboardChanged")
        AsyncFunction("isKeyboardAttached") { GCKeyboard.coalesced != nil }.runOnQueue(.main)
        Function("returnHadShift") { self.returnHadShift }
        // The terminal page's font, read from the copy the app already ships for its own text, so
        // the page needn't embed a second one.
        AsyncFunction("terminalFont") { () -> String? in
            guard let url = Bundle.main.url(forResource: "JetBrainsMonoNerdFont-Regular", withExtension: "ttf"),
                  let data = try? Data(contentsOf: url) else { return nil }
            return data.base64EncodedString()
        }
        OnStartObserving {
            self.stop()
            for name in [Notification.Name.GCKeyboardDidConnect, Notification.Name.GCKeyboardDidDisconnect] {
                self.observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                    self?.watchReturn()
                    self?.sendEvent("keyboardChanged", ["attached": GCKeyboard.coalesced != nil])
                })
            }
            DispatchQueue.main.async { self.watchReturn() }
            self.sendEvent("keyboardChanged", ["attached": GCKeyboard.coalesced != nil])
        }
        OnStopObserving { self.stop() }
        OnDestroy { self.stop() }
    }
}
