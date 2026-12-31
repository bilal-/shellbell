import CoreImage.CIFilterBuiltins
import ShellbellCore
import SwiftUI

struct PairingView: View {
  @ObservedObject var model: ControllerModel
  let done: () -> Void
  /// The pasteboard's count after this view put a code on it, while that code may still be there.
  @State private var copiedAt: Int?
  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Button(action: done) { Label("Devices", systemImage: "chevron.left") }
        Spacer()
      }.padding(.horizontal, 28).padding(.top, 24)
      ScrollView {
        VStack(spacing: 12) {
          ShellbellMark(size: 40)
          Text("Connect to Shellbell").font(.system(size: 24, weight: .semibold))
          Text("Open Shellbell on your phone and scan this code.")
            .foregroundStyle(.secondary).multilineTextAlignment(.center)
          Group {
            if let text = model.pairing["qrText"].string, let image = qr(text) {
              Image(nsImage: image).interpolation(.none).resizable()
                .frame(width: 224, height: 224).padding(16).background(.white)
                .accessibilityLabel("Shellbell pairing QR code")
            } else {
              VStack(spacing: 12) {
                Image(systemName: "qrcode").font(.system(size: 60)).foregroundStyle(.secondary)
                Text(model.busy ? "Preparing your code…" : "Generate a code to connect your phone.")
                  .multilineTextAlignment(.center)
                Button("Generate New Code") { model.openPairing() }
                  .disabled(!model.serviceAvailable || model.pairingOwned)
              }.frame(width: 256, height: 256)
            }
          }.frame(width: 256, height: 256)
          Text(
            model.pairing["expiresAt"].number.map {
              "Code expires at \(Date(timeIntervalSince1970: $0 / 1000).formatted(date: .omitted, time: .shortened))"
            } ?? " "
          ).font(.caption).foregroundStyle(.secondary).frame(height: 18)
          // For a phone that can't scan: the same code as text, to paste in the app.
          if let text = model.pairing["qrText"].string, model.consent == .null {
            Button(copiedAt == nil ? "Copy Code" : "Copied") { copy(text) }
              .help("For a phone that can’t scan the code")
            Text("No camera? Copy the code, then choose Paste code instead in the phone app.")
              .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
          }
          if model.consent != .null {
          let shown = model.consent
            VStack(spacing: 10) {
              Text("Allow \(shown["name"].string ?? "this phone")?").font(.headline)
              Text(formatFingerprint(shown["phoneFp"].string ?? ""))
                .font(.system(.body, design: .monospaced)).textSelection(.enabled)
                .accessibilityLabel("Phone fingerprint")
              Text("Allow only if your phone shows the same fingerprint.")
                .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
              HStack {
                Button("Decline") { model.confirmPairing(accept: false, challengeId: shown["challengeId"].string ?? "") }
                Button("Allow Device") { model.confirmPairing(accept: true, challengeId: shown["challengeId"].string ?? "") }.buttonStyle(
                  .borderedProminent)
              }.disabled(!model.canAnswerPairing)
            }
          } else {
            Label("Your terminal connection is end-to-end encrypted.", systemImage: "lock.shield")
              .font(.caption).foregroundStyle(.secondary)
          }
        }.frame(maxWidth: .infinity).padding(.horizontal, 28).padding(.vertical, 16)
      }
    }
    // A code that is replaced, used or left behind is taken back off the pasteboard.
    .onChange(of: model.pairing["qrText"].string) { _ in forgetCopy() }
    .onDisappear { forgetCopy() }
  }
  private func copy(_ text: String) {
    let board = NSPasteboard.general
    // The count from this write itself: one read afterwards could be another app's newer copy.
    let count = board.clearContents()
    copiedAt = board.setString(text, forType: .string) && board.changeCount == count ? count : nil
  }
  /// Clears the pasteboard only while it still holds what this view put there.
  private func forgetCopy() {
    if let at = copiedAt, NSPasteboard.general.changeCount == at { NSPasteboard.general.clearContents() }
    copiedAt = nil
  }
  private func qr(_ text: String) -> NSImage? {
    let filter = CIFilter.qrCodeGenerator()
    filter.message = Data(text.utf8)
    // One pixel per module would rely on the view not smoothing it; draw it large instead.
    guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 12, y: 12)),
      let cg = CIContext().createCGImage(output, from: output.extent)
    else { return nil }
    return NSImage(
      cgImage: cg, size: NSSize(width: output.extent.width, height: output.extent.height))
  }
}
