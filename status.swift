#!/usr/bin/env swift
import AppKit
import Foundation

let args = CommandLine.arguments
let stateFile = args.count > 1 ? args[1] : ""
let lockDir = args.count > 2 ? args[2] : ""
// Bun and toggle.ts paths; the menu actions need both.
let bunPath = args.count > 3 ? args[3] : ""
let togglePath = args.count > 4 ? args[4] : ""
let environment = ProcessInfo.processInfo.environment
let idleGrace = environment["STT_STATUS_IDLE_GRACE_SECONDS"] ?? environment["MACOS_STT_STATUS_IDLE_GRACE_SECONDS"] ?? "1.5"
let idleGraceSeconds = TimeInterval(idleGrace) ?? 1.5

enum Phase {
  case recording, processing, done
}

final class StatusController: NSObject {
  private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  private var phase = Phase.done
  private var idleSince: Date?
  private var recordingSince: Date?
  private var processingSince: Date?
  /// First line of the open menu, kept so the elapsed time updates live.
  private weak var headerItem: NSMenuItem?

  override init() {
    super.init()
    NSApp.setActivationPolicy(.accessory)
    if let button = item.button {
      button.font = NSFont.monospacedSystemFont(ofSize: 16, weight: .semibold)
      button.toolTip = "STT"
      button.target = self
      button.action = #selector(clicked)
      button.sendAction(on: [.leftMouseUp, .rightMouseUp])
    }
    // Common modes keep the timer ticking while the menu is open.
    let timer = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in
      self?.refresh()
    }
    RunLoop.main.add(timer, forMode: .common)
    refresh()
  }

  private func exists(_ path: String) -> Bool {
    !path.isEmpty && FileManager.default.fileExists(atPath: path)
  }

  /// When the recording began, from state.json's startedAt (an ISO 8601 timestamp).
  private func readStartedAt() -> Date? {
    guard
      let data = FileManager.default.contents(atPath: stateFile),
      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let startedAt = json["startedAt"] as? String
    else { return nil }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.date(from: startedAt)
  }

  private func elapsed(since start: Date?) -> String {
    let seconds = max(0, Int(Date().timeIntervalSince(start ?? Date())))
    let (h, m, s) = (seconds / 3600, (seconds % 3600) / 60, seconds % 60)
    return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%d:%02d", m, s)
  }

  private func refresh() {
    let processing = exists(lockDir)
    let recording = exists(stateFile)

    if processing {
      phase = .processing
      recordingSince = nil
      if processingSince == nil { processingSince = Date() }
      let seconds = Int(Date().timeIntervalSince(processingSince!))
      set(title: "⏳ \(seconds)s", tooltip: "STT: transcribing")
      headerItem?.title = "Transcribing · \(seconds)s"
      idleSince = nil
      return
    }
    processingSince = nil

    if recording {
      phase = .recording
      if recordingSince == nil { recordingSince = readStartedAt() ?? Date() }
      let time = elapsed(since: recordingSince)
      set(title: "● \(time)", tooltip: "STT: recording", color: .systemRed)
      headerItem?.title = "Recording · \(time)"
      idleSince = nil
      return
    }
    recordingSince = nil
    phase = .done

    if idleSince == nil {
      idleSince = Date()
      set(title: "✓", tooltip: "STT: done", color: .systemGreen)
      headerItem?.title = "Done"
      return
    }

    if let idleSince, Date().timeIntervalSince(idleSince) >= idleGraceSeconds {
      NSStatusBar.system.removeStatusItem(item)
      NSApp.terminate(nil)
    }
  }

  /// Left click opens the menu; right click (or control-click) finishes a recording directly.
  @objc private func clicked() {
    let event = NSApp.currentEvent
    let secondary = event?.type == .rightMouseUp || event?.modifierFlags.contains(.control) == true
    if secondary && phase == .recording {
      runToggle(["--stop", "--raw"])
      return
    }
    item.menu = buildMenu()
    item.button?.performClick(nil)  // blocks while the menu is open
    item.menu = nil
    headerItem = nil
  }

  private func buildMenu() -> NSMenu {
    let menu = NSMenu()
    menu.autoenablesItems = false
    let header = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    header.isEnabled = false
    menu.addItem(header)
    headerItem = header
    refresh()

    guard phase == .recording else { return menu }
    let canRun = !bunPath.isEmpty && !togglePath.isEmpty
    menu.addItem(.separator())
    menu.addItem(action("Finish", #selector(finish), enabled: canRun))
    menu.addItem(action("Finish with AI cleanup", #selector(finishWithAI), enabled: canRun))
    menu.addItem(.separator())
    menu.addItem(action("Discard recording", #selector(discard), enabled: canRun))
    return menu
  }

  private func action(_ title: String, _ selector: Selector, enabled: Bool) -> NSMenuItem {
    let menuItem = NSMenuItem(title: title, action: selector, keyEquivalent: "")
    menuItem.target = self
    menuItem.isEnabled = enabled
    return menuItem
  }

  @objc private func finish() { runToggle(["--stop", "--raw"]) }
  @objc private func finishWithAI() { runToggle(["--stop", "--clean"]) }
  @objc private func discard() { runToggle(["--cancel"]) }

  /// Runs toggle.ts like the hotkey does. This helper never becomes the active
  /// app, so the paste still lands in the app that had focus.
  private func runToggle(_ flags: [String]) {
    guard !bunPath.isEmpty, !togglePath.isEmpty else { return }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: bunPath)
    process.arguments = [togglePath] + flags
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    do {
      try process.run()
    } catch {
      NSSound.beep()
    }
  }

  private func set(title: String, tooltip: String, color: NSColor? = nil) {
    guard let button = item.button else { return }
    button.toolTip = tooltip

    // Menu bar text glyphs sit a little high compared to template icons.
    // Lower the baseline so the status dot/check/hourglass is optically centered.
    let attributes: [NSAttributedString.Key: Any] = [
      .font: NSFont.monospacedSystemFont(ofSize: 13, weight: color == nil ? .semibold : .bold),
      .baselineOffset: -1,
      .foregroundColor: color ?? NSColor.labelColor,
    ]
    button.attributedTitle = NSAttributedString(string: title, attributes: attributes)
  }
}

let app = NSApplication.shared
let controller = StatusController()
withExtendedLifetime(controller) {
  app.run()
}
