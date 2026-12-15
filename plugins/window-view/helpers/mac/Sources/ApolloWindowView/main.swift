// Apollo window-view helper for macOS: serves one explicitly selected application window, never a display.
import AppKit
import Foundation

signal(SIGPIPE, SIG_IGN)

// CGWindowList and AppKit calls on request threads need the window-server connection opened here on the main thread
// first, or CoreGraphics aborts (CGS_REQUIRE_INIT). Prohibited: the helper never shows a window or activates.
_ = MainActor.assumeIsolated { NSApplication.shared.setActivationPolicy(.prohibited) }

let server = MainActor.assumeIsolated {
    do {
        return try Server(Config(Array(CommandLine.arguments.dropFirst())))
    } catch {
        log("\(error)")
        exit(2)
    }
}
MainActor.assumeIsolated {
    server.start { log("listening on port \($0)") }
}
// The main thread must service the main queue: dispatchMain() hands it to a worker thread, which is not the MainActor.
RunLoop.main.run()
