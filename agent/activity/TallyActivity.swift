// TallyActivity records what is in front of the Mac as raw facts, every 2 seconds
// and whenever the foreground app changes, and appends them to a local JSONL spool.
// It never records which keys were typed and never reads the value of a text field.
// Missing permissions show as null, never as zero.

import AppKit
import ApplicationServices
import CoreAudio
import Foundation

/// Everything the Mac reported for one sample, before the privacy rules run.
struct Observation: Codable {
  var ts: String
  var appBundleId: String?
  var appName: String?
  var windowTitle: String?
  var focusedRole: String?
  var browserUrl: String?
  var keyIdleSec: Double
  var mouseIdleSec: Double
  var scrollIdleSec: Double
  var audioPlaying: Bool
  /// nil unless a listen-only event tap covered the whole interval since the last sample.
  var counts: InputCounts?
}

struct InputCounts: Codable {
  var keys = 0
  var backspaces = 0
  var clicks = 0
  var scrolls = 0
}

/// One spool line, schemaVersion 1. Every key is always written, and unknown is null.
struct SpoolLine: Encodable {
  let ts: String
  let appBundleId: String?
  let appName: String?
  let windowTitle: String?
  let focusedRole: String?
  let browserUrl: String?
  let keyIdleSec: Double
  let mouseIdleSec: Double
  let scrollIdleSec: Double
  let audioPlaying: Bool
  let keysCount: Int?
  let backspacesCount: Int?
  let clicksCount: Int?
  let scrollsCount: Int?
  let redacted: Bool

  enum Keys: String, CodingKey {
    case schemaVersion, ts, appBundleId, appName, windowTitle, focusedRole, browserUrl
    case keyIdleSec, mouseIdleSec, scrollIdleSec, audioPlaying
    case keysCount, backspacesCount, clicksCount, scrollsCount, redacted
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: Keys.self)
    try c.encode(1, forKey: .schemaVersion)
    try c.encode(ts, forKey: .ts)
    try c.encode(appBundleId, forKey: .appBundleId)
    try c.encode(appName, forKey: .appName)
    try c.encode(windowTitle, forKey: .windowTitle)
    try c.encode(focusedRole, forKey: .focusedRole)
    try c.encode(browserUrl, forKey: .browserUrl)
    try c.encode(keyIdleSec, forKey: .keyIdleSec)
    try c.encode(mouseIdleSec, forKey: .mouseIdleSec)
    try c.encode(scrollIdleSec, forKey: .scrollIdleSec)
    try c.encode(audioPlaying, forKey: .audioPlaying)
    try c.encode(keysCount, forKey: .keysCount)
    try c.encode(backspacesCount, forKey: .backspacesCount)
    try c.encode(clicksCount, forKey: .clicksCount)
    try c.encode(scrollsCount, forKey: .scrollsCount)
    try c.encode(redacted, forKey: .redacted)
  }
}

let secretApps: Set<String> = [
  "com.1password.1password", "com.agilebits.onepassword7", "com.agilebits.onepassword-osx",
  "com.apple.keychainaccess", "com.apple.Passwords", "com.bitwarden.desktop",
]
let browserApps: Set<String> = ["at.studio.AsideBrowser", "com.ardia.browser", "com.google.Chrome", "com.apple.Safari"]

/// The privacy rules. A secret app, a private window or a password field drops the
/// window title and URL and marks the line redacted.
func spoolLine(_ o: Observation) -> SpoolLine {
  let title = o.windowTitle?.lowercased() ?? ""
  let redacted = o.focusedRole == "AXSecureTextField"
    || title.contains("incognito") || title.contains("private browsing")
    || secretApps.contains(o.appBundleId ?? "")
  let tenths = { (seconds: Double) in (max(0, seconds) * 10).rounded() / 10 }
  return SpoolLine(
    ts: o.ts, appBundleId: o.appBundleId, appName: o.appName,
    windowTitle: redacted ? nil : o.windowTitle, focusedRole: o.focusedRole,
    browserUrl: redacted ? nil : o.browserUrl,
    keyIdleSec: tenths(o.keyIdleSec), mouseIdleSec: tenths(o.mouseIdleSec), scrollIdleSec: tenths(o.scrollIdleSec),
    audioPlaying: o.audioPlaying,
    keysCount: o.counts?.keys, backspacesCount: o.counts?.backspaces,
    clicksCount: o.counts?.clicks, scrollsCount: o.counts?.scrolls,
    redacted: redacted)
}

let encoder: JSONEncoder = {
  let encoder = JSONEncoder()
  encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
  return encoder
}()

// MARK: Reading the Mac

func axAttribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func axString(_ element: AXUIElement, _ name: String) -> String? {
  guard let value = axAttribute(element, name) else { return nil }
  if CFGetTypeID(value) == CFStringGetTypeID() { return value as? String }
  if CFGetTypeID(value) == CFURLGetTypeID() { return (value as! URL).absoluteString }
  return nil
}

func axElement(_ element: AXUIElement, _ name: String) -> AXUIElement? {
  guard let value = axAttribute(element, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
  return (value as! AXUIElement)
}

/// The URL of the page holding keyboard focus, found by walking up to its web area.
func webAreaUrl(from focused: AXUIElement) -> String? {
  var element: AXUIElement? = focused
  for _ in 0..<30 {
    guard let current = element else { return nil }
    if axString(current, kAXRoleAttribute) == "AXWebArea" { return axString(current, kAXURLAttribute) }
    element = axElement(current, kAXParentAttribute)
  }
  return nil
}

func secondsIdle(_ types: [CGEventType]) -> Double {
  types.map { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) }.min() ?? 0
}

func defaultOutputRunning() -> Bool {
  var address = AudioObjectPropertyAddress(
    mSelector: kAudioHardwarePropertyDefaultOutputDevice,
    mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var device = AudioObjectID(0)
  var size = UInt32(MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr else { return false }
  address.mSelector = kAudioDevicePropertyDeviceIsRunningSomewhere
  var running: UInt32 = 0
  size = UInt32(MemoryLayout<UInt32>.size)
  guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &running) == noErr else { return false }
  return running != 0
}

// MARK: Input counts

// The tap callback is a C function pointer, so its state lives in globals on the main run loop.
var tapPort: CFMachPort?
var tapCounts = InputCounts()
var tapListeningSince: Date?

let tapCallback: CGEventTapCallBack = { _, type, event, _ in
  switch type {
  case .keyDown:
    tapCounts.keys += 1
    if event.getIntegerValueField(.keyboardEventKeycode) == 51 { tapCounts.backspaces += 1 }
  case .leftMouseDown, .rightMouseDown, .otherMouseDown:
    tapCounts.clicks += 1
  case .scrollWheel:
    tapCounts.scrolls += 1
  case .tapDisabledByTimeout, .tapDisabledByUserInput:
    if let port = tapPort { CGEvent.tapEnable(tap: port, enable: true) }
    tapListeningSince = Date()
  default:
    break
  }
  return Unmanaged.passUnretained(event)
}

/// Starts the listen-only tap once Input Monitoring is granted. Never called without it,
/// because creating a tap without the grant can prompt.
func startTapIfAllowed() {
  guard tapPort == nil, CGPreflightListenEventAccess() else { return }
  let types: [CGEventType] = [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel]
  let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
  guard let port = CGEvent.tapCreate(
    tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly,
    eventsOfInterest: mask, callback: tapCallback, userInfo: nil) else { return }
  CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, port, 0), .commonModes)
  tapPort = port
  tapListeningSince = Date()
}

// MARK: Collector

final class Collector {
  let spoolDir: URL
  let statusUrl: URL
  private var buffer: [(day: String, data: Data)] = []
  private var lastSampleAt: Date?
  private var lastStatus: (ax: Bool, input: Bool)?
  private(set) var lastLine = Data()
  private let isoFormatter: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()
  private let dayFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter
  }()

  init(root: URL) {
    spoolDir = root.appendingPathComponent("activity-spool")
    statusUrl = root.appendingPathComponent("activity-collector-status.json")
  }

  func sample() {
    var now = Date()
    // ts is unique per line so it can key a table: an app switch right after a tick moves 1 ms on.
    if let last = lastSampleAt, now.timeIntervalSince(last) < 0.001 { now = last.addingTimeInterval(0.001) }
    let axTrusted = AXIsProcessTrusted()
    let inputTrusted = CGPreflightListenEventAccess()
    writeStatusIfChanged(ax: axTrusted, input: inputTrusted, at: now)

    let app = NSWorkspace.shared.frontmostApplication
    var observation = Observation(
      ts: isoFormatter.string(from: now),
      appBundleId: app?.bundleIdentifier, appName: app?.localizedName,
      keyIdleSec: secondsIdle([.keyDown]),
      mouseIdleSec: secondsIdle([.mouseMoved, .leftMouseDown, .rightMouseDown, .leftMouseDragged]),
      scrollIdleSec: secondsIdle([.scrollWheel]),
      audioPlaying: defaultOutputRunning())
    if axTrusted, let pid = app?.processIdentifier {
      let element = AXUIElementCreateApplication(pid)
      let window = axElement(element, kAXFocusedWindowAttribute)
      let focused = axElement(element, kAXFocusedUIElementAttribute)
      observation.windowTitle = window.flatMap { axString($0, kAXTitleAttribute) }
      observation.focusedRole = focused.flatMap { axString($0, kAXRoleAttribute) }
      if browserApps.contains(app?.bundleIdentifier ?? ""), observation.focusedRole != "AXSecureTextField" {
        observation.browserUrl = window.flatMap { axString($0, kAXDocumentAttribute) } ?? focused.flatMap(webAreaUrl)
      }
    }
    if inputTrusted, let port = tapPort, CGEvent.tapIsEnabled(tap: port),
       let since = tapListeningSince, let last = lastSampleAt, since <= last {
      observation.counts = tapCounts
    }
    tapCounts = InputCounts()
    lastSampleAt = now

    guard let data = try? encoder.encode(spoolLine(observation)) else { return }
    lastLine = data
    buffer.append((dayFormatter.string(from: now), data + Data("\n".utf8)))
  }

  func flush() {
    guard !buffer.isEmpty else { return }
    try? FileManager.default.createDirectory(at: spoolDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    var unwritten: [(day: String, data: Data)] = []
    for day in Set(buffer.map(\.day)).sorted() {
      let lines = buffer.filter { $0.day == day }
      let url = spoolDir.appendingPathComponent("\(day).jsonl")
      if !FileManager.default.fileExists(atPath: url.path) {
        FileManager.default.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600])
      }
      do {
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: lines.reduce(Data()) { $0 + $1.data })
      } catch {
        FileHandle.standardError.write(Data("TallyActivity: cannot write \(url.path): \(error)\n".utf8))
        unwritten += lines
      }
    }
    buffer = Array(unwritten.suffix(3600))
  }

  private func writeStatusIfChanged(ax: Bool, input: Bool, at now: Date) {
    guard lastStatus?.ax != ax || lastStatus?.input != input else { return }
    lastStatus = (ax, input)
    let status: [String: Any] = ["updatedAt": isoFormatter.string(from: now), "axTrusted": ax, "inputListenTrusted": input]
    try? FileManager.default.createDirectory(at: statusUrl.deletingLastPathComponent(), withIntermediateDirectories: true)
    try? JSONSerialization.data(withJSONObject: status, options: [.sortedKeys]).write(to: statusUrl, options: .atomic)
  }
}

// MARK: Main

let arguments = CommandLine.arguments
let environment = ProcessInfo.processInfo.environment

// Test hook: runs one synthetic observation through the privacy rules and prints the line.
if arguments.contains("--render-observation") {
  do {
    let observation = try JSONDecoder().decode(Observation.self, from: FileHandle.standardInput.readDataToEndOfFile())
    print(String(decoding: try encoder.encode(spoolLine(observation)), as: UTF8.self))
    exit(0)
  } catch {
    FileHandle.standardError.write(Data("invalid observation: \(error)\n".utf8))
    exit(1)
  }
}

let root = environment["TALLY_ACTIVITY_DIR"].map { URL(fileURLWithPath: $0) }
  ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Tally")
let collector = Collector(root: root)
AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.25)

if arguments.contains("--once") {
  collector.sample()
  collector.flush()
  print(String(decoding: collector.lastLine, as: UTF8.self))
  exit(0)
}

NSApplication.shared.setActivationPolicy(.prohibited)
// Ask at launch so macOS lists the app under Accessibility and Input Monitoring. Both
// are no-ops once granted; the tap starts on the next sample after Input Monitoring is.
if !AXIsProcessTrusted() {
  _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
}
if !CGPreflightListenEventAccess() { _ = CGRequestListenEventAccess() }
let activity = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "2-second activity samples")
startTapIfAllowed()
collector.sample()

let sampleTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { _ in
  startTapIfAllowed()
  collector.sample()
}
sampleTimer.tolerance = 0.1
let flushTimer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { _ in collector.flush() }
let workspace = NSWorkspace.shared.notificationCenter
let activateObserver = workspace.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { _ in
  collector.sample()
}
let sleepObserver = workspace.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { _ in
  collector.flush()
}

let signalSources = [SIGTERM, SIGINT].map { number -> DispatchSourceSignal in
  signal(number, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
  source.setEventHandler {
    collector.flush()
    exit(0)
  }
  source.resume()
  return source
}

NSApplication.shared.run()
