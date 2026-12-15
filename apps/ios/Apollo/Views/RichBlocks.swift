import Charts
import SwiftUI
import WebKit

// Rich reply blocks on the phone: charts drawn natively with Swift Charts, display math and Mermaid diagrams drawn by
// the KaTeX and Mermaid copies bundled in Resources/Rich, inside a locked-down web view (no network, no stored data,
// no navigation). A block that cannot be drawn shows why, with its source.

// MARK: - Charts

struct RichChartView: View {
    let source: String
    @State private var showSource = false

    private static let colors: [Color] = [
        Color(red: 0.43, green: 0.66, blue: 1.0), Color(red: 0.95, green: 0.65, blue: 0.35), Color(red: 0.39, green: 0.75, blue: 0.54),
        Color(red: 0.90, green: 0.45, blue: 0.45), Color(red: 0.70, green: 0.62, blue: 0.86), Color(red: 0.30, green: 0.82, blue: 0.88),
        Color(red: 0.94, green: 0.82, blue: 0.39), Color(red: 0.63, green: 0.53, blue: 0.50),
    ]

    var body: some View {
        switch ChartSpec.parse(source) {
        case .failure(let error):
            RichFallback(message: "Chart didn't render: \(error.message)", source: source, language: "chart")
        case .success(let spec):
            if showSource {
                RichSource(source: source, language: "chart") { showSource = false }
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .firstTextBaseline) {
                        if let title = spec.title { Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.primary) }
                        Spacer(minLength: 8)
                        Button("Source") { showSource = true }.font(.caption).foregroundStyle(Palette.secondary)
                    }
                    chart(spec).frame(height: spec.kind == .pie ? 240 : 220)
                }
                .padding(12)
                .background(Palette.inset, in: .rect(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.hairline, lineWidth: 1))
                .accessibilityElement(children: .contain)
                .accessibilityLabel(spec.title ?? "\(spec.kind.rawValue) chart")
            }
        }
    }

    private struct Point: Identifiable {
        let id: Int
        let series: String
        let label: String
        let value: Double
    }

    private func names(_ spec: ChartSpec) -> [String] {
        spec.series.enumerated().map { $1.name.isEmpty ? "Series \($0 + 1)" : $1.name }
    }

    private func points(_ spec: ChartSpec) -> [Point] {
        let names = names(spec)
        return spec.series.enumerated().flatMap { s, series in
            series.values.enumerated().map { i, value in
                Point(id: s * ChartSpec.maxPoints + i, series: names[s], label: spec.labels[i], value: value)
            }
        }
    }

    @ViewBuilder private func chart(_ spec: ChartSpec) -> some View {
        let points = points(spec)
        if spec.kind == .pie {
            Chart(points) { p in
                SectorMark(angle: .value("Value", p.value), angularInset: 1)
                    .foregroundStyle(by: .value("Label", p.label))
            }
            .chartForegroundStyleScale(domain: spec.labels, range: Array(Self.colors.prefix(max(1, spec.labels.count))).cycled(to: spec.labels.count))
            .chartLegend(position: .bottom)
        } else {
            let names = names(spec)
            Chart(points) { p in
                if spec.kind == .bar {
                    BarMark(x: .value("Label", p.label), y: .value("Value", p.value))
                        .foregroundStyle(by: .value("Series", p.series))
                        .position(by: .value("Series", p.series))
                } else {
                    LineMark(x: .value("Label", p.label), y: .value("Value", p.value))
                        .foregroundStyle(by: .value("Series", p.series))
                    PointMark(x: .value("Label", p.label), y: .value("Value", p.value))
                        .foregroundStyle(by: .value("Series", p.series))
                }
            }
            .chartForegroundStyleScale(domain: names, range: Array(Self.colors.prefix(names.count)))
            .chartLegend(names.count > 1 ? .visible : .hidden)
            .chartYAxis {
                AxisMarks { value in
                    AxisGridLine()
                    AxisValueLabel { if let v = value.as(Double.self) { Text(Self.format(v, unit: spec.unit)) } }
                }
            }
        }
    }

    static func format(_ value: Double, unit: String?) -> String {
        let number = abs(value) >= 1000 ? value.formatted(.number.precision(.fractionLength(0))) : value.formatted(.number.precision(.fractionLength(0...2)))
        return number + (unit ?? "")
    }
}

private extension Array {
    /// Repeats the elements until there are `count` of them (more slices than colours).
    func cycled(to count: Int) -> [Element] {
        guard !isEmpty else { return [] }
        return (0..<count).map { self[$0 % self.count] }
    }
}

// MARK: - Fallback and source

private struct RichFallback: View {
    let message: String
    let source: String
    let language: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(message).font(.footnote).foregroundStyle(Palette.approval).fixedSize(horizontal: false, vertical: true)
            CodeBlock(text: source, title: language, language: language)
        }
    }
}

private struct RichSource: View {
    let source: String
    let language: String
    let back: () -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            CodeBlock(text: source, title: language, language: language)
            Button(language == "mermaid" ? "Show diagram" : "Show chart", action: back).font(.caption).foregroundStyle(Palette.secondary)
        }
    }
}

// MARK: - Math, diagrams and widgets (bundled KaTeX and Mermaid; widget code inline)

struct RichWebBlock: View {
    enum Kind: Equatable { case math, diagram, widget }
    let kind: Kind
    let source: String
    @State private var height: CGFloat = 40
    @State private var failure: String?
    @State private var showSource = false
    @State private var running = false

    private var language: String { kind == .math ? "math" : kind == .diagram ? "mermaid" : "widget" }

    var body: some View {
        if let failure {
            RichFallback(message: "\(kind == .math ? "Formula didn't render" : kind == .diagram ? "Diagram didn't render" : "Widget error"): \(failure)", source: source, language: language)
        } else if showSource {
            RichSource(source: source, language: language) { showSource = false }
        } else if kind == .widget {
            widget
        } else {
            let web = RichWebView(html: RichPage.html(kind, source), height: $height, failure: $failure)
                .frame(height: height)
                .frame(maxWidth: .infinity)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(kind == .math ? "Formula: \(source)" : "Diagram")
            if kind == .diagram {
                // A header row like the chart's, so the control never sits on top of the drawing.
                VStack(alignment: .trailing, spacing: 6) {
                    Button("Source") { showSource = true }.font(.caption).foregroundStyle(Palette.secondary)
                    web
                }
                .padding(12)
                .background(Palette.inset, in: .rect(cornerRadius: 12))
            } else {
                web
            }
        }
    }
}

extension RichWebBlock {
    /// Runs only when the owner taps Run; Stop throws the page away.
    @ViewBuilder var widget: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                Text("Interactive widget · sandboxed, no network").font(.caption).foregroundStyle(Palette.secondary)
                Spacer(minLength: 8)
                if running {
                    Button("Stop") { running = false }.font(.caption)
                } else if source.count <= RichPage.maxWidgetChars {
                    Button("Run") { height = 120; running = true }.font(.caption.weight(.semibold)).buttonStyle(.borderedProminent)
                }
                Button("Source") { running = false; showSource = true }.font(.caption).foregroundStyle(Palette.secondary)
            }
            if source.count > RichPage.maxWidgetChars {
                Text("Widget not run: it is over \(RichPage.maxWidgetChars.formatted()) characters").font(.footnote).foregroundStyle(Palette.approval)
            } else if running {
                RichWebView(html: RichPage.html(.widget, source), height: $height, failure: $failure, widget: true)
                    .frame(height: height)
                    .frame(maxWidth: .infinity)
            }
        }
        .padding(12)
        .background(Palette.inset, in: .rect(cornerRadius: 12))
    }
}

/// The page a rich block draws in. Its script reads only the block's text (a JSON string literal) and the bundled
/// libraries; the CSP allows nothing else to load, and it can only report its height or an error.
enum RichPage {
    static let maxWidgetChars = 200_000

    static func html(_ kind: RichWebBlock.Kind, _ source: String) -> String {
        if kind == .widget { return widgetHTML(source) }
        let literal = jsonString(source)
        let csp = "default-src 'none'; script-src apollo-rich: 'unsafe-inline'; style-src apollo-rich: 'unsafe-inline'; font-src apollo-rich:; img-src data:"
        let library = kind == .math ? "<link rel=\"stylesheet\" href=\"katex.min.css\"><script src=\"katex.min.js\"></script>" : "<script src=\"mermaid.min.js\"></script>"
        let draw = kind == .math
            ? "katex.render(src, out, {displayMode: true, throwOnError: false, trust: false, strict: 'ignore', maxSize: 20, maxExpand: 500}); size();"
            : """
              mermaid.initialize({startOnLoad: false, securityLevel: 'strict', theme: 'dark', htmlLabels: false, flowchart: {htmlLabels: false}, maxTextSize: 50000});
              mermaid.render('d', src).then(function (r) { out.innerHTML = r.svg; size(); }, fail);
              """
        return """
        <!doctype html><html><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
        <meta http-equiv="Content-Security-Policy" content="\(csp)">
        <style>html,body{margin:0;padding:0;background:transparent;color:#F5F0E8;font:17px -apple-system,sans-serif;-webkit-text-size-adjust:100%}
        #out{overflow-x:auto;overflow-y:hidden;text-align:center}#out svg{max-width:100%;height:auto}.katex-display{margin:4px 0}</style>
        \(library)</head><body><div id="out"></div><script>
        var src = \(literal);
        var out = document.getElementById('out');
        function post(m) { window.webkit.messageHandlers.rich.postMessage(m); }
        function size() { post({height: Math.ceil(out.getBoundingClientRect().height)}); }
        function fail(e) { post({error: String((e && e.message) || e).split('\\n')[0].slice(0, 200)}); }
        try { \(draw) new ResizeObserver(size).observe(out); } catch (e) { fail(e); }
        </script></body></html>
        """
    }

    /// The widget's own page: its inline code runs and nothing loads or connects. WebRTC (outside CSP) is removed first.
    static func widgetHTML(_ source: String) -> String {
        """
        <!doctype html><html><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'">
        <meta http-equiv="x-dns-prefetch-control" content="off">
        <style>:root{color-scheme:dark;--fg:#F5F0E8;--fg-2:#ABA39C;--faint:#978d84;--well:#1B1917;--line:#37322e;--ok:#6ECF8A;--warn:#F5B04A}
        html,body{margin:0;background:transparent;color:var(--fg);font:16px/1.45 -apple-system,sans-serif;-webkit-text-size-adjust:100%}
        button,input,select{font:inherit;color:inherit}</style>
        <script>(function(){['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCSessionDescription','RTCIceCandidate'].forEach(function(k){try{Object.defineProperty(window,k,{value:undefined,writable:false,configurable:false})}catch(e){}});
        function post(m){window.webkit.messageHandlers.rich.postMessage(m)}
        addEventListener('error',function(e){post({error:String(e.message||'error').slice(0,200)})});
        function size(){post({height:Math.ceil(document.documentElement.scrollHeight)})}
        addEventListener('load',function(){size();try{new ResizeObserver(size).observe(document.documentElement)}catch(e){}});})();</script>
        </head><body>
        \(source)
        </body></html>
        """
    }

    /// `source` as a JavaScript string literal that cannot close the script element.
    static func jsonString(_ source: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: [source])) ?? Data("[\"\"]".utf8)
        let array = String(decoding: data, as: UTF8.self)
        return String(array.dropFirst().dropLast()).replacingOccurrences(of: "</", with: "<\\/")
    }
}

/// Serves the bundled libraries (Resources/Rich) at apollo-rich://app/; nothing else is reachable.
@MainActor final class RichAssets: NSObject, WKURLSchemeHandler {
    static let shared = RichAssets()
    static let scheme = "apollo-rich"
    private let root = Bundle.main.resourceURL?.appendingPathComponent("Rich", isDirectory: true).standardizedFileURL

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url, let root,
              case let file = root.appendingPathComponent(url.path).standardizedFileURL,
              file.path.hasPrefix(root.path + "/"), let data = try? Data(contentsOf: file) else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        let types = ["js": "text/javascript", "css": "text/css", "woff2": "font/woff2"]
        task.didReceive(URLResponse(url: url, mimeType: types[file.pathExtension] ?? "application/octet-stream", expectedContentLength: data.count, textEncodingName: "utf-8"))
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
}

private struct RichWebView: UIViewRepresentable {
    let html: String
    @Binding var height: CGFloat
    @Binding var failure: String?

    /// Math and diagrams read the bundled libraries; a widget gets no base URL at all (about:blank, opaque).
    var widget = false
    private var baseURL: URL? { widget ? nil : URL(string: "\(RichAssets.scheme)://app/") }

    func makeCoordinator() -> Coordinator { Coordinator(height: $height, failure: $failure) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.setURLSchemeHandler(RichAssets.shared, forURLScheme: RichAssets.scheme)
        config.userContentController.add(WeakMessageHandler(context.coordinator), name: "rich")
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        let web = WKWebView(frame: .zero, configuration: config)
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        web.scrollView.isScrollEnabled = false
        web.scrollView.bounces = false
        web.navigationDelegate = context.coordinator
        context.coordinator.loaded = html
        web.loadHTMLString(html, baseURL: baseURL)
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        context.coordinator.height = $height
        context.coordinator.failure = $failure
        guard context.coordinator.loaded != html else { return }
        context.coordinator.loaded = html
        web.loadHTMLString(html, baseURL: baseURL)
    }

    static func dismantleUIView(_ web: WKWebView, coordinator: Coordinator) {
        web.configuration.userContentController.removeScriptMessageHandler(forName: "rich")
        web.navigationDelegate = nil
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        var height: Binding<CGFloat>
        var failure: Binding<String?>
        var loaded = ""

        init(height: Binding<CGFloat>, failure: Binding<String?>) {
            self.height = height
            self.failure = failure
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let body = message.body as? [String: Any] else { return }
            if let error = body["error"] as? String { failure.wrappedValue = error.isEmpty ? "unknown error" : error }
            if let h = body["height"] as? Double, h > 0 { height.wrappedValue = min(CGFloat(h), 2000) }
        }

        /// Only the page itself loads; links, redirects and anything else are refused.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            let scheme = action.request.url?.scheme
            return action.navigationType == .other && action.targetFrame?.isMainFrame == true && (scheme == RichAssets.scheme || action.request.url?.absoluteString == "about:blank") ? .allow : .cancel
        }
    }
}

/// WKUserContentController retains its handlers; this keeps the coordinator from being kept alive by its own web view.
@MainActor private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: (any WKScriptMessageHandler)?
    init(_ target: any WKScriptMessageHandler) { self.target = target }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}
