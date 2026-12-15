import SwiftUI
import Testing
import UIKit
@testable import Apollo

/// Draws the rich reply blocks (file chips, math, a Mermaid diagram, charts and a broken chart) in the simulator and saves
/// a PNG, for a by-eye check of the real WebKit and Swift Charts output. Off unless `APOLLO_RICH_SNAPSHOT` names the
/// output file (pass it to xcodebuild as `TEST_RUNNER_APOLLO_RICH_SNAPSHOT`).
@Suite(.enabled(if: ProcessInfo.processInfo.environment["APOLLO_RICH_SNAPSHOT"] != nil)) @MainActor
struct RichSnapshot {
    static let sample = #"""
    File chips: [rich.tsx](/Users/alex/src/views/rich.tsx:84) and [agent.ts](/Users/alex/src/agent.ts#L960-L990); a prose link stays plain: [the agent guide](/Users/alex/docs/guide.md).

    Inline math: \(E = mc^2\), \(\alpha \le \beta\), \(x_{i}^{2}\). Money stays text: $5 or $10.

    $$
    \int_0^1 x^2\,dx = \frac{1}{3}
    $$

    ```mermaid
    flowchart LR
      A[Owner message] --> B{Cache warm?}
      B -- yes --> C[Cheap request]
      B -- no --> D[Full re-read]
    ```

    ```chart
    {"type":"bar","title":"Cache kept after idle (%)","unit":"%","labels":["3m","30m","55m","62m","120m"],"series":[{"name":"Claude","values":[99,99,96,16,8]},{"name":"Codex","values":[98,99,99,99,98]}]}
    ```

    ```chart
    {"type":"line","title":"Tests","labels":["Mon","Tue","Wed"],"values":[480,503,676]}
    ```

    ```chart
    {"type":"pie","title":"Tests by suite","labels":["Core","Web","Desktop"],"values":[676,503,60]}
    ```

    ```chart
    {"type": "bar", oops
    ```
    """#

    @Test func drawsRichBlocks() async throws {
        let path = try #require(ProcessInfo.processInfo.environment["APOLLO_RICH_SNAPSHOT"])
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 402, height: 2300)
        let root = VStack { MarkdownText(Self.sample).padding(16); Spacer(minLength: 0) }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .background(Palette.canvas)
            .environment(ApolloStore())
        window.rootViewController = UIHostingController(rootView: root)
        window.makeKeyAndVisible()
        // KaTeX and Mermaid load in their own web views; give them time to draw and report their heights.
        try await Task.sleep(for: .seconds(8))
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        try #require(image.pngData()).write(to: URL(fileURLWithPath: path))
        window.isHidden = true
    }
}
