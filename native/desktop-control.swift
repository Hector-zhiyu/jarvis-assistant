import Foundation
import AppKit
import ApplicationServices
import Darwin

// Signal handlers only set a scalar flag; normal control flow releases held input.
var desktopInterrupted: Int32 = 0

// One JSON request per process. No permission prompts, clipboard access, shell, or app activation.
struct DesktopFailure: Error {
    let code: String
    let message: String
}
func desktopFail(_ code: String, _ message: String) throws -> Never { throw DesktopFailure(code: code, message: message) }
func desktopOutput(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]), let text = String(data: data, encoding: .utf8) else { return }
    print(text)
}
struct DesktopApp {
    let pid: Int32
    let bundleId: String
    let name: String
    var location: CGPoint? = nil
    var json: [String: Any] {
        var value: [String: Any] = ["pid": pid, "bundleId": bundleId, "name": name]
        if let location { value["location"] = ["x": location.x, "y": location.y] }
        return value
    }
}
func desktopFrontmost() -> DesktopApp {
    let app = NSWorkspace.shared.frontmostApplication
    return DesktopApp(pid: app?.processIdentifier ?? 0, bundleId: app?.bundleIdentifier ?? "", name: app?.localizedName ?? "")
}
struct DesktopDisplay {
    let id: CGDirectDisplayID
    let bounds: CGRect
    var json: [String: Any] { ["id": id, "x": bounds.minX, "y": bounds.minY, "width": bounds.width, "height": bounds.height] }
}
func desktopDisplays() throws -> [DesktopDisplay] {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0, count <= 32 else { try desktopFail("DISPLAY_UNAVAILABLE", "Cannot inspect active displays.") }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else { try desktopFail("DISPLAY_UNAVAILABLE", "Cannot inspect active displays.") }
    return ids.prefix(Int(count)).map { DesktopDisplay(id: $0, bounds: CGDisplayBounds($0)) }
}

// Window geometry only: no titles, pixels, or permission requests. Choose a visible point on the largest active-app window.
func desktopWindowLocation(_ pid: Int32, displays: [DesktopDisplay]) -> CGPoint? {
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    var largestArea: CGFloat = 0, location: CGPoint?
    for window in windows {
        guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              (window[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
              (window[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1 > 0,
              let raw = window[kCGWindowBounds as String] as? [String: Any],
              let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary), bounds.width >= 40, bounds.height >= 40 else { continue }
        let intersections = displays.map { $0.bounds.intersection(bounds) }.filter { !$0.isNull && !$0.isEmpty }
        let area = intersections.reduce(CGFloat(0)) { $0 + $1.width * $1.height }
        if area > largestArea, let visible = intersections.max(by: { $0.width * $0.height < $1.width * $1.height }) {
            largestArea = area; location = CGPoint(x: visible.midX, y: visible.midY)
        }
    }
    return location
}

// Virtual key positions follow Apple's ANSI layout. Use Unicode `type` for textual content.
let desktopKeyCodes: [String: CGKeyCode] = [
    "A": 0, "S": 1, "D": 2, "F": 3, "H": 4, "G": 5, "Z": 6, "X": 7, "C": 8, "V": 9, "B": 11,
    "Q": 12, "W": 13, "E": 14, "R": 15, "Y": 16, "T": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23,
    "EQUAL": 24, "9": 25, "7": 26, "MINUS": 27, "8": 28, "0": 29, "RIGHTBRACKET": 30, "O": 31, "U": 32,
    "LEFTBRACKET": 33, "I": 34, "P": 35, "ENTER": 36, "L": 37, "J": 38, "QUOTE": 39, "K": 40, "SEMICOLON": 41,
    "BACKSLASH": 42, "COMMA": 43, "SLASH": 44, "N": 45, "M": 46, "PERIOD": 47, "TAB": 48, "SPACE": 49,
    "BACKTICK": 50, "BACKSPACE": 51, "ESC": 53, "F1": 122, "F2": 120, "F3": 99, "F4": 118, "F5": 96, "F6": 97,
    "F7": 98, "F8": 100, "F9": 101, "F10": 109, "F11": 103, "F12": 111,
    "HOME": 115, "END": 119, "PAGEUP": 116, "PAGEDOWN": 121, "DELETE": 117,
    "ARROWLEFT": 123, "ARROWRIGHT": 124, "ARROWDOWN": 125, "ARROWUP": 126
]
let desktopModifiers: [String: (CGKeyCode, CGEventFlags)] = [
    "CMD": (55, .maskCommand), "SHIFT": (56, .maskShift), "ALT": (58, .maskAlternate), "CTRL": (59, .maskControl), "FN": (63, .maskSecondaryFn)
]
let desktopKeyAliases = ["COMMAND": "CMD", "META": "CMD", "SUPER": "CMD", "CONTROL": "CTRL", "OPTION": "ALT",
                         "RETURN": "ENTER", "ESCAPE": "ESC", "SPACEBAR": "SPACE", "LEFT": "ARROWLEFT", "RIGHT": "ARROWRIGHT",
                         "UP": "ARROWUP", "DOWN": "ARROWDOWN", "PAGE_UP": "PAGEUP", "PAGE_DOWN": "PAGEDOWN",
                         "-": "MINUS", "=": "EQUAL", "[": "LEFTBRACKET", "]": "RIGHTBRACKET", "\\": "BACKSLASH",
                         ";": "SEMICOLON", "'": "QUOTE", ",": "COMMA", ".": "PERIOD", "/": "SLASH", "`": "BACKTICK"]
func desktopKey(_ name: String) -> String { let upper = name.uppercased(); return desktopKeyAliases[upper] ?? upper }
func desktopNumber(_ value: Any?, _ field: String) throws -> Double {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else { try desktopFail("INVALID_ARGUMENT", "\(field) must be a finite number.") }
    return number.doubleValue
}
func desktopFields(_ value: [String: Any], allowed: Set<String>) throws {
    if let key = value.keys.first(where: { !allowed.contains($0) }) { try desktopFail("INVALID_ARGUMENT", "Unsupported field: \(key).") }
}
func desktopPoint(_ value: [String: Any], displays: [DesktopDisplay]) throws -> CGPoint {
    let point = try CGPoint(x: desktopNumber(value["x"], "x"), y: desktopNumber(value["y"], "y"))
    guard displays.contains(where: { $0.bounds.contains(point) }) else { try desktopFail("COORDINATE_OUT_OF_BOUNDS", "Coordinates must lie on an active display in global Quartz logical points.") }
    return point
}
struct DesktopStep {
    let type: String
    var point = CGPoint.zero
    var button: CGMouseButton = .left
    var path: [CGPoint] = []
    var scrollX: Int32 = 0
    var scrollY: Int32 = 0
    var keys: [String] = []
    var text = ""
}
func desktopValidate(_ request: [String: Any], displays: [DesktopDisplay]) throws -> (Int32, [DesktopStep]) {
    try desktopFields(request, allowed: ["action", "expectedPid", "steps"])
    let pid = try desktopNumber(request["expectedPid"], "expectedPid")
    guard pid > 0, pid <= Double(Int32.max), pid.rounded() == pid else { try desktopFail("INVALID_ARGUMENT", "expectedPid must be the positive PID from a fresh capture.") }
    guard let entries = request["steps"] as? [[String: Any]], !entries.isEmpty, entries.count <= 32 else { try desktopFail("INVALID_ARGUMENT", "steps must contain 1–32 action objects.") }
    var result: [DesktopStep] = [], textUnits = 0
    for entry in entries {
        guard let type = entry["type"] as? String else { try desktopFail("INVALID_ARGUMENT", "Each step requires a type.") }
        var step = DesktopStep(type: type)
        switch type {
        case "click", "double_click", "move":
            try desktopFields(entry, allowed: type == "move" ? ["type", "x", "y"] : ["type", "x", "y", "button"])
            step.point = try desktopPoint(entry, displays: displays)
            if let supplied = entry["button"] {
                guard let button = supplied as? String else { try desktopFail("INVALID_ARGUMENT", "button must be left, right, wheel, or middle.") }
                switch button { case "left": step.button = .left; case "right": step.button = .right; case "wheel", "middle": step.button = .center; default: try desktopFail("UNSUPPORTED_BUTTON", "Supported mouse buttons: left, right, wheel (middle).") }
            }
        case "scroll":
            try desktopFields(entry, allowed: ["type", "x", "y", "scroll_x", "scroll_y"])
            step.point = try desktopPoint(entry, displays: displays)
            let x = try desktopNumber(entry["scroll_x"], "scroll_x"), y = try desktopNumber(entry["scroll_y"], "scroll_y")
            guard abs(x) <= 2000, abs(y) <= 2000, x.rounded() == x, y.rounded() == y else { try desktopFail("INVALID_ARGUMENT", "Scroll deltas must be integer pixels between -2000 and 2000.") }
            step.scrollX = Int32(x); step.scrollY = Int32(y)
        case "drag":
            try desktopFields(entry, allowed: ["type", "path"])
            guard let points = entry["path"] as? [[String: Any]], points.count >= 2, points.count <= 128 else { try desktopFail("INVALID_ARGUMENT", "drag.path must contain 2–128 points.") }
            step.path = try points.map { point in try desktopFields(point, allowed: ["x", "y"]); return try desktopPoint(point, displays: displays) }
        case "keypress":
            try desktopFields(entry, allowed: ["type", "keys"])
            guard let keys = entry["keys"] as? [String], !keys.isEmpty, keys.count <= 6 else { try desktopFail("INVALID_ARGUMENT", "keys must be one key plus optional CMD, SHIFT, ALT, CTRL, FN modifiers.") }
            step.keys = keys.map(desktopKey)
            guard Set(step.keys).count == step.keys.count else { try desktopFail("INVALID_ARGUMENT", "Duplicate keys/modifier aliases are not allowed.") }
            for key in step.keys where desktopKeyCodes[key] == nil && desktopModifiers[key] == nil { try desktopFail("UNSUPPORTED_KEY", "Unsupported key \(key). Read supportedKeys from status; use type for text.") }
            guard step.keys.filter({ desktopModifiers[$0] == nil }).count == 1 else { try desktopFail("INVALID_ARGUMENT", "A keypress must contain exactly one non-modifier key.") }
            step.keys = step.keys.filter { desktopModifiers[$0] != nil } + step.keys.filter { desktopModifiers[$0] == nil }
        case "type":
            try desktopFields(entry, allowed: ["type", "text"])
            guard let text = entry["text"] as? String, !text.isEmpty, text.utf16.count <= 4096,
                  !text.unicodeScalars.contains(where: { ($0.value < 32 && ![9, 10, 13].contains($0.value)) || $0.value == 127 }) else { try desktopFail("INVALID_ARGUMENT", "text must contain 1–4096 UTF-16 units, without control characters other than newline/tab.") }
            step.text = text; textUnits += text.utf16.count
            guard textUnits <= 8192 else { try desktopFail("INVALID_ARGUMENT", "The request exceeds the 8192 UTF-16 unit text limit.") }
        default: try desktopFail("UNSUPPORTED_ACTION", "Supported actions: click, double_click, move, scroll, drag, keypress, type.")
        }
        result.append(step)
    }
    return (Int32(pid), result)
}
func desktopUnicodeChunks(_ text: String) -> [[UniChar]] {
    var chunks: [[UniChar]] = [], current: [UniChar] = []
    for scalar in text.unicodeScalars {
        let units = Array(String(scalar).utf16)
        if current.count + units.count > 20 { chunks.append(current); current = [] }
        current.append(contentsOf: units)
    }
    if !current.isEmpty { chunks.append(current) }
    return chunks
}

final class DesktopDriver {
    // Narrow injectable system boundaries keep tests from posting any real user input.
    let trusted: () -> Bool
    let postAllowed: () -> Bool
    let frontmost: () -> DesktopApp
    let post: (CGEvent) -> Void
    let pause: (TimeInterval) -> Void
    let cancelled: () -> Bool
    let source = CGEventSource(stateID: .privateState)
    var postedEvents = 0
    var completedSteps = 0
    init(trusted: @escaping () -> Bool = { AXIsProcessTrusted() }, postAllowed: @escaping () -> Bool = { CGPreflightPostEventAccess() }, frontmost: @escaping () -> DesktopApp = desktopFrontmost,
         post: @escaping (CGEvent) -> Void = { $0.post(tap: .cghidEventTap) }, pause: @escaping (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) }, cancelled: @escaping () -> Bool = { desktopInterrupted != 0 }) {
        self.trusted = trusted; self.postAllowed = postAllowed; self.frontmost = frontmost; self.post = post; self.pause = pause; self.cancelled = cancelled
    }
    func check(_ pid: Int32) throws {
        guard !cancelled() else { try desktopFail("CANCELLED", "Desktop control stopped. Capture the current state before retrying; input already posted cannot be undone.") }
        guard frontmost().pid == pid else { try desktopFail("FOREGROUND_CHANGED", "The frontmost app changed. Capture a fresh screenshot before sending more input.") }
    }
    func emit(_ event: CGEvent?) throws {
        guard let event else { try desktopFail("EVENT_CREATION_FAILED", "macOS could not create an input event.") }
        post(event); postedEvents += 1
    }
    func mouse(_ type: CGEventType, _ point: CGPoint, _ button: CGMouseButton = .left, count: Int64 = 1) throws {
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button) else { try desktopFail("EVENT_CREATION_FAILED", "macOS could not create a mouse event.") }
        event.flags = []; event.setIntegerValueField(.mouseEventClickState, value: count); try emit(event)
    }
    func key(_ code: CGKeyCode, down: Bool, flags: CGEventFlags, unicode: [UniChar]? = nil) throws {
        guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { try desktopFail("EVENT_CREATION_FAILED", "macOS could not create a key event.") }
        event.flags = flags
        if let unicode { unicode.withUnsafeBufferPointer { event.keyboardSetUnicodeString(stringLength: unicode.count, unicodeString: $0.baseAddress) } }
        try emit(event)
    }
    func perform(_ steps: [DesktopStep], expectedPid pid: Int32) throws -> [String: Any] {
        guard trusted(), postAllowed() else { try desktopFail("ACCESSIBILITY_REQUIRED", "Allow JARVIS in System Settings → Privacy & Security → Accessibility. This helper does not request permission.") }
        try check(pid)
        for step in steps {
            try check(pid)
            switch step.type {
            case "move": try mouse(.mouseMoved, step.point)
            case "click", "double_click":
                let down: CGEventType = step.button == .left ? .leftMouseDown : step.button == .right ? .rightMouseDown : .otherMouseDown
                let up: CGEventType = step.button == .left ? .leftMouseUp : step.button == .right ? .rightMouseUp : .otherMouseUp
                for click in 1...(step.type == "double_click" ? 2 : 1) {
                    try check(pid); try mouse(down, step.point, step.button, count: Int64(click))
                    // Always release a pressed button even if the click activates another application.
                    pause(0.025); try mouse(up, step.point, step.button, count: Int64(click)); pause(0.045)
                }
            case "scroll":
                try mouse(.mouseMoved, step.point); try check(pid)
                // OpenAI positive deltas mean right/down; Quartz wheel deltas use the opposite sign.
                let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -step.scrollY, wheel2: -step.scrollX, wheel3: 0)
                event?.location = step.point; event?.flags = []; try emit(event)
            case "drag":
                let first = step.path[0]; var last = first
                try mouse(.leftMouseDown, first)
                defer { try? mouse(.leftMouseUp, last) }
                for point in step.path.dropFirst() { try check(pid); last = point; try mouse(.leftMouseDragged, point); pause(0.012) }
            case "keypress":
                var held: [(CGKeyCode, CGEventFlags)] = [], flags = CGEventFlags()
                defer { for (code, modifier) in held.reversed() { flags.remove(modifier); try? key(code, down: false, flags: flags) } }
                for name in step.keys {
                    try check(pid)
                    if let (code, flag) = desktopModifiers[name] { flags.insert(flag); try key(code, down: true, flags: flags); held.append((code, flag)) }
                    else if let code = desktopKeyCodes[name] { try key(code, down: true, flags: flags); pause(0.015); try key(code, down: false, flags: flags) }
                }
            case "type":
                for units in desktopUnicodeChunks(step.text) { try check(pid); try key(0, down: true, flags: [], unicode: units); try key(0, down: false, flags: [], unicode: units); pause(0.008) }
            default: try desktopFail("UNSUPPORTED_ACTION", "Unsupported native action.")
            }
            completedSteps += 1
            pause(0.12)
            if frontmost().pid != pid { break }
        }
        let current = frontmost()
        return ["performed": completedSteps, "remaining": steps.count - completedSteps, "postedEvents": postedEvents,
                "frontmost": current.json, "foregroundChanged": current.pid != pid, "requiresFreshCapture": true]
    }
}

#if !DESKTOP_CONTROL_TESTS
@main struct DesktopControlMain {
    static func main() {
        signal(SIGTERM) { _ in desktopInterrupted = 1 }
        signal(SIGINT) { _ in desktopInterrupted = 1 }
        let driver = DesktopDriver()
        do {
            // Bounded read avoids an unbounded allocation even for malformed clients.
            var data = Data()
            while data.count <= 256000 {
                let chunk = try FileHandle.standardInput.read(upToCount: min(32768, 256001 - data.count)) ?? Data()
                if chunk.isEmpty { break }
                data.append(chunk)
            }
            guard data.count <= 256000, let request = try JSONSerialization.jsonObject(with: data) as? [String: Any], let action = request["action"] as? String else { try desktopFail("INVALID_ARGUMENT", "Expected one JSON request of at most 256000 bytes.") }
            if action == "status" {
                try desktopFields(request, allowed: ["action"])
                let displays = try desktopDisplays()
                var active = desktopFrontmost(); active.location = desktopWindowLocation(active.pid, displays: displays)
                desktopOutput(["ok": true, "result": ["accessibility": AXIsProcessTrusted(), "screen": CGPreflightScreenCaptureAccess(), "postEvents": CGPreflightPostEventAccess(),
                    "frontmost": active.json, "displays": displays.map(\.json),
                    "supportedKeys": desktopKeyCodes.keys.sorted() + desktopModifiers.keys.sorted(), "keyAliases": desktopKeyAliases,
                    "supportedButtons": ["left", "right", "wheel", "middle"], "coordinateSpace": "global-quartz-logical-points"]]); return
            }
            guard action == "perform" else { try desktopFail("UNSUPPORTED_ACTION", "Request action must be status or perform.") }
            let (pid, steps) = try desktopValidate(request, displays: desktopDisplays())
            desktopOutput(["ok": true, "result": try driver.perform(steps, expectedPid: pid)])
        } catch {
            let failure = error as? DesktopFailure
            desktopOutput(["ok": false, "error": ["code": failure?.code ?? "NATIVE_FAILURE", "message": failure?.message ?? error.localizedDescription,
                "performed": driver.completedSteps, "postedEvents": driver.postedEvents, "mayHaveChanged": driver.postedEvents > 0, "requiresFreshCapture": true]])
        }
    }
}
#endif
