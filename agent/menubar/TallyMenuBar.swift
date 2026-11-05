// Tally's menu bar timer. Shows the current task and time, and one shortcut moves
// to the next task from anywhere. The plan page owns the plan; this app only reads
// today's blocks and reports Start and Stop. Offline it keeps working from its last
// copy, queues what happened with the real time, and sends it when reachable.

import AppKit
import Carbon.HIToolbox
import Foundation

struct Block: Codable {
  let id: String
  let start: Int
  let end: Int
  let title: String
  let kind: String
  let timer: Bool
  var deadlineSeconds: Int? { timer ? (end - start) * 60 : nil }
}

struct Run: Codable { let blockId: String; let startedAt: String }
struct Finished: Codable { let startedAt: String; let stoppedAt: String }

struct Today: Codable {
  var today: String
  var nowMinutes: Int
  var blocks: [Block]
  var run: Run?
  var finished: [String: Finished]
}

struct QueuedAction: Codable { let op: String; let blockId: String?; let at: String }

enum Files {
  static let folder: URL = {
    let url = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Tally")
    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }()
  static let today = folder.appendingPathComponent("today.json")
  static let queue = folder.appendingPathComponent("queue.json")
}

func iso(_ date: Date) -> String {
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return formatter.string(from: date)
}

func parseIso(_ text: String) -> Date? {
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return formatter.date(from: text) ?? ISO8601DateFormatter().date(from: text)
}

func clock(_ seconds: Int) -> String {
  let whole = max(0, seconds)
  return whole >= 3600
    ? String(format: "%d:%02d:%02d", whole / 3600, (whole % 3600) / 60, whole % 60)
    : String(format: "%d:%02d", whole / 60, whole % 60)
}

/// The token for the plan API, in the Mac's private config. Never logged or copied.
func appToken() -> String? {
  let path = ProcessInfo.processInfo.environment["TALLY_TOKEN_FILE"]
    ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".config/work-live/app-token").path
  let token = (try? String(contentsOfFile: path, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
  return token?.isEmpty == false ? token : nil
}

final class Controller: NSObject, NSMenuDelegate {
  private let base = ProcessInfo.processInfo.environment["TALLY_BASE_URL"] ?? "https://tally-focus.vercel.app"
  private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  private let menu = NSMenu()
  private var today: Today?
  private var queue: [QueuedAction] = []
  private var flushing = false
  private var online = true
  private var signedIn = true
  private var breakStartedAt: Date?
  private var breakResumeBlockId: String?
  private var pausedSeconds = 0
  private var chimedFor: String?
  private var filmBusy = false

  override init() {
    super.init()
    if let data = try? Data(contentsOf: Files.today) { today = try? JSONDecoder().decode(Today.self, from: data) }
    if let data = try? Data(contentsOf: Files.queue) { queue = (try? JSONDecoder().decode([QueuedAction].self, from: data)) ?? [] }
    menu.delegate = self
    statusItem.menu = menu
    registerHotKey()
    DistributedNotificationCenter.default().addObserver(forName: Notification.Name("com.tally.shortcut"), object: nil, queue: .main) { [weak self] _ in self?.pressShortcut() }
    Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.tick() }
    Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in self?.sync() }
    render()
    sync()
  }

  // MARK: State

  private var runningBlock: Block? {
    guard let run = today?.run else { return nil }
    return today?.blocks.first { $0.id == run.blockId }
  }

  /// Today's earliest named work block that isn't finished or already over, as on the plan page.
  private var nextBlock: Block? {
    guard let today else { return nil }
    return today.blocks.first {
      $0.kind == "work" && !$0.title.trimmingCharacters(in: .whitespaces).isEmpty
        && today.finished[$0.id] == nil && $0.id != today.run?.blockId && $0.end > currentMinutes()
    }
  }

  private func currentMinutes() -> Int {
    let parts = Calendar.current.dateComponents([.hour, .minute], from: Date())
    return (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
  }

  private func workedSeconds() -> Int {
    guard let run = today?.run, let started = parseIso(run.startedAt) else { return 0 }
    return Int(Date().timeIntervalSince(started)) - pausedSeconds
  }

  // MARK: Actions

  /// One key: back from a break, otherwise finish what's running and start what's next.
  @objc func pressShortcut() {
    if breakStartedAt != nil { backToWork() } else { doneNext() }
  }

  @objc func doneNext() {
    let next = nextBlock
    if today?.run != nil { apply(QueuedAction(op: "stop", blockId: nil, at: iso(Date()))) }
    if let next { apply(QueuedAction(op: "start", blockId: next.id, at: iso(Date()))) }
    pausedSeconds = 0
  }

  @objc func stop() {
    breakStartedAt = nil
    pausedSeconds = 0
    if today?.run != nil { apply(QueuedAction(op: "stop", blockId: nil, at: iso(Date()))) }
  }

  @objc func takeBreak() {
    guard today?.run != nil else { return }
    breakStartedAt = Date()
    render()
  }

  @objc func backToWork() {
    if let started = breakStartedAt { pausedSeconds += Int(Date().timeIntervalSince(started)) }
    breakStartedAt = nil
    render()
  }

  /// Opens the plan signed in. If the sign-in link can't be fetched, opens it anyway.
  @objc func openPlan() {
    let plain = URL(string: "\(base)/plan")
    guard var request = request("POST"), let url = URL(string: "\(base)/api/plan/sign-in") else {
      if let plain { NSWorkspace.shared.open(plain) }
      return
    }
    request.url = url
    URLSession.shared.dataTask(with: request) { data, response, _ in
      struct SignIn: Decodable { let url: String }
      let link = (response as? HTTPURLResponse)?.statusCode == 200
        ? data.flatMap { try? JSONDecoder().decode(SignIn.self, from: $0) }.flatMap { URL(string: $0.url) }
        : nil
      DispatchQueue.main.async {
        if let target = link ?? plain { NSWorkspace.shared.open(target) }
      }
    }.resume()
  }

  @objc func openToday() {
    runFilm(["export", "today", "16:9"]) { NSWorkspace.shared.open($0) }
  }

  @objc func exportFilm(_ sender: NSMenuItem) {
    guard let choice = sender.representedObject as? [String] else { return }
    runFilm(["export", choice[0], choice[1]]) { NSWorkspace.shared.activateFileViewerSelecting([$0]) }
  }

  /// Runs the film maker off the main thread; a long range can take a while.
  private func runFilm(_ arguments: [String], then finish: @escaping (URL) -> Void) {
    filmBusy = true
    let process = Process()
    process.executableURL = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent().appendingPathComponent("tally-film")
    process.arguments = arguments
    let output = Pipe()
    let errors = Pipe()
    process.standardOutput = output
    process.standardError = errors
    process.terminationHandler = { [weak self] finished in
      let path = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
      let problem = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
      DispatchQueue.main.async {
        self?.filmBusy = false
        if finished.terminationStatus == 0, !path.isEmpty {
          finish(URL(fileURLWithPath: path))
        } else {
          let alert = NSAlert()
          alert.messageText = "No film yet"
          alert.informativeText = problem.replacingOccurrences(of: "tally-film: ", with: "")
          alert.runModal()
        }
      }
    }
    do { try process.run() } catch { filmBusy = false }
  }

  @objc func quit() { NSApp.terminate(nil) }

  /// Applies locally first so nothing waits on the network, then queues for the server.
  private func apply(_ action: QueuedAction) {
    if var current = today {
      if action.op == "stop", let run = current.run {
        current.finished[run.blockId] = Finished(startedAt: run.startedAt, stoppedAt: action.at)
        current.run = nil
      } else if action.op == "start", let id = action.blockId {
        current.run = Run(blockId: id, startedAt: action.at)
      }
      today = current
      save(current, to: Files.today)
    }
    queue.append(action)
    save(queue, to: Files.queue)
    chimedFor = nil
    render()
    flush()
  }

  private func save<T: Encodable>(_ value: T, to url: URL) {
    if let data = try? JSONEncoder().encode(value) { try? data.write(to: url, options: .atomic) }
  }

  // MARK: Network

  private func request(_ method: String, body: Data? = nil) -> URLRequest? {
    guard let token = appToken(), let url = URL(string: "\(base)/api/plan") else { return nil }
    var request = URLRequest(url: url, timeoutInterval: 15)
    request.httpMethod = method
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = body
    return request
  }

  /// Sends queued actions in order. Only a network or server failure keeps one for
  /// later; a refused action (a rule said no) is dropped, or it would block the rest.
  private func flush(then finish: (() -> Void)? = nil) {
    guard !flushing, let action = queue.first else { finish?(); return }
    guard let body = try? JSONEncoder().encode(action), let request = request("POST", body: body) else { finish?(); return }
    flushing = true
    URLSession.shared.dataTask(with: request) { [weak self] _, response, _ in
      DispatchQueue.main.async {
        guard let self else { return }
        self.flushing = false
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        self.online = status != 0
        self.signedIn = status != 401
        if status == 200 || status == 400 || status == 409 {
          self.queue.removeFirst()
          self.save(self.queue, to: Files.queue)
          self.flush(then: finish)
        } else {
          self.render()
          finish?()
        }
      }
    }.resume()
  }

  private func sync() {
    flush { [weak self] in
      guard let self, self.queue.isEmpty, let request = self.request("GET") else { return }
      URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
        DispatchQueue.main.async {
          guard let self else { return }
          let status = (response as? HTTPURLResponse)?.statusCode ?? 0
          self.online = status != 0
          self.signedIn = status != 401
          // An action taken while this was in flight wins over this older answer.
          if status == 200, self.queue.isEmpty, let data, let fresh = try? JSONDecoder().decode(Today.self, from: data) {
            self.today = fresh
            self.save(fresh, to: Files.today)
          }
          self.render()
        }
      }.resume()
    }
  }

  // MARK: Display

  private func tick() {
    if let block = runningBlock, breakStartedAt == nil, let deadline = block.deadlineSeconds,
      workedSeconds() >= deadline, chimedFor != block.id {
      chimedFor = block.id
      NSSound(named: "Glass")?.play()
    }
    render()
  }

  private func short(_ title: String) -> String {
    title.count <= 22 ? title : String(title.prefix(21)).trimmingCharacters(in: .whitespaces) + "…"
  }

  private func title() -> (text: String, over: Bool) {
    if !signedIn || appToken() == nil { return ("Tally: sign-in needed", true) }
    if let started = breakStartedAt { return ("Break  \(clock(Int(Date().timeIntervalSince(started))))", false) }
    if let block = runningBlock {
      guard let deadline = block.deadlineSeconds else { return ("\(short(block.title))  \(clock(workedSeconds()))", false) }
      let left = deadline - workedSeconds()
      return left >= 0
        ? ("\(short(block.title))  \(clock(left))", false)
        : ("\(short(block.title))  +\(clock(-left))", true)
    }
    if let next = nextBlock { return ("Next: \(short(next.title))", false) }
    return (today?.blocks.isEmpty ?? true ? "Tally" : "All done", false)
  }

  private func render() {
    let (text, over) = title()
    let attributes: [NSAttributedString.Key: Any] = [
      .font: NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .regular),
      .foregroundColor: over ? NSColor.systemRed : NSColor.labelColor,
    ]
    statusItem.button?.attributedTitle = NSAttributedString(string: text, attributes: attributes)
    // Lets a test read what the menu bar shows without Screen Recording permission.
    if let path = ProcessInfo.processInfo.environment["TALLY_TITLE_FILE"] {
      try? "\(over ? "RED " : "")\(text)".write(toFile: path, atomically: true, encoding: .utf8)
    }
  }

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    let add = { (title: String, action: Selector?, key: String) in
      let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
      item.target = self
      item.isEnabled = action != nil
      menu.addItem(item)
    }
    if breakStartedAt != nil {
      add("Back to work  ⌥⌘L", #selector(backToWork), "")
    } else if let block = runningBlock {
      add(block.title, nil, "")
      add(nextBlock.map { "Done, next: \(short($0.title))  ⌥⌘L" } ?? "Done  ⌥⌘L", #selector(doneNext), "")
      add("Break", #selector(takeBreak), "")
      add("Stop", #selector(stop), "")
    } else if let next = nextBlock {
      add("Start: \(short(next.title))  ⌥⌘L", #selector(doneNext), "")
    } else {
      add(today?.blocks.isEmpty ?? true ? "Nothing planned today" : "Nothing left on today's list", nil, "")
    }
    if !online { add("Offline. Your time is kept and sends when you're back.", nil, "") }
    menu.addItem(.separator())
    add(filmBusy ? "Making your film…" : "Today's timelapse", filmBusy ? nil : #selector(openToday), "")
    let exportItem = NSMenuItem(title: "Export film", action: nil, keyEquivalent: "")
    let exports = NSMenu()
    for (label, range) in [("Today", "today"), ("This week", "week"), ("Two months", "push")] {
      for shape in ["16:9", "9:16"] {
        let item = NSMenuItem(title: "\(label), \(shape)", action: filmBusy ? nil : #selector(exportFilm(_:)), keyEquivalent: "")
        item.target = self
        item.representedObject = [range, shape]
        exports.addItem(item)
      }
    }
    exportItem.submenu = exports
    menu.addItem(exportItem)
    menu.addItem(.separator())
    add("Open plan", #selector(openPlan), "")
    add("Quit Tally", #selector(quit), "")
  }

  // MARK: Shortcut

  private func registerHotKey() {
    var hotKey: EventHotKeyRef?
    let id = EventHotKeyID(signature: OSType(0x544C4C59), id: 1)
    RegisterEventHotKey(UInt32(kVK_ANSI_L), UInt32(optionKey | cmdKey), id, GetApplicationEventTarget(), 0, &hotKey)
    var type = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(GetApplicationEventTarget(), { _, _, data in
      Unmanaged<Controller>.fromOpaque(data!).takeUnretainedValue().pressShortcut()
      return noErr
    }, 1, &type, Unmanaged.passUnretained(self).toOpaque(), nil)
  }
}

let application = NSApplication.shared
application.setActivationPolicy(.accessory)
let controller = Controller()
application.run()
