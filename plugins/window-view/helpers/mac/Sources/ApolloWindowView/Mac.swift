import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

struct WindowRow: Sendable {
    let id: WindowID
    let app: String
    let title: String
    let width: Int
    let height: Int

    var json: [String: Any] { ["id": id.description, "app": app, "title": title, "width": width, "height": height] }
}

/// At most `limit` Unicode scalars, so a surrogate pair is never split.
func clipped(_ text: String, _ limit: Int) -> String {
    String(text.unicodeScalars.prefix(limit))
}

/// ScreenCaptureKit, one desktop-independent window at a time. There is no display capture path.
enum Capture {
    /// Preflight only: the helper never prompts.
    static var allowed: Bool { CGPreflightScreenCaptureAccess() }

    /// Up to 100 visible, normal-level windows of other named apps, front-most first, sizes in pixels. Untitled windows
    /// are skipped; app names are clipped to 150 scalars and titles to 300.
    static func windows() async throws(Failure) -> [WindowRow] {
        var rows: [CGWindowID: WindowRow] = [:]
        for window in try await content().windows {
            guard window.isOnScreen, let id = selectable(window), let title = window.title, !title.isEmpty,
                  let app = window.owningApplication?.applicationName, !app.isEmpty else { continue }
            let scale = CGFloat(SCContentFilter(desktopIndependentWindow: window).pointPixelScale)
            rows[window.windowID] = WindowRow(id: id, app: clipped(app, 150), title: clipped(title, 300),
                                              width: Int((window.frame.width * scale).rounded()),
                                              height: Int((window.frame.height * scale).rounded()))
        }
        return Array(serverWindows(.optionOnScreenOnly).compactMap { rows[$0.number] }.prefix(100))
    }

    /// The selected window alone, without shadow or cursor, scaled down to `maxWidth`.
    static func jpeg(_ id: WindowID, maxWidth: Int) async throws(Failure) -> Data {
        guard let window = try await content().windows.first(where: { $0.windowID == id.number }), selectable(window) == id else {
            throw Failure(404, "window-not-found")
        }
        guard window.isOnScreen else { throw Failure(409, "window-hidden") }
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let scale = Double(filter.pointPixelScale)
        let config = SCStreamConfiguration()
        (config.width, config.height) = scaledSize(width: window.frame.width * scale, height: window.frame.height * scale, maxWidth: maxWidth)
        config.scalesToFit = true
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        let image: CGImage
        do {
            image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        } catch {
            throw allowed ? Failure(500, "capture-failed") : Failure(403, "permission-denied")
        }
        guard !isBlank(image) else { throw Failure(409, "window-hidden") }
        return try jpegData(image)
    }

    /// Normal level and owned by an app other than this helper.
    private static func selectable(_ window: SCWindow) -> WindowID? {
        guard window.windowLayer == 0, let pid = window.owningApplication?.processID, pid != getpid(),
              window.frame.width >= 1, window.frame.height >= 1 else { return nil }
        return WindowID(number: window.windowID, pid: pid)
    }

    private static func content() async throws(Failure) -> SCShareableContent {
        guard allowed else { throw Failure(403, "permission-denied") }
        do {
            return try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        } catch {
            throw allowed ? Failure(500, "capture-failed") : Failure(403, "permission-denied")
        }
    }
}

/// Scales down to `maxWidth`, never up.
func scaledSize(width: Double, height: Double, maxWidth: Int) -> (Int, Int) {
    let scale = min(1, Double(maxWidth) / width)
    return (max(1, Int((width * scale).rounded())), max(1, Int((height * scale).rounded())))
}

/// No pixel carries any alpha: the window server had nothing to show. That is reported as hidden, never sent as a
/// black JPEG; an opaque black window still has pixels.
func isBlank(_ image: CGImage) -> Bool {
    guard let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    // Premultiplied, so a pixel with zero alpha is four zero bytes.
    return !UnsafeRawBufferPointer(start: context.data, count: image.width * image.height * 4).contains { $0 != 0 }
}

/// JPEG at the highest quality step that fits 1 MiB.
func jpegData(_ image: CGImage) throws(Failure) -> Data {
    for quality in [0.8, 0.6, 0.4, 0.25] {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw Failure(500, "capture-failed")
        }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw Failure(500, "capture-failed") }
        if data.length <= 1 << 20 { return data as Data }
    }
    throw Failure(413, "too-large")
}

/// Input into the leased window only. Focus is never moved programmatically: a click activates the window exactly
/// as a physical click would, and keys are only sent to the window that already has focus.
@MainActor
enum Control {
    private static let source = CGEventSource(stateID: .hidSystemState)
    private static let systemWide: AXUIElement = {
        let element = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(element, 0.5)
        return element
    }()

    /// Capture first, so a window the owner cannot see is never driven; then Accessibility, event posting and an
    /// unlocked console session.
    static func requireInput() throws(Failure) {
        guard Capture.allowed else { throw Failure(403, "permission-denied") }
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        guard AXIsProcessTrusted(), CGPreflightPostEventAccess(), session?[kCGSessionOnConsoleKey as String] as? Bool == true,
              session?["CGSSessionScreenIsLocked"] as? Bool != true else { throw Failure(403, "input-denied") }
    }

    /// The window's frame in global points, as the window server reports it now.
    static func resolve(_ id: WindowID) throws(Failure) -> CGRect {
        guard let window = serverWindows(.optionAll).first(where: { $0.number == id.number }), window.pid == id.pid,
              window.pid != getpid(), window.layer == 0 else { throw Failure(404, "window-not-found") }
        guard window.onScreen else { throw Failure(409, "window-hidden") }
        return window.bounds
    }

    static func send(_ event: InputEvent, to id: WindowID) throws(Failure) {
        let frame = try resolve(id)
        switch event {
        case let .click(x, y, right):
            let point = try pointer(id, frame, x, y)
            for type: CGEventType in right ? [.rightMouseDown, .rightMouseUp] : [.leftMouseDown, .leftMouseUp] {
                try post(CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: right ? .right : .left))
            }
        case let .scroll(x, y, lines):
            let point = try pointer(id, frame, x, y)
            try post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left))
            try post(CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 1, wheel1: -lines, wheel2: 0, wheel3: 0), at: point)
        case let .key(code):
            try requireFocus(id, frame)
            try press(code, nil, id.pid)
        case let .text(chunks):
            try requireFocus(id, frame)
            for chunk in chunks { try press(0, chunk, id.pid) }
        }
    }

    /// The screen point for a normalized position, if a mouse-down there would hit this window. Half a point inward,
    /// so x and y of 1 stay inside the frame.
    static func pointer(_ id: WindowID, _ frame: CGRect, _ x: Double, _ y: Double) throws(Failure) -> CGPoint {
        let point = CGPoint(x: frame.minX + 0.5 + x * max(0, frame.width - 1), y: frame.minY + 0.5 + y * max(0, frame.height - 1))
        guard windowNumber(at: point) == Int(id.number) else { throw Failure(409, "window-occluded") }
        return point
    }

    /// The window a mouse-down at `point` would hit. AppKit asks the window server, which sees every app's windows and
    /// skips click-through overlays. It uses the application connection main.swift opens at startup.
    private static func windowNumber(at point: CGPoint) -> Int {
        let flipped = NSPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).height - point.y)
        return NSWindow.windowNumber(at: flipped, belowWindowWithWindowNumber: 0)
    }

    /// The focused app's focused window has this frame and is the app's frontmost normal window.
    private static func requireFocus(_ id: WindowID, _ frame: CGRect) throws(Failure) {
        var pid: pid_t = 0
        guard let app = element(systemWide, kAXFocusedApplicationAttribute), AXUIElementGetPid(app, &pid) == .success, pid == id.pid,
              let focused = element(app, kAXFocusedWindowAttribute), let rect = axFrame(focused),
              abs(rect.minX - frame.minX) <= 1, abs(rect.minY - frame.minY) <= 1,
              abs(rect.width - frame.width) <= 1, abs(rect.height - frame.height) <= 1,
              serverWindows(.optionOnScreenOnly).first(where: { $0.pid == id.pid && $0.layer == 0 })?.number == id.number
        else { throw Failure(409, "window-not-focused") }
    }

    /// Posts to the target process only, so a focus change after the check cannot redirect keys to another app.
    private static func press(_ code: CGKeyCode, _ text: [UniChar]?, _ pid: pid_t) throws(Failure) {
        for down in [true, false] {
            let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
            if let text { event?.keyboardSetUnicodeString(stringLength: text.count, unicodeString: text) }
            try post(event, to: pid)
        }
    }

    /// No modifiers ever: a key held on the Mac must not turn remote input into a shortcut.
    private static func post(_ event: CGEvent?, at point: CGPoint? = nil, to pid: pid_t? = nil) throws(Failure) {
        guard let event else { throw Failure(500, "input-failed") }
        event.flags = []
        if let point { event.location = point }
        if let pid { event.postToPid(pid) } else { event.post(tap: .cghidEventTap) }
    }

    private static func element(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let value,
              CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    private static func axFrame(_ element: AXUIElement) -> CGRect? {
        var position: CFTypeRef?
        var size: CFTypeRef?
        var rect = CGRect.zero
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &position) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &size) == .success,
              let position, let size, CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID(),
              AXValueGetValue(position as! AXValue, .cgPoint, &rect.origin),
              AXValueGetValue(size as! AXValue, .cgSize, &rect.size) else { return nil }
        return rect
    }
}

/// A window-server record. Bounds and owners need no capture permission.
struct ServerWindow {
    let number: CGWindowID
    let pid: pid_t
    let layer: Int
    let bounds: CGRect
    let onScreen: Bool
}

/// Window-server records; on-screen listings run front to back. `.optionAll` is the only listing that keeps off-screen
/// windows, so hidden and gone stay distinguishable.
func serverWindows(_ option: CGWindowListOption) -> [ServerWindow] {
    let list = CGWindowListCopyWindowInfo(option, kCGNullWindowID) as? [[String: Any]] ?? []
    return list.compactMap { info in
        guard let number = info[kCGWindowNumber as String] as? CGWindowID, let pid = info[kCGWindowOwnerPID as String] as? pid_t,
              let layer = info[kCGWindowLayer as String] as? Int, let bounds = info[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
        return ServerWindow(number: number, pid: pid, layer: layer, bounds: rect, onScreen: info[kCGWindowIsOnscreen as String] as? Bool ?? false)
    }
}
