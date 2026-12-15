import SwiftUI

struct DocumentPresentation: Identifiable {
    let target: DocumentLink
    let source: String
    let id = UUID()
}

/// One sheet owns a native back stack for links followed inside a document.
struct DocumentView: View {
    @Environment(\.dismiss) private var dismiss
    let presentation: DocumentPresentation
    @State private var history: [DocumentLink] = []
    /// The document's original bytes, downloaded through `files/*` for Save or Share (never the decoded text).
    @State private var saving: LocalFileLink?

    var body: some View {
        NavigationStack(path: $history) {
            page(presentation.target)
                .navigationDestination(for: DocumentLink.self) { target in page(target) }
        }
        .preferredColorScheme(.dark)
        .sheet(item: $saving) { file in
            LocalFileSheet(path: file.path)
        }
    }

    private func page(_ target: DocumentLink) -> some View {
        DocumentPage(target: target, source: presentation.source) { history.append($0) }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", role: .close) { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button { saving = LocalFileLink(path: target.path) } label: {
                        Label("Save or Share", systemImage: "square.and.arrow.up")
                    }
                    .accessibilityHint("Downloads the original file to save or share it")
                }
            }
    }
}

private struct DocumentPage: View {
    @Environment(ApolloStore.self) private var store
    let target: DocumentLink
    let source: String
    let navigate: (DocumentLink) -> Void
    @State private var reader = DocumentReaderState()
    @State private var attempt = 0

    var body: some View {
        VStack(spacing: 0) {
            Text(target.path)
                .font(.caption.monospaced())
                .foregroundStyle(Palette.secondary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
            Hairline()
            switch reader.phase {
            case .loading:
                ProgressView("Loading document…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let message):
                ScrollView {
                    VStack(spacing: 16) {
                        Text("Couldn’t open document").font(.headline)
                        Text(message).foregroundStyle(Palette.secondary).textSelection(.enabled)
                        Button("Try again") { attempt += 1 }
                            .buttonStyle(PrimaryButtonStyle())
                    }
                    .frame(maxWidth: .infinity)
                    .padding(24)
                }
            case .ready(let document):
                if document.text.isEmpty {
                    ContentUnavailableView("Empty document", systemImage: "doc", description: Text("This document has no text."))
                } else {
                    DocumentBody(document: document, line: target.line, navigate: navigate)
                }
            }
        }
        .background(Palette.canvas)
        .foregroundStyle(Palette.primary)
        .navigationTitle(lastPathComponent(target.path))
        .navigationBarTitleDisplayMode(.inline)
        .task(id: attempt) {
            await reader.load { try await store.readDocument(target, from: source) }
        }
        .onDisappear { reader.invalidate() }
    }
}

private struct DocumentBody: View {
    let document: LocalDocument
    let line: Int?
    let navigate: (DocumentLink) -> Void
    @State private var showSource: Bool

    init(document: LocalDocument, line: Int?, navigate: @escaping (DocumentLink) -> Void) {
        self.document = document
        self.line = line
        self.navigate = navigate
        _showSource = State(initialValue: line != nil || !document.isMarkdown)
    }

    var body: some View {
        VStack(spacing: 0) {
            if document.isMarkdown {
                Picker("Document format", selection: $showSource) {
                    Text("Read").tag(false)
                    Text("Source").tag(true)
                }
                .pickerStyle(.segmented)
                .padding(16)
            }
            if showSource {
                DocumentSource(text: document.text, line: line)
            } else {
                ScrollView {
                    MarkdownText(document.text, basePath: document.path, onOpenDocument: navigate)
                        .padding(16)
                }
            }
        }
    }
}

/// Full source is selectable, wraps to the phone, and is never shortened by the chat code-block limit.
private struct DocumentSource: View {
    let lines: [String]
    let selectedLine: Int?

    init(text: String, line: Int?) {
        let sourceLines = LocalDocument(path: "", text: text).lines
        lines = sourceLines
        selectedLine = line.map { min(max(1, $0), sourceLines.count) }
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(lines.indices, id: \.self) { index in
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            Text("\(index + 1)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(Palette.secondary)
                                .frame(minWidth: 32, alignment: .trailing)
                                .accessibilityHidden(true)
                            Text(verbatim: lines[index].isEmpty ? " " : lines[index])
                                .font(.body.monospaced())
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.vertical, 3)
                        .padding(.horizontal, 16)
                        .background(selectedLine == index + 1 ? Palette.raised : .clear)
                        .id(index + 1)
                    }
                }
                .padding(.vertical, 12)
            }
            .task {
                if let selectedLine {
                    await Task.yield()
                    proxy.scrollTo(selectedLine, anchor: .top)
                }
            }
        }
    }
}
