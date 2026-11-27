import ApplicationServices
import CoreGraphics
import Foundation

// Synthesize Cmd+V via CGEvent on the active session tap instead of spawning
// osascript/System Events. Exits with code 2 if Accessibility or synthetic
// event posting permission is missing so the caller can fall back.
guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else {
  fputs("stt-paste: Accessibility or PostEvent permission not granted\n", stderr)
  exit(2)
}

// Use a private event source so stale hardware modifiers (such as Option from
// pressing Alt+F9) cannot bleed into the synthesized Cmd+V shortcut.
guard let source = CGEventSource(stateID: .privateState),
      let cmdDown = CGEvent(keyboardEventSource: source, virtualKey: 0x37, keyDown: true),
      let vDown = CGEvent(keyboardEventSource: source, virtualKey: 0x09, keyDown: true),
      let vUp = CGEvent(keyboardEventSource: source, virtualKey: 0x09, keyDown: false),
      let cmdUp = CGEvent(keyboardEventSource: source, virtualKey: 0x37, keyDown: false)
else {
  fputs("stt-paste: failed to construct CGEvent\n", stderr)
  exit(1)
}

cmdDown.flags = .maskCommand
vDown.flags = .maskCommand
vUp.flags = .maskCommand
cmdUp.flags = []

cmdDown.post(tap: .cgSessionEventTap)
usleep(8_000)
vDown.post(tap: .cgSessionEventTap)
usleep(8_000)
vUp.post(tap: .cgSessionEventTap)
usleep(8_000)
cmdUp.post(tap: .cgSessionEventTap)
usleep(12_000)
