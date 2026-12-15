import SwiftUI
import WebKit

/// A chat's artifacts: the pages its agents published with the `artifact` tool. Lists them, and shows one version in
/// a WKWebView that cannot load anything from the network (content rules block every http(s), ws(s), ftp and file
/// load; the page's own policy allows only its inline code; navigation away is refused). Viewing is not saving.
/// `threadId` nil (a link in a reply) shows just the artifact asked for.
struct ArtifactsSheet: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String?
    let initial: ArtifactRef?
    @State private var list: [ArtifactSummary]?
    @State private var listError: String?
    @State private var path: [ArtifactRef] = []

    init(threadId: String?, initial: ArtifactRef? = nil) {
        self.threadId = threadId
        self.initial = initial
        _path = State(initialValue: initial.map { [$0] } ?? [])
    }

    var body: some View {
        NavigationStack(path: $path) {
            listView
                .navigationTitle("Artifacts")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
                .navigationDestination(for: ArtifactRef.self) { ref in
                    ArtifactDetail(ref: ref, siblings: list ?? [])
                }
        }
        // Read again whenever an artifact is published in this chat.
        .task(id: threadId.map { store.artifactSeq[$0] ?? 0 } ?? 0) { await loadList() }
    }

    @ViewBuilder private var listView: some View {
        if threadId == nil {
            ContentUnavailableView("Artifact", systemImage: "doc.richtext", description: Text("Opened from a link."))
        } else if let listError {
            ContentUnavailableView("Artifacts unavailable", systemImage: "exclamationmark.triangle", description: Text(listError))
        } else if let list {
            if list.isEmpty {
                ContentUnavailableView("No artifacts yet", systemImage: "doc.richtext",
                                       description: Text("When an agent in this chat publishes a page with the artifact tool, it appears here."))
            } else {
                List(list) { artifact in
                    NavigationLink(value: ArtifactRef(id: artifact.id)) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(artifact.title).font(.body).foregroundStyle(Palette.primary).lineLimit(2)
                            if let newest = artifact.newest {
                                Text("\(ArtifactsModel.versionLabel(newest)) · \(ArtifactsModel.size(newest.bytes))")
                                    .font(.caption).foregroundStyle(Palette.secondary)
                            }
                        }
                    }
                    .accessibilityIdentifier("artifacts.row.\(artifact.id)")
                }
            }
        } else {
            ProgressView()
        }
    }

    private func loadList() async {
        guard let threadId else { return }
        do {
            let result: ArtifactList = try await store.call("artifact/list", ["threadId": .string(threadId)])
            list = result.artifacts
            listError = nil
        } catch {
            // An older core answers `unknown rpc`.
            if list == nil { listError = "This Apollo core does not list artifacts: \(error.localizedDescription)" }
        }
    }
}

/// One artifact: edge-to-edge full-bleed canvas with header artifact/version switchers, Mobile vs Desktop Fit
/// viewport toggle, and quiet info popover for sandbox metadata.
private struct ArtifactDetail: View {
    @Environment(ApolloStore.self) private var store
    let ref: ArtifactRef
    let siblings: [ArtifactSummary]
    @State private var shown: ArtifactRef?
    @State private var page: ArtifactPage?
    @State private var error: String?
    @State private var blocked: String?
    @State private var desktopFit = false
    @State private var showInfo = false

    private var current: ArtifactRef { shown ?? ref }
    private var allArtifacts: [ArtifactSummary] { ArtifactsModel.merged(siblings, with: page) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let page {
                if showInfo {
                    Text("Sandboxed · no network · \(ArtifactsModel.size(page.artifact.bytes)) · \(page.artifact.fileName)")
                        .font(.caption)
                        .foregroundStyle(Palette.secondary)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Palette.inset)
                }
                if let warning = ArtifactsModel.warning(page.artifact.external) {
                    Label(warning, systemImage: "wifi.slash")
                        .font(.footnote).foregroundStyle(Palette.approval)
                        .padding(.horizontal, 16).padding(.vertical, 6)
                        .accessibilityIdentifier("artifact.warning")
                }
                if let blocked {
                    Text("Links do not open from an artifact: \(blocked)")
                        .font(.footnote).foregroundStyle(Palette.approval).lineLimit(2)
                        .padding(.horizontal, 16).padding(.vertical, 6)
                }
                ArtifactWebView(html: page.html, desktopFit: desktopFit, blocked: $blocked)
                    .id("\(page.artifact.id):\(page.artifact.version):\(desktopFit ? "d" : "m")")
                    .ignoresSafeArea(edges: .bottom)
                    .accessibilityLabel(page.artifact.title)
            } else if let error {
                ContentUnavailableView("Couldn't open the artifact", systemImage: "exclamationmark.triangle", description: Text(error))
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .navigationTitle(page?.artifact.title ?? "Artifact")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let page {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        desktopFit.toggle()
                    } label: {
                        Image(systemName: desktopFit ? "desktopcomputer" : "iphone")
                    }
                    .accessibilityLabel(desktopFit ? "Switch to mobile viewport" : "Switch to desktop viewport")
                    .accessibilityIdentifier("artifact.viewport")

                    Button {
                        showInfo.toggle()
                    } label: {
                        Image(systemName: showInfo ? "info.circle.fill" : "info.circle")
                    }
                    .accessibilityLabel("Artifact details")
                    .accessibilityIdentifier("artifact.info")

                    if page.versions.count > 1 || allArtifacts.count > 1 {
                        Menu {
                            if page.versions.count > 1 {
                                Section("Version") {
                                    ForEach(ArtifactsModel.pickerVersions(page.versions), id: \.version) { v in
                                        Button {
                                            shown = ArtifactRef(id: page.artifact.id, version: v.version)
                                        } label: {
                                            if v.version == page.artifact.version { Label(ArtifactsModel.versionLabel(v), systemImage: "checkmark") }
                                            else { Text(ArtifactsModel.versionLabel(v)) }
                                        }
                                    }
                                }
                            }
                            if allArtifacts.count > 1 {
                                Section("Artifacts in this chat") {
                                    ForEach(allArtifacts) { a in
                                        Button {
                                            shown = ArtifactRef(id: a.id)
                                        } label: {
                                            if a.id == page.artifact.id { Label(a.title, systemImage: "checkmark") }
                                            else { Text(a.title) }
                                        }
                                    }
                                }
                            }
                        } label: {
                            Text("v\(page.artifact.version)").font(.body.weight(.semibold))
                        }
                        .accessibilityIdentifier("artifact.versions")
                    }
                }
            }
        }
        .task(id: current.identity) { await load() }
    }

    private func load() async {
        var params: [String: JSONValue] = ["id": .string(current.id)]
        if let v = current.version { params["version"] = .int(v) }
        do {
            page = try await store.call("artifact/get", params)
            error = nil
            blocked = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// The page, sandboxed: a non-persistent store, no script handlers, content rules that block every network and file
/// load (installed before the page loads, so nothing escapes first), the page's own no-network policy, and a
/// navigation delegate that lets only the page itself load.
struct ArtifactWebView: UIViewRepresentable {
    let html: String
    var desktopFit: Bool = false
    @Binding var blocked: String?

    func makeCoordinator() -> Coordinator { Coordinator(blocked: $blocked) }

    func makeUIView(context: Context) -> WKWebView {
        let web = Self.sandboxed(context.coordinator)
        context.coordinator.load(html, desktopFit: desktopFit, into: web)
        return web
    }

    /// The sandboxed web view, before any page: shared with the simulator test that proves what it blocks.
    static func sandboxed(_ coordinator: Coordinator) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.userContentController.addUserScript(WKUserScript(source: ArtifactSandbox.guardScript, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = coordinator
        web.isOpaque = true
        web.backgroundColor = .white
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        context.coordinator.blocked = $blocked
        if context.coordinator.loaded != html || context.coordinator.loadedDesktop != desktopFit {
            context.coordinator.load(html, desktopFit: desktopFit, into: web)
        }
    }

    static func dismantleUIView(_ web: WKWebView, coordinator: Coordinator) {
        web.navigationDelegate = nil
        web.stopLoading()
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate {
        var blocked: Binding<String?>
        var loaded = ""
        var loadedDesktop = false

        init(blocked: Binding<String?>) { self.blocked = blocked }

        func load(_ html: String, desktopFit: Bool = false, into web: WKWebView) {
            loaded = html
            loadedDesktop = desktopFit
            Task { @MainActor in
                // Without the rules the page is not loaded at all.
                guard let rules = await ArtifactRules.shared.list() else {
                    web.loadHTMLString("<p style=\"font:16px -apple-system\">This artifact can't be shown: the no-network rules did not load.</p>", baseURL: nil)
                    return
                }
                web.configuration.userContentController.removeAllContentRuleLists()
                web.configuration.userContentController.add(rules)
                guard loaded == html && loadedDesktop == desktopFit else { return }
                web.loadHTMLString(ArtifactSandbox.document(html, desktopWidth: desktopFit ? 1280 : nil), baseURL: nil)
            }
        }

        /// Only the page itself (about:blank, the main frame, not a link) loads; a tapped link is reported, never followed.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            let url = action.request.url?.absoluteString ?? ""
            if action.navigationType == .other, url == "about:blank" || url.hasPrefix("about:srcdoc") { return .allow }
            if action.navigationType == .linkActivated || action.navigationType == .formSubmitted { blocked.wrappedValue = String(url.prefix(300)) }
            return .cancel
        }
    }
}

/// The compiled no-network rule list, compiled once per launch.
@MainActor final class ArtifactRules {
    static let shared = ArtifactRules()
    private var compiled: WKContentRuleList?

    func list() async -> WKContentRuleList? {
        if let compiled { return compiled }
        let list = try? await WKContentRuleListStore.default().compileContentRuleList(forIdentifier: ArtifactSandbox.ruleListId, encodedContentRuleList: ArtifactSandbox.blockRules)
        compiled = list
        return list
    }
}

/// "Published <title> v2" in the transcript; opens the Artifacts sheet on that version.
struct ArtifactCardView: View {
    let call: ToolCall
    @State private var open: ArtifactRef?

    var body: some View {
        if let artifact = PublishedArtifact(call) {
            Button { open = artifact.ref } label: {
                HStack(spacing: 10) {
                    Image(systemName: "doc.richtext").foregroundStyle(Palette.secondary)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(artifact.label).font(.subheadline).foregroundStyle(Palette.primary).lineLimit(2)
                        if !artifact.external.isEmpty {
                            Text("References \(artifact.external.count) external URL\(artifact.external.count == 1 ? "" : "s") that will not load")
                                .font(.caption).foregroundStyle(Palette.approval)
                        }
                    }
                    Spacer(minLength: 8)
                    Text("Open").font(.caption.weight(.semibold)).foregroundStyle(Palette.secondary)
                }
                .padding(12)
                .background(Palette.inset, in: .rect(cornerRadius: 12))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("artifact.card.\(artifact.id)")
            .sheet(item: $open) { ref in
                ArtifactsSheet(threadId: call.threadId, initial: ref)
            }
        }
    }
}
