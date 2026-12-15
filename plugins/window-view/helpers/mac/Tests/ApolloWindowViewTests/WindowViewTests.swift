import CoreGraphics
import Foundation
import IOKit
import Network
import Testing
@testable import ApolloWindowView

@Test func tokenFileMustBePrivateAndStrong() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let path = directory.appendingPathComponent("token").path
    func write(_ text: String, mode: mode_t) throws {
        try Data(text.utf8).write(to: URL(fileURLWithPath: path))
        #expect(chmod(path, mode) == 0)
    }
    let strong = String(repeating: "0123456789abcdef", count: 4)

    #expect(throws: ConfigError.self) { try Config.token(path) }
    try write(strong, mode: 0o644)
    #expect(throws: ConfigError.self) { try Config.token(path) }
    try write("short-token", mode: 0o600)
    #expect(throws: ConfigError.self) { try Config.token(path) }
    try write(String(repeating: "a b ", count: 10), mode: 0o600)
    #expect(throws: ConfigError.self) { try Config.token(path) }
    try write(strong + "\n", mode: 0o600)
    #expect(try Config.token(path) == Array(strong.utf8))
    #expect(throws: ConfigError.self) { try Config.token(directory.path) }
}

@Test func bindAndArgumentsAreExact() throws {
    for wildcardOrName in ["0.0.0.0", "::", "255.255.255.255", "localhost", "mac-mini", ""] {
        #expect(throws: ConfigError.self) { try Config.host(wildcardOrName) }
    }
    for exact in ["127.0.0.1", "198.51.100.58", "::1"] { _ = try Config.host(exact) }
    for arguments in [
        ["--bind", "127.0.0.1", "--port", "47811"],
        ["--bind", "127.0.0.1", "--port", "0", "--token-file", "/dev/null"],
        ["--bind", "127.0.0.1", "--bind", "127.0.0.1", "--port", "47811", "--token-file", "/dev/null"],
        ["--bind", "127.0.0.1", "--port", "47811", "--token-file", "/dev/null", "--display", "1"],
    ] {
        #expect(throws: ConfigError.self) { try Config(arguments) }
    }
}

@Test func windowIdsAreStrict() {
    #expect(WindowID("123-456") == WindowID(number: 123, pid: 456))
    #expect(WindowID("123-456")?.description == "123-456")
    for bad in ["", "123", "123-", "-456", "+1-2", "1-+2", "1-2-3", "0-5", "5-0", "4294967296-1", "1-2147483648", " 1-2", "１-2"] {
        #expect(WindowID(bad) == nil, "\(bad)")
    }
}

@Test func requestParsingFailsClosed() {
    func parsed(_ text: String) -> Parsed { parse(Data(text.utf8)) }
    let get = parsed("GET /snapshot?window=1-2&maxWidth=640 HTTP/1.1\r\nAuthorization: Bearer x\r\n\r\n")
    #expect(get == .request(Request(method: "GET", path: "/snapshot", query: ["window": "1-2", "maxWidth": "640"],
                                    headers: ["authorization": "Bearer x"], body: Data())))
    let post = parsed("POST /control/close HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}")
    #expect(post == .request(Request(method: "POST", path: "/control/close", query: [:], headers: ["content-length": "2"], body: Data("{}".utf8))))

    #expect(parsed("GET /health HTTP/1.1\r\nHost: x\r\n") == .incomplete)
    #expect(parsed("POST /control/close HTTP/1.1\r\nContent-Length: 5\r\n\r\n{}") == .incomplete)
    for bad in [
        "GET /health HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n",
        "GET /health HTTP/1.1\r\nAuthorization: Bearer a\r\nauthorization: Bearer b\r\n\r\n",
        "GET /snapshot?window=1-2&window=3-4 HTTP/1.1\r\n\r\n",
        "POST /control/close HTTP/1.1\r\nContent-Length: 1\r\n\r\n{}",
        "POST /control/close HTTP/1.1\r\nContent-Length: -1\r\n\r\n",
        "GET  /health HTTP/1.1\r\n\r\n",
        "GET http://x/health HTTP/1.1\r\n\r\n",
        "GET /health HTTP/2\r\n\r\n",
        "GET /health HTTP/1.1\r\nno-colon\r\n\r\n",
    ] {
        #expect(parsed(bad) == .failure(.invalid), "\(bad)")
    }
    #expect(parsed("POST /control/input HTTP/1.1\r\nContent-Length: 16385\r\n\r\n") == .failure(Failure(413, "too-large")))
    #expect(parsed("GET /health HTTP/1.1\r\nX: " + String(repeating: "a", count: maxHeadBytes)) == .failure(.invalid))
}

@Test func leasesAreBoundedExclusiveAndExpire() throws {
    var leases = Leases()
    let start = ContinuousClock.now
    let window = WindowID(number: 7, pid: 9)
    let first = try leases.open(window, now: start)
    #expect(first.token.count == 64 && first.token.allSatisfy { "0123456789abcdef".contains($0) })
    #expect(abs(first.expiresAt.timeIntervalSinceNow - 60) < 5)

    #expect(throws: Failure(403, "lease-invalid")) { try leases.use(String(repeating: "0", count: 64), seq: 1, now: start) }
    #expect(try leases.use(first.token, seq: 1, now: start) == window)
    #expect(throws: Failure(409, "stale-seq")) { try leases.use(first.token, seq: 1, now: start) }
    #expect(try leases.use(first.token, seq: 7, now: start + .seconds(59)) == window)
    #expect(throws: Failure(409, "stale-seq")) { try leases.use(first.token, seq: 6, now: start) }
    #expect(throws: Failure(403, "lease-invalid")) { try leases.use(first.token, seq: 8, now: start + .seconds(60)) }

    let live = try (0..<4).map { _ in try leases.open(window, now: start) }
    #expect(throws: Failure(429, "too-many-leases")) { try leases.open(window, now: start) }
    leases.close(live[0].token)
    leases.close(live[0].token)
    #expect(throws: Failure(403, "lease-invalid")) { try leases.use(live[0].token, seq: 1, now: start) }
    _ = try leases.open(window, now: start)
    #expect(try leases.use(live[1].token, seq: 1, now: start) == window)
    _ = try leases.open(window, now: start + .seconds(61))
}

@Test func inputEventsAreBounded() throws {
    func event(_ json: String) throws(Failure) -> InputEvent {
        try InputEvent(try? JSONSerialization.jsonObject(with: Data(json.utf8)))
    }
    #expect(try event(#"{"type":"click","x":0,"y":1,"button":"left"}"#) == .click(x: 0, y: 1, right: false))
    #expect(try event(#"{"type":"click","x":0.5,"y":0.25,"button":"right"}"#) == .click(x: 0.5, y: 0.25, right: true))
    #expect(try event(#"{"type":"scroll","x":1,"y":0,"deltaY":-10}"#) == .scroll(x: 1, y: 0, lines: -10))
    #expect(try event(#"{"type":"key","key":"ArrowUp"}"#) == .key(126))
    #expect(try event(#"{"type":"text","text":"héllo 👍🏽"}"#) == .text([Array("héllo 👍🏽".utf16)]))
    for bad in [
        #"{"type":"click","x":1.01,"y":0,"button":"left"}"#,
        #"{"type":"click","x":-0.01,"y":0,"button":"left"}"#,
        #"{"type":"click","x":true,"y":0,"button":"left"}"#,
        #"{"type":"click","x":"0.5","y":0,"button":"left"}"#,
        #"{"type":"click","x":0,"y":0,"button":"middle"}"#,
        #"{"type":"click","x":0,"y":0,"button":"left","count":2}"#,
        #"{"type":"click","x":0,"y":0}"#,
        #"{"type":"scroll","x":0,"y":0,"deltaY":0}"#,
        #"{"type":"scroll","x":0,"y":0,"deltaY":11}"#,
        #"{"type":"scroll","x":0,"y":0,"deltaY":1.5}"#,
        #"{"type":"scroll","x":0,"y":0,"deltaY":1,"display":"1"}"#,
        #"{"type":"key","key":"F1"}"#,
        #"{"type":"key","key":"Enter","modifiers":["cmd"]}"#,
        #"{"type":"text","text":""}"#,
        #"{"type":"text","text":"ls\u0003"}"#,
        #"{"type":"text","text":"line\n"}"#,
        #"{"type":"drag","x":0,"y":0}"#,
        #"["click"]"#,
    ] {
        #expect(throws: Failure.invalid, "\(bad)") { try event(bad) }
    }
    #expect(InputEvent.chunks(String(repeating: "x", count: 1000))?.count == 50)
    #expect(InputEvent.chunks(String(repeating: "x", count: 1001)) == nil)
}

@Test func textChunksFitOneKeyboardEventAndKeepCharactersWhole() throws {
    let text = String(repeating: "a", count: 18) + "👍🏽" + "👨‍👩‍👧‍👦" + "z"
    let chunks = try #require(InputEvent.chunks(text))
    #expect(chunks.allSatisfy { $0.count <= 20 })
    #expect(chunks.map { String(utf16CodeUnits: $0, count: $0.count) }.joined() == text)
    #expect(chunks.map { String(utf16CodeUnits: $0, count: $0.count) } == [String(repeating: "a", count: 18), "👍🏽👨‍👩‍👧‍👦z"])
}

@Test func snapshotsScaleDownOnlyAndNeverExceedOneMebibyte() throws {
    #expect(scaledSize(width: 3000, height: 2000, maxWidth: 1280) == (1280, 853))
    #expect(scaledSize(width: 800, height: 600, maxWidth: 1280) == (800, 600))
    // Random noise is JPEG's worst case: a frame that cannot fit at the lowest quality is refused, never sent oversized.
    #expect(try jpegData(noise(width: 1280, height: 800)).count <= 1 << 20)
    #expect(throws: Failure(413, "too-large")) { try jpegData(noise(width: 3840, height: 2400)) }
}

@Test func framesWithoutAnyAlphaAreBlankButBlackIsContent() throws {
    #expect(isBlank(try bitmap(64, 48, .premultipliedLast) { _ in }))
    #expect(!isBlank(try bitmap(64, 48, .noneSkipLast) { _ in }))
    #expect(!isBlank(try bitmap(64, 48, .premultipliedLast) {
        $0.setFillColor(gray: 1, alpha: 0.05)
        $0.fill(CGRect(x: 63, y: 47, width: 1, height: 1))
    }))
}

@Test func listMetadataIsClippedByScalarsWithoutSplittingSurrogatePairs() {
    #expect(clipped("Safari", 150) == "Safari")
    let astral = clipped(String(repeating: "𝒜", count: 151), 150)
    #expect(astral.unicodeScalars.count == 150 && astral.utf16.count == 300)
    #expect(clipped(String(repeating: "a", count: 299) + "👍🏽", 300) == String(repeating: "a", count: 299) + "👍")
}

private func bitmap(_ width: Int, _ height: Int, _ alpha: CGImageAlphaInfo, _ draw: (CGContext) -> Void) throws -> CGImage {
    let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                         space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: alpha.rawValue))
    draw(context)
    return try #require(context.makeImage())
}

private func noise(width: Int, height: Int) throws -> CGImage {
    try bitmap(width, height, .noneSkipLast) { arc4random_buf($0.data, width * height * 4) }
}

/// An inert, titled 48 pt window `argv[0]` points right of the visible frame's bottom-left corner. It prints its window
/// number, hides on the first stdin line and exits on the second.
private let inertWindowScript = """
    function run(argv) {
        ObjC.import('AppKit');
        $.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
        const visible = $.NSScreen.mainScreen.visibleFrame;
        const frame = $.NSMakeRect(visible.origin.x + Number(argv[0]), visible.origin.y, 48, 48);
        const w = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(frame, $.NSWindowStyleMaskTitled, $.NSBackingStoreBuffered, false);
        const settle = () => $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.3));
        const say = (s) => $.NSFileHandle.fileHandleWithStandardOutput.writeData($(s + '\\n').dataUsingEncoding($.NSUTF8StringEncoding));
        const next = () => $.NSFileHandle.fileHandleWithStandardInput.availableData;
        w.title = 'Apollo window-view test';
        w.orderFrontRegardless;
        settle();
        say(String(w.windowNumber));
        next();
        w.orderOut(null);
        settle();
        say('hidden');
        next();
    }
    """

/// A synthetic window owned by its own process, so it is another application's window: never activated, never captured.
private final class InertWindow {
    private let process = Process()
    private let commands = Pipe()
    private let replies = Pipe()
    let id: WindowID

    init(offset: Int) throws {
        process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        process.arguments = ["-l", "JavaScript", "-e", inertWindowScript, String(offset)]
        process.standardInput = commands
        process.standardOutput = replies
        try process.run()
        let number = String(decoding: replies.fileHandleForReading.availableData, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        id = WindowID(number: try #require(CGWindowID(number)), pid: process.processIdentifier)
    }

    func hide() -> String {
        commands.fileHandleForWriting.write(Data("hide\n".utf8))
        return String(decoding: replies.fileHandleForReading.availableData, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func close() throws {
        try commands.fileHandleForWriting.close()
        process.waitUntilExit()
    }

    deinit {
        if process.isRunning { process.terminate() }
    }
}

/// Whether the console session is locked. Read from the IO registry, which answers outside the GUI session too.
private func consoleLocked() -> Bool {
    let root = IORegistryGetRootEntry(kIOMainPortDefault)
    defer { IOObjectRelease(root) }
    let users = IORegistryEntryCreateCFProperty(root, "IOConsoleUsers" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue()
    return (users as? [[String: Any]])?.contains { $0["CGSSessionScreenIsLocked"] as? Bool == true } ?? false
}

/// Input targets resolve against the live window server without any privacy grant: another owner, a point covered by
/// another app's window, the lock screen or outside the window's rounded shape, and a hidden or closed window all fail
/// closed.
@MainActor
@Test func inputTargetsOnlyTheLiveUncoveredWindow() throws {
    let target = try InertWindow(offset: 0)
    let frame = try Control.resolve(target.id)
    #expect(frame.width == 48)
    #expect(throws: Failure(404, "window-not-found")) { try Control.resolve(WindowID(number: target.id.number, pid: target.id.pid + 1)) }
    #expect(throws: Failure(404, "window-not-found")) { try Control.resolve(WindowID(number: target.id.number + 1_000_000, pid: target.id.pid)) }

    if consoleLocked() {
        // The lock screen lies over every window.
        #expect(throws: Failure(409, "window-occluded")) { try Control.pointer(target.id, frame, 0.5, 0.5) }
    } else {
        #expect(frame.contains(try Control.pointer(target.id, frame, 0.5, 0.5)))
        // A click on the transparent rounded corner would land on whatever lies behind it.
        #expect(throws: Failure(409, "window-occluded")) { try Control.pointer(target.id, frame, 0, 0) }
        let cover = try InertWindow(offset: 24)
        #expect(throws: Failure(409, "window-occluded")) { try Control.pointer(target.id, frame, 0.9, 0.5) }
        _ = try Control.pointer(target.id, frame, 0.1, 0.5)
        try cover.close()
        _ = try Control.pointer(target.id, frame, 0.9, 0.5)
    }

    #expect(target.hide() == "hidden")
    #expect(throws: Failure(409, "window-hidden")) { try Control.resolve(target.id) }
    try target.close()
    #expect(throws: Failure(404, "window-not-found")) { try Control.resolve(target.id) }
}

/// The real listener on loopback. Responses that depend on macOS privacy grants are asserted against the grants this
/// process actually has; over SSH none are granted, so capture and control must refuse.
@MainActor
@Test func serverAuthenticatesRoutesStrictlyAndFailsClosed() async throws {
    let token = String(repeating: "k", count: 48)
    let server = try Server(Config(host: .ipv4(.loopback), port: .any, token: Array(token.utf8)))
    let port = await withCheckedContinuation { ready in server.start { ready.resume(returning: $0) } }
    func call(_ method: String, _ path: String, auth: String? = "Bearer " + token, body: String? = nil) async throws -> (Int, String?) {
        var request = URLRequest(url: try #require(URL(string: "http://127.0.0.1:\(port)\(path)")))
        request.httpMethod = method
        request.setValue(auth, forHTTPHeaderField: "Authorization")
        request.httpBody = body.map { Data($0.utf8) }
        let (data, response) = try await URLSession.shared.data(for: request)
        let http = try #require(response as? HTTPURLResponse)
        #expect(http.value(forHTTPHeaderField: "Cache-Control") == "no-store")
        let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        return (http.statusCode, json?["error"] as? String ?? json?["permission"] as? String)
    }

    for auth in [nil, "Bearer " + token + "k", "bearer " + token, "Bearer " + String(token.dropLast()), token] {
        #expect(try await call("GET", "/health", auth: auth) == (401, "unauthorized"))
    }
    #expect(try await call("GET", "/nope", auth: nil) == (401, "unauthorized"))
    let capture = Capture.allowed
    #expect(try await call("GET", "/health") == (200, capture ? "granted" : "denied"))
    #expect(try await call("GET", "/health?verbose=1") == (400, "invalid-request"))
    #expect(try await call("POST", "/health") == (405, "method-not-allowed"))
    #expect(try await call("GET", "/displays") == (404, "not-found"))
    #expect(try await call("GET", "/stream") == (404, "not-found"))

    #expect(try await call("GET", "/windows").0 == (capture ? 200 : 403))
    for query in ["window=1-1&maxWidth=63", "window=1-1&maxWidth=3841", "window=1-1&maxWidth=wide", "window=desktop", "maxWidth=640",
                  "window=1-1&display=1"] {
        #expect(try await call("GET", "/snapshot?" + query) == (400, "invalid-request"), "\(query)")
    }
    #expect(try await call("GET", "/snapshot?window=4294967295-1") == (capture ? (404, "window-not-found") : (403, "permission-denied")))

    let refusal: String
    do {
        try Control.requireInput()
        refusal = "window-not-found"
    } catch {
        refusal = error.code
    }
    #expect(try await call("POST", "/control/open", body: #"{"window":"4294967295-1"}"#).1 == refusal)
    #expect(try await call("POST", "/control/open", body: #"{"window":"4294967295-1","force":true}"#) == (400, "invalid-request"))
    let input = #"{"token":"\#(String(repeating: "0", count: 64))","seq":1,"event":{"type":"key","key":"Enter"}}"#
    #expect(try await call("POST", "/control/input", body: input) == (403, "lease-invalid"))
    #expect(try await call("POST", "/control/input", body: input.replacingOccurrences(of: #""seq":1"#, with: #""seq":0"#)) == (400, "invalid-request"))
    #expect(try await call("POST", "/control/close", body: #"{"token":"unknown"}"#) == (200, nil))
}

private final class TestBundle {}

/// The shipped executable as its own process: unsafe startup is refused, and its run loop serves the contract.
@Test func executableRefusesUnsafeStartupAndServes() async throws {
    let binary = Bundle(for: TestBundle.self).bundleURL.deletingLastPathComponent().appendingPathComponent("apollo-window-view")
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let tokenFile = directory.appendingPathComponent("token")
    let token = String(repeating: "f", count: 64)
    try Data(token.utf8).write(to: tokenFile)
    #expect(chmod(tokenFile.path, 0o600) == 0)
    let port = freeLoopbackPort()
    func helper(bind: String) throws -> (Process, Pipe) {
        let process = Process()
        process.executableURL = binary
        process.arguments = ["--bind", bind, "--port", "\(port)", "--token-file", tokenFile.path]
        let log = Pipe()
        process.standardError = log
        try process.run()
        return (process, log)
    }

    let (wildcard, _) = try helper(bind: "0.0.0.0")
    wildcard.waitUntilExit()
    #expect(wildcard.terminationStatus == 2)

    let (process, log) = try helper(bind: "127.0.0.1")
    defer { process.terminate() }
    #expect(String(decoding: log.fileHandleForReading.availableData, as: UTF8.self) == "apollo-window-view: listening on port \(port)\n")
    var request = URLRequest(url: try #require(URL(string: "http://127.0.0.1:\(port)/health")))
    request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
    let (data, response) = try await URLSession.shared.data(for: request)
    #expect((response as? HTTPURLResponse)?.statusCode == 200)
    let health = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    #expect(health["ok"] as? Bool == true && health["platform"] as? String == "macos")
}

/// A free loopback port below the ephemeral range, so no other socket in these parallel tests can take it before the
/// helper binds it.
private func freeLoopbackPort() -> UInt16 {
    while true {
        let port = UInt16.random(in: 20_000..<30_000)
        let socket = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        defer { close(socket) }
        var address = sockaddr_in()
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let bound = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(socket, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 }
        }
        if bound { return port }
    }
}
