// Tally's menu bar timer. Shows the current task and time, and one shortcut moves
// to the next task from anywhere. The plan page owns the plan; this app only reads
// today's blocks and reports Start and Stop, plus notes about parts of the day (⌥⌘N,
// and an optional line after Done/Next). Offline it keeps working from its last copy,
// queues what happened with the real time, and sends it when reachable.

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

/// A note as the plan API takes it: a span of one plan day with words, a tag, or both.
struct NoteDraft: Codable {
  let id: String
  let day: String
  let startMinute: Int
  let endMinute: Int
  let text: String
  let tag: String?
  let blockId: String?
}

/// The part of a saved note the panel needs to start the next one where it ended.
struct NoteSpan: Codable { let id: String; let day: String; let startMinute: Int; let endMinute: Int }

/// The plan's tags, in the order the panel shows them. Must match NOTE_TAGS in lib/plan.ts.
let noteTags = [("work", "Work"), ("research", "Research"), ("paper", "Paper"), ("phone", "Phone"), ("break", "Break"), ("drift", "Drift")]
let maxNoteLength = 2000

struct Today: Codable {
  var today: String
  var nowIso: String?
  var nowMinutes: Int
  var blocks: [Block]
  var run: Run?
  var finished: [String: Finished]
  var notes: [NoteSpan]?
}

struct QueuedAction: Codable { let op: String; var blockId: String? = nil; var note: NoteDraft? = nil; let at: String }

/// Minutes and days on the plan's clock, which is the server's zone, not necessarily the Mac's.
struct PlanClock {
  let zone: TimeZone
  var calendar: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    return calendar
  }
  func minutes(_ date: Date) -> Int {
    let parts = calendar.dateComponents([.hour, .minute], from: date)
    return (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
  }
  func day(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.calendar = calendar
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = zone
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter.string(from: date)
  }
  func date(minute: Int, sameDayAs date: Date) -> Date {
    calendar.startOfDay(for: date).addingTimeInterval(TimeInterval(minute * 60))
  }
}

enum Files {
  static let folder: URL = {
    // A test build points this elsewhere so it never sends or drops the installed app's queue.
    if let override = ProcessInfo.processInfo.environment["TALLY_MENUBAR_DIR"] {
      let url = URL(fileURLWithPath: override)
      try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
      return url
    }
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
  private var composer: NoteComposer?
  private var appBeforeNote: NSRunningApplication?

  override init() {
    super.init()
    if let data = try? Data(contentsOf: Files.today) { today = try? JSONDecoder().decode(Today.self, from: data) }
    if let data = try? Data(contentsOf: Files.queue) { queue = (try? JSONDecoder().decode([QueuedAction].self, from: data)) ?? [] }
    menu.delegate = self
    statusItem.menu = menu
    registerHotKey()
    DistributedNotificationCenter.default().addObserver(forName: Notification.Name("com.tally.shortcut"), object: nil, queue: .main) { [weak self] _ in self?.pressShortcut() }
    DistributedNotificationCenter.default().addObserver(forName: Notification.Name("com.tally.note"), object: nil, queue: .main) { [weak self] _ in self?.openNote() }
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

  /// The server's zone, learned from its last answer (its local minutes at `nowIso`), else the Mac's.
  /// The Mac's zone data can disagree with the server's, and notes must land on the server's minutes.
  private var planClock: PlanClock {
    guard let today, let nowIso = today.nowIso, let at = parseIso(nowIso) else { return PlanClock(zone: .current) }
    var offset = today.nowMinutes - PlanClock(zone: TimeZone(identifier: "UTC")!).minutes(at)
    if offset > 14 * 60 { offset -= 24 * 60 }
    if offset < -12 * 60 { offset += 24 * 60 }
    return PlanClock(zone: TimeZone(secondsFromGMT: offset * 60) ?? .current)
  }

  private func currentMinutes() -> Int { planClock.minutes(Date()) }

  private func workedSeconds() -> Int {
    guard let run = today?.run, let started = parseIso(run.startedAt) else { return 0 }
    return Int(Date().timeIntervalSince(started)) - pausedSeconds
  }

  // MARK: Actions

  /// One key: back from a break, otherwise finish what's running and start what's next.
  @objc func pressShortcut() {
    if breakStartedAt != nil { backToWork() } else { doneNext() }
  }

  /// Finishes what's running and starts what's next, then offers one optional line on what got done.
  @objc func doneNext() {
    let next = nextBlock
    let finished = runningBlock.flatMap { block in today?.run.map { (block, $0.startedAt) } }
    if today?.run != nil { apply(QueuedAction(op: "stop", blockId: nil, at: iso(Date()))) }
    if let next { apply(QueuedAction(op: "start", blockId: next.id, at: iso(Date()))) }
    pausedSeconds = 0
    if let (block, startedAt) = finished { askWhatGotDone(block, startedAt: startedAt) }
  }

  // MARK: Notes

  /// Opens the note panel, spanning from where the last note or finished block ended
  /// (else the last half hour) to now. With the panel already open, brings it forward.
  @objc func openNote() {
    if let composer { composer.show(); return }
    let now = Date()
    let clock = planClock
    let day = clock.day(now)
    let end = max(1, clock.minutes(now))
    let noteEnds = (today?.notes ?? []).filter { $0.day == day }.map(\.endMinute)
    let blockEnds = (today?.finished.values.map(\.stoppedAt) ?? []).compactMap(parseIso)
      .filter { clock.day($0) == day }.map { clock.minutes($0) }
    let start = (noteEnds + blockEnds).filter { $0 < end }.max() ?? max(0, end - 30)
    let blocks = today?.today == day ? today?.blocks ?? [] : []
    present(NoteComposer(mode: .full(blocks: blocks, selected: today?.run?.blockId), day: day, start: start, end: end, clock: clock))
  }

  /// One line, tied to the block just finished. Skipped with Escape, an empty Return, or by
  /// leaving it alone. Never shown over a note being written.
  private func askWhatGotDone(_ block: Block, startedAt: String) {
    guard composer == nil else { return }
    let now = Date()
    let clock = planClock
    let day = clock.day(now)
    let end = clock.minutes(now)
    let started = parseIso(startedAt).flatMap { clock.day($0) == day ? clock.minutes($0) : nil } ?? block.start
    guard end > 0 else { return }
    present(NoteComposer(mode: .done(block: block), day: day, start: min(started, end - 1), end: end, clock: clock))
  }

  private func present(_ next: NoteComposer) {
    let front = NSWorkspace.shared.frontmostApplication
    appBeforeNote = front?.processIdentifier == ProcessInfo.processInfo.processIdentifier ? nil : front
    next.onSave = { [weak self] note in self?.apply(QueuedAction(op: "addNote", note: note, at: iso(Date()))) }
    next.onClose = { [weak self] in
      self?.composer = nil
      // Hands the keyboard back to whatever was in front before the panel.
      self?.appBeforeNote?.activate()
      self?.appBeforeNote = nil
    }
    composer = next
    next.show()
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
      switch action.op {
      case "stop":
        if let run = current.run {
          current.finished[run.blockId] = Finished(startedAt: run.startedAt, stoppedAt: action.at)
          current.run = nil
        }
        chimedFor = nil
      case "start":
        if let id = action.blockId { current.run = Run(blockId: id, startedAt: action.at) }
        chimedFor = nil
      case "addNote":
        if let note = action.note, note.day == current.today {
          current.notes = (current.notes ?? []) + [NoteSpan(id: note.id, day: note.day, startMinute: note.startMinute, endMinute: note.endMinute)]
        }
      default:
        break
      }
      today = current
      save(current, to: Files.today)
    }
    queue.append(action)
    save(queue, to: Files.queue)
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
    add("Note…  ⌥⌘N", #selector(openNote), "")
    if !online { add("Offline. Your time and notes are kept and send when you're back.", nil, "") }
    menu.addItem(.separator())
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

  /// ⌥⌘L is Done/Next (id 1) and ⌥⌘N opens a note (id 2).
  private func registerHotKey() {
    for (key, number) in [(kVK_ANSI_L, UInt32(1)), (kVK_ANSI_N, UInt32(2))] {
      var hotKey: EventHotKeyRef?
      let id = EventHotKeyID(signature: OSType(0x544C4C59), id: number)
      RegisterEventHotKey(UInt32(key), UInt32(optionKey | cmdKey), id, GetApplicationEventTarget(), 0, &hotKey)
    }
    var type = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(GetApplicationEventTarget(), { _, event, data in
      var pressed = EventHotKeyID()
      GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &pressed)
      let controller = Unmanaged<Controller>.fromOpaque(data!).takeUnretainedValue()
      if pressed.id == 2 { controller.openNote() } else { controller.pressShortcut() }
      return noErr
    }, 1, &type, Unmanaged.passUnretained(self).toOpaque(), nil)
  }
}

// MARK: Note panel

/// Escape cancels wherever focus is in the panel.
final class NotePanel: NSPanel {
  var onCancel: (() -> Void)?
  override var canBecomeKey: Bool { true }
  override func cancelOperation(_ sender: Any?) { onCancel?() }
}

/// The note's words. Escape cancels rather than completing a word, and Command-Return saves.
final class NoteTextView: NSTextView {
  var onSave: (() -> Void)?
  var onCancel: (() -> Void)?
  override func cancelOperation(_ sender: Any?) { onCancel?() }
  override func keyDown(with event: NSEvent) {
    if event.keyCode == UInt16(kVK_Return) || event.keyCode == UInt16(kVK_ANSI_KeypadEnter), event.modifierFlags.contains(.command) {
      onSave?()
    } else {
      super.keyDown(with: event)
    }
  }
}

/// A small panel that writes one note. `full` asks for the span, a tag, a block and the
/// words; `done` asks one line about the block just finished. Saving hands the note to
/// `onSave` and closes; nothing is sent from here.
final class NoteComposer: NSObject, NSWindowDelegate, NSTextFieldDelegate {
  enum Mode {
    case full(blocks: [Block], selected: String?)
    case done(block: Block)
  }

  var onSave: ((NoteDraft) -> Void)?
  var onClose: (() -> Void)?
  private let mode: Mode
  private let day: String
  private let span: (start: Int, end: Int)
  private let clock: PlanClock
  private let panel = NotePanel(contentRect: NSRect(x: 0, y: 0, width: 400, height: 10), styleMask: [.titled, .closable], backing: .buffered, defer: false)
  private let startPicker = NSDatePicker()
  private let endPicker = NSDatePicker()
  private let tags = NSSegmentedControl(labels: noteTags.map(\.1), trackingMode: .selectAny, target: nil, action: nil)
  private var tag: Int?
  private let blockPopup = NSPopUpButton()
  private var blockIds: [String?] = [nil]
  private let textView = NoteTextView()
  private let line = NSTextField()
  private let problem = NSTextField(labelWithString: "")
  private var closed = false

  init(mode: Mode, day: String, start: Int, end: Int, clock: PlanClock) {
    self.mode = mode
    self.day = day
    self.span = (start, end)
    self.clock = clock
    super.init()
    panel.isReleasedWhenClosed = false
    panel.level = .floating
    panel.delegate = self
    panel.onCancel = { [weak self] in self?.close() }
    let content: [NSView]
    switch mode {
    case .full(let blocks, let selected): content = fullForm(blocks: blocks, selected: selected)
    case .done(let block): content = doneForm(block)
    }
    let stack = NSStackView(views: content)
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 10
    stack.edgeInsets = NSEdgeInsets(top: 14, left: 16, bottom: 14, right: 16)
    for view in content { view.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -32).isActive = true }
    panel.contentView = stack
    stack.widthAnchor.constraint(equalToConstant: 400).isActive = true
    // Done/Next is often pressed mid-flow; an untouched prompt gets out of the way.
    if case .done = mode {
      Timer.scheduledTimer(withTimeInterval: 30, repeats: false) { [weak self] _ in
        if self?.line.stringValue.isEmpty == true { self?.close() }
      }
    }
  }

  private func label(_ text: String, secondary: Bool = false) -> NSTextField {
    let field = NSTextField(labelWithString: text)
    field.font = .systemFont(ofSize: secondary ? 11 : 13, weight: secondary ? .regular : .medium)
    field.textColor = secondary ? .secondaryLabelColor : .labelColor
    field.lineBreakMode = .byTruncatingTail
    return field
  }

  private func buttons(hint: String, save: String) -> NSView {
    let cancel = NSButton(title: "Cancel", target: self, action: #selector(cancelPressed))
    let saveButton = NSButton(title: save, target: self, action: #selector(savePressed))
    saveButton.bezelColor = .controlAccentColor
    if case .full = mode {
      saveButton.keyEquivalent = "\r"
      saveButton.keyEquivalentModifierMask = [.command]
    }
    let spacer = NSView()
    spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
    let row = NSStackView(views: [label(hint, secondary: true), spacer, cancel, saveButton])
    row.orientation = .horizontal
    return row
  }

  private func fullForm(blocks: [Block], selected: String?) -> [NSView] {
    panel.title = "Note"
    for (picker, minute) in [(startPicker, span.start), (endPicker, span.end)] {
      picker.datePickerStyle = .textFieldAndStepper
      picker.datePickerElements = .hourMinute
      picker.calendar = clock.calendar
      picker.timeZone = clock.zone
      picker.dateValue = clock.date(minute: minute, sameDayAs: Date())
    }
    let times = NSStackView(views: [label("From"), startPicker, label("to"), endPicker])
    times.orientation = .horizontal
    tags.target = self
    tags.action = #selector(tagChanged)
    blockPopup.addItem(withTitle: "No block")
    for block in blocks where !block.title.trimmingCharacters(in: .whitespaces).isEmpty {
      blockPopup.addItem(withTitle: "\(String(format: "%d:%02d", block.start / 60, block.start % 60))  \(block.title)")
      blockIds.append(block.id)
    }
    if let index = blockIds.firstIndex(where: { $0 != nil && $0 == selected }) { blockPopup.selectItem(at: index) }
    textView.isRichText = false
    textView.font = .systemFont(ofSize: 13)
    textView.isAutomaticQuoteSubstitutionEnabled = false
    textView.onSave = { [weak self] in self?.savePressed() }
    textView.onCancel = { [weak self] in self?.close() }
    textView.minSize = NSSize(width: 0, height: 96)
    textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
    textView.isVerticallyResizable = true
    textView.autoresizingMask = [.width]
    textView.textContainer?.widthTracksTextView = true
    let scroll = NSScrollView()
    scroll.documentView = textView
    scroll.hasVerticalScroller = true
    scroll.borderType = .bezelBorder
    scroll.heightAnchor.constraint(equalToConstant: 96).isActive = true
    problem.textColor = .systemRed
    problem.isHidden = true
    var views: [NSView] = [times, tags]
    if blockIds.count > 1 { views.append(blockPopup) }
    return views + [scroll, problem, buttons(hint: "⌘↩ saves, esc cancels", save: "Save")]
  }

  private func doneForm(_ block: Block) -> [NSView] {
    panel.title = "Done: \(block.title)"
    line.placeholderString = "What got done? Optional"
    line.delegate = self
    return [label("What got done in \(block.title)?"), line, buttons(hint: "↩ saves, esc skips", save: "Save")]
  }

  func show() {
    panel.layoutIfNeeded()
    if !panel.isVisible { panel.center() }
    NSApp.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
    if case .done = mode { panel.makeFirstResponder(line) } else { panel.makeFirstResponder(textView) }
  }

  @objc private func tagChanged() {
    let chosen = (0..<tags.segmentCount).first { tags.isSelected(forSegment: $0) && $0 != tag }
    tag = chosen
    for index in 0..<tags.segmentCount { tags.setSelected(index == chosen, forSegment: index) }
  }

  @objc private func cancelPressed() { close() }

  @objc private func savePressed() {
    switch mode {
    case .done(let block):
      let text = line.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !text.isEmpty else { close(); return }
      guard text.utf16.count <= maxNoteLength else { return }
      finish(NoteDraft(id: UUID().uuidString.lowercased(), day: day, startMinute: span.start, endMinute: span.end, text: text, tag: nil, blockId: block.id))
    case .full:
      let start = clock.minutes(startPicker.dateValue)
      let end = clock.minutes(endPicker.dateValue)
      let text = textView.string.trimmingCharacters(in: .whitespacesAndNewlines)
      let chosenTag = tag.map { noteTags[$0].0 }
      if end <= start { return refuse("The end has to be after the start.") }
      if day == clock.day(Date()), end > clock.minutes(Date()) { return refuse("That hasn't happened yet.") }
      if text.isEmpty && chosenTag == nil { return refuse("Write a few words or pick a tag.") }
      if text.utf16.count > maxNoteLength { return refuse("That's over 2,000 characters.") }
      let blockId = blockIds[max(0, blockPopup.indexOfSelectedItem)]
      finish(NoteDraft(id: UUID().uuidString.lowercased(), day: day, startMinute: start, endMinute: end, text: text, tag: chosenTag, blockId: blockId))
    }
  }

  private func refuse(_ message: String) {
    problem.stringValue = message
    problem.isHidden = false
  }

  private func finish(_ note: NoteDraft) {
    onSave?(note)
    close()
  }

  func close() {
    guard !closed else { return }
    closed = true
    panel.orderOut(nil)
    onClose?()
  }

  func windowWillClose(_ notification: Notification) { close() }

  func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
    if selector == #selector(NSResponder.insertNewline(_:)) { savePressed(); return true }
    if selector == #selector(NSResponder.cancelOperation(_:)) { close(); return true }
    return false
  }
}

let application = NSApplication.shared
application.setActivationPolicy(.accessory)
let controller = Controller()
application.run()
