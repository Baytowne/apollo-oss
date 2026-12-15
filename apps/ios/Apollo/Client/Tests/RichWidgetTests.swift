import Foundation
import Testing
import WebKit
@testable import Apollo

/// The phone's widget page in real WebKit: its own code runs, and the network is closed to it.
@Suite(.serialized) @MainActor
struct RichWidgetTests {
    private final class Inbox: NSObject, WKScriptMessageHandler {
        var messages: [[String: Any]] = []
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            if let body = message.body as? [String: Any] { messages.append(body) }
        }
    }

    @Test func widgetCodeRunsButCannotReachTheNetwork() async throws {
        let inbox = Inbox()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(inbox, name: "rich")
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 360, height: 400), configuration: config)
        let code = """
        <div id=out style="height:300px">running</div>
        <script>
        var tries = [];
        tries.push(fetch('https://example.com/x').then(function(){return 'fetch:open'}, function(){return 'fetch:blocked'}));
        tries.push(new Promise(function(r){var i=new Image();i.onload=function(){r('img:open')};i.onerror=function(){r('img:blocked')};i.src='https://example.com/p.png'}));
        tries.push(Promise.resolve(typeof RTCPeerConnection === 'undefined' ? 'rtc:blocked' : 'rtc:open'));
        Promise.all(tries).then(function(r){window.webkit.messageHandlers.rich.postMessage({probe: r.join(',')})});
        </script>
        """
        web.loadHTMLString(RichPage.html(.widget, code), baseURL: nil)
        for _ in 0..<100 where !inbox.messages.contains(where: { $0["probe"] != nil }) { try await Task.sleep(for: .milliseconds(100)) }
        let probe = inbox.messages.compactMap { $0["probe"] as? String }.first
        #expect(probe == "fetch:blocked,img:blocked,rtc:blocked")
        #expect(inbox.messages.contains { ($0["height"] as? Double ?? 0) >= 300 }, "reports its height")
        config.userContentController.removeScriptMessageHandler(forName: "rich")
    }
}
