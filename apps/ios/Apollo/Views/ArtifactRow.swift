import SwiftUI

/// A Claude Code `Artifact` publish as its own row in the chat: what happened, the artifact's title and label, and
/// Open in Claude, which hands the claude.ai link to the system (Safari, or the Claude app when it claims claude.ai
/// links). No in-app web preview: nothing from claude.ai loads inside Apollo.
struct ArtifactRow: View {
    let call: ToolCall
    @State private var expanded = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if let artifact = call.claudeArtifact {
            content(artifact)
        }
    }

    private func content(_ artifact: ProviderArtifact) -> some View {
        let bad = artifact.refused || call.status == .failed || call.status == .denied
        let headline = "Claude artifact · \(artifact.headline(status: call.status))"
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: bad ? "exclamationmark.triangle" : "doc.richtext")
                    .font(.footnote)
                    .foregroundStyle(bad ? Palette.danger : Palette.secondary)
                    .frame(width: 20)
                Text(headline)
                    .font(.footnote)
                    .foregroundStyle(bad ? Palette.danger : Palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button(expanded ? "Hide details" : "Details") {
                    withAnimation(reduceMotion ? nil : .snappy) { expanded.toggle() }
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(Palette.secondary)
                .buttonStyle(.plain)
                .frame(minHeight: 44)
            }
            if let title = call.artifactTitle {
                Text(title)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(Palette.primary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("artifact.title")
            }
            if let label = artifact.label {
                Text(label)
                    .font(.caption)
                    .foregroundStyle(Palette.secondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .overlay(Capsule().stroke(Palette.secondary.opacity(0.5), lineWidth: 1))
                    .accessibilityLabel("Label: \(label)")
            }
            if let url = artifact.openURL {
                Link(destination: url) {
                    Label("Open in Claude", systemImage: "arrow.up.right.square")
                        .font(.footnote.weight(.semibold))
                        .frame(minHeight: 44, alignment: .leading)
                }
                .accessibilityIdentifier("artifact.open")
                .accessibilityHint(url.absoluteString)
                Text(url.absoluteString.replacingOccurrences(of: "https://", with: ""))
                    .font(.caption.monospaced())
                    .foregroundStyle(Palette.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
            }
            if let error = call.error {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(Palette.danger)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if expanded {
                VStack(alignment: .leading, spacing: 10) {
                    if let input = call.input, !input.isEmpty {
                        CodeBlock(text: input.pretty, title: "input", compact: true)
                    }
                    if let output = call.output, !output.isEmpty {
                        CodeBlock(text: output, title: "output", compact: true)
                    }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.raised, in: .rect(cornerRadius: 14))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(headline)
    }
}
