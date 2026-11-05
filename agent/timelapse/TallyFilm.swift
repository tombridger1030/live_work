// Makes Tally's timelapse films on this Mac. No network except reading the day's
// check-ins, and nothing leaves the Mac unless the owner exports and posts it.
//
//   tally-film build            film every past day with frames and no film yet
//   tally-film day YYYY-MM-DD   rebuild one day's film, today included
//   tally-film export today|week|push|YYYY-MM-DD 16:9|9:16    prints the file's path
//
// Time the owner was away is dropped by reading the 5-minute check-ins, not by
// checking every frame. The clock and hours are burned in; task names never are.

import AVFoundation
import AppKit
import Foundation

let outputWidth = 1280
let outputHeight = 720
let framesPerSecond: Int32 = 30
let secondsPerFrame = 10.0
/// A check-in stands for this long after itself, matching the 5-minute cadence.
let checkInSpanMinutes = 5
/// Frames stay this long after their film exists, in case a film needs rebuilding.
let keepFramesDays = 3
let pushStartDay = "2026-11-02"

let home = FileManager.default.homeDirectoryForCurrentUser
let environment = ProcessInfo.processInfo.environment
let framesRoot = environment["TALLY_FRAMES_DIR"].map { URL(fileURLWithPath: $0) }
  ?? home.appendingPathComponent("Library/Application Support/Tally/frames")
let filmsRoot = environment["TALLY_FILMS_DIR"].map { URL(fileURLWithPath: $0) }
  ?? home.appendingPathComponent("Movies/Tally")
let daysFolder = filmsRoot.appendingPathComponent("days")
let exportsFolder = filmsRoot.appendingPathComponent("exports")

func fail(_ message: String) -> Never {
  FileHandle.standardError.write(Data("tally-film: \(message)\n".utf8))
  exit(1)
}

let dayFormatter: DateFormatter = {
  let formatter = DateFormatter()
  formatter.dateFormat = "yyyy-MM-dd"
  return formatter
}()

/// The token for the plan API, in the Mac's private config. Never logged or copied.
func appToken() -> String? {
  let path = ProcessInfo.processInfo.environment["TALLY_TOKEN_FILE"]
    ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".config/work-live/app-token").path
  let token = (try? String(contentsOfFile: path, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
  return token?.isEmpty == false ? token : nil
}

struct CheckIn: Decodable { let minute: Int; let present: Bool }
struct Presence: Decodable { let frames: [CheckIn] }

/// The day's check-ins. Nil means they couldn't be read, and then no film is made:
/// a film that keeps the away time is worse than one made later.
func checkIns(day: String) -> [CheckIn]? {
  if let path = environment["TALLY_PRESENCE_FILE"], let data = FileManager.default.contents(atPath: path) {
    return (try? JSONDecoder().decode(Presence.self, from: data))?.frames
  }
  let base = environment["TALLY_BASE_URL"] ?? "https://tally-focus.vercel.app"
  guard let token = appToken(), let url = URL(string: "\(base)/api/plan?presence=\(day)") else { return nil }
  var request = URLRequest(url: url, timeoutInterval: 30)
  request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
  let done = DispatchSemaphore(value: 0)
  var result: [CheckIn]?
  URLSession.shared.dataTask(with: request) { data, response, _ in
    let status = (response as? HTTPURLResponse)?.statusCode
    if status == 200, let data {
      result = (try? JSONDecoder().decode(Presence.self, from: data))?.frames
    } else if status == 404 {
      // The site answered: no check-ins exist for this day, as when the webcam was
      // unplugged. That's different from not being able to ask.
      result = []
    }
    done.signal()
  }.resume()
  done.wait()
  return result
}

/// Local minute of day, in this Mac's own zone.
func minuteOfDay(_ date: Date) -> Int {
  let parts = Calendar.current.dateComponents([.hour, .minute], from: date)
  return (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
}

let everyMinutePresent = stride(from: 0, to: 24 * 60, by: checkInSpanMinutes).map { CheckIn(minute: $0, present: true) }

/// Frames taken while a recent check-in says someone was at the desk.
func keptFrames(day: String, checkIns: [CheckIn]) -> [(url: URL, date: Date)] {
  let folder = framesRoot.appendingPathComponent(day)
  let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
  var present = Set<Int>()
  for checkIn in checkIns where checkIn.present {
    for minute in checkIn.minute..<(checkIn.minute + checkInSpanMinutes) { present.insert(minute) }
  }
  return names.compactMap { name -> (url: URL, date: Date)? in
    guard name.hasSuffix(".jpg"), let epoch = Double(name.dropLast(4)) else { return nil }
    let date = Date(timeIntervalSince1970: epoch)
    return present.contains(minuteOfDay(date)) ? (folder.appendingPathComponent(name), date) : nil
  }.sorted { $0.date < $1.date }
}

func drawCaption(_ context: CGContext, clock: String, hours: String) {
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
  let shadow = NSShadow()
  shadow.shadowColor = NSColor.black.withAlphaComponent(0.8)
  shadow.shadowBlurRadius = 6
  let big: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 56, weight: .medium), .foregroundColor: NSColor.white, .shadow: shadow]
  let small: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 24, weight: .regular), .foregroundColor: NSColor.white, .shadow: shadow]
  // Top center: a 9:16 crop of the middle keeps it, and this camera has the owner's
  // face in the lower half, so a caption there would cover it.
  let bigText = NSAttributedString(string: clock, attributes: big)
  let smallText = NSAttributedString(string: hours, attributes: small)
  bigText.draw(at: NSPoint(x: (CGFloat(outputWidth) - bigText.size().width) / 2, y: CGFloat(outputHeight) - 92))
  smallText.draw(at: NSPoint(x: (CGFloat(outputWidth) - smallText.size().width) / 2, y: CGFloat(outputHeight) - 126))
  NSGraphicsContext.restoreGraphicsState()
}

func pixelBuffer(pool: CVPixelBufferPool, image: CGImage, clock: String, hours: String) -> CVPixelBuffer? {
  var buffer: CVPixelBuffer?
  guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer) == kCVReturnSuccess, let buffer else { return nil }
  CVPixelBufferLockBaseAddress(buffer, [])
  defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
  guard let context = CGContext(
    data: CVPixelBufferGetBaseAddress(buffer), width: outputWidth, height: outputHeight, bitsPerComponent: 8,
    bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  ) else { return nil }
  // Fill the frame, cropping rather than leaving bars if the camera's shape differs.
  let scale = max(CGFloat(outputWidth) / CGFloat(image.width), CGFloat(outputHeight) / CGFloat(image.height))
  let width = CGFloat(image.width) * scale
  let height = CGFloat(image.height) * scale
  context.draw(image, in: CGRect(x: (CGFloat(outputWidth) - width) / 2, y: (CGFloat(outputHeight) - height) / 2, width: width, height: height))
  drawCaption(context, clock: clock, hours: hours)
  return buffer
}

/// Writes one day's film over any earlier one. Returns false with nothing to film.
func buildDay(_ day: String) -> Bool {
  guard let readings = checkIns(day: day) else { fail("couldn't read check-ins for \(day); try again later") }
  var frames = keptFrames(day: day, checkIns: readings)
  // No check-in vouching for any frame means the check-ins failed, not that the owner
  // pressed Start and sat elsewhere all day. A film with some away time beats no film.
  if frames.isEmpty { frames = keptFrames(day: day, checkIns: everyMinutePresent) }
  guard !frames.isEmpty else { return false }
  try? FileManager.default.createDirectory(at: daysFolder, withIntermediateDirectories: true)
  let target = daysFolder.appendingPathComponent("\(day).mp4")
  let partial = daysFolder.appendingPathComponent(".\(day).partial.mp4")
  try? FileManager.default.removeItem(at: partial)

  guard let writer = try? AVAssetWriter(outputURL: partial, fileType: .mp4) else { fail("couldn't start the film") }
  let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
    AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: outputWidth, AVVideoHeightKey: outputHeight,
  ])
  input.expectsMediaDataInRealTime = false
  let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    kCVPixelBufferWidthKey as String: outputWidth, kCVPixelBufferHeightKey as String: outputHeight,
  ])
  writer.add(input)
  writer.startWriting()
  writer.startSession(atSourceTime: .zero)

  let timeFormatter = DateFormatter()
  timeFormatter.dateFormat = "HH:mm"
  var written: Int64 = 0
  for frame in frames {
    guard let source = CGImageSourceCreateWithURL(frame.url as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil), let pool = adaptor.pixelBufferPool else { continue }
    let hours = Double(written) * secondsPerFrame / 3600
    guard let buffer = pixelBuffer(pool: pool, image: image, clock: timeFormatter.string(from: frame.date), hours: String(format: "%.1f h at the desk", hours)) else { continue }
    while !input.isReadyForMoreMediaData { Thread.sleep(forTimeInterval: 0.005) }
    adaptor.append(buffer, withPresentationTime: CMTime(value: written, timescale: framesPerSecond))
    written += 1
  }
  guard written > 0 else {
    writer.cancelWriting()
    return false
  }
  input.markAsFinished()
  let done = DispatchSemaphore(value: 0)
  writer.finishWriting { done.signal() }
  done.wait()
  guard writer.status == .completed else { fail("film failed for \(day): \(writer.error?.localizedDescription ?? "unknown")") }
  try? FileManager.default.removeItem(at: target)
  do { try FileManager.default.moveItem(at: partial, to: target) } catch { fail("couldn't save the film for \(day)") }
  return true
}

/// Films any past day that has frames and no film, then clears frames old enough.
func buildMissing() {
  let today = dayFormatter.string(from: Date())
  let days = ((try? FileManager.default.contentsOfDirectory(atPath: framesRoot.path)) ?? []).filter { dayFormatter.date(from: $0) != nil }.sorted()
  for day in days where day < today {
    let film = daysFolder.appendingPathComponent("\(day).mp4")
    if !FileManager.default.fileExists(atPath: film.path) { _ = buildDay(day) }
    let age = Calendar.current.dateComponents([.day], from: dayFormatter.date(from: day)!, to: Date()).day ?? 0
    if FileManager.default.fileExists(atPath: film.path), age > keepFramesDays {
      try? FileManager.default.removeItem(at: framesRoot.appendingPathComponent(day))
    }
  }
}

/// Joins the range's day films into one file and returns its path.
func export(range: String, shape: String) -> URL {
  let today = Date()
  let todayKey = dayFormatter.string(from: today)
  var first: String
  var last = todayKey
  switch range {
  case "today": first = todayKey
  case "week":
    var calendar = Calendar(identifier: .iso8601)
    calendar.timeZone = .current
    first = dayFormatter.string(from: calendar.dateInterval(of: .weekOfYear, for: today)!.start)
  case "push": first = pushStartDay
  default:
    guard dayFormatter.date(from: range) != nil else { fail("range must be today, week, push or a day") }
    first = range
    last = range
  }
  guard shape == "16:9" || shape == "9:16" else { fail("shape must be 16:9 or 9:16") }
  // The newest day's film changes while it's being recorded, so it's made fresh.
  _ = buildDay(last)
  if first > last { first = last }
  let films = ((try? FileManager.default.contentsOfDirectory(atPath: daysFolder.path)) ?? [])
    .filter { $0.hasSuffix(".mp4") && !$0.hasPrefix(".") && String($0.dropLast(4)) >= first && String($0.dropLast(4)) <= last }
    .sorted()
  guard !films.isEmpty else { fail("No frames yet for this range. Start the timelapse and sit at your desk for a bit.") }

  let composition = AVMutableComposition()
  guard let track = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) else { fail("couldn't join films") }
  var cursor = CMTime.zero
  for name in films {
    let asset = AVURLAsset(url: daysFolder.appendingPathComponent(name))
    guard let source = asset.tracks(withMediaType: .video).first else { continue }
    try? track.insertTimeRange(CMTimeRange(start: .zero, duration: asset.duration), of: source, at: cursor)
    cursor = cursor + asset.duration
  }

  try? FileManager.default.createDirectory(at: exportsFolder, withIntermediateDirectories: true)
  let safeShape = shape.replacingOccurrences(of: ":", with: "x")
  let target = exportsFolder.appendingPathComponent("tally-\(range)-\(todayKey)-\(safeShape).mp4")
  try? FileManager.default.removeItem(at: target)
  guard let session = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetHighestQuality) else { fail("couldn't export") }
  session.outputURL = target
  session.outputFileType = .mp4
  if shape == "9:16" {
    let tallWidth = (outputHeight * 9 / 16) & ~1
    let video = AVMutableVideoComposition()
    video.renderSize = CGSize(width: tallWidth, height: outputHeight)
    video.frameDuration = CMTime(value: 1, timescale: framesPerSecond)
    let instruction = AVMutableVideoCompositionInstruction()
    instruction.timeRange = CMTimeRange(start: .zero, duration: cursor)
    let layer = AVMutableVideoCompositionLayerInstruction(assetTrack: track)
    layer.setTransform(CGAffineTransform(translationX: -CGFloat(outputWidth - tallWidth) / 2, y: 0), at: .zero)
    instruction.layerInstructions = [layer]
    video.instructions = [instruction]
    session.videoComposition = video
  }
  let done = DispatchSemaphore(value: 0)
  session.exportAsynchronously { done.signal() }
  done.wait()
  guard session.status == .completed else { fail("export failed: \(session.error?.localizedDescription ?? "unknown")") }
  return target
}

let arguments = CommandLine.arguments
switch arguments.count > 1 ? arguments[1] : "" {
case "build":
  buildMissing()
case "day" where arguments.count == 3:
  print(buildDay(arguments[2]) ? daysFolder.appendingPathComponent("\(arguments[2]).mp4").path : "nothing to film")
case "export" where arguments.count == 4:
  print(export(range: arguments[2], shape: arguments[3]).path)
default:
  fail("usage: tally-film build | day YYYY-MM-DD | export today|week|push|YYYY-MM-DD 16:9|9:16")
}
