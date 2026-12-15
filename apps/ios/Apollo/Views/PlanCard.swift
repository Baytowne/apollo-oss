import SwiftUI

/// Plan mode's finished plan in the transcript. Only the chat's latest undecided proposal offers Approve & Run, Refine
/// (with a note) and Keep Planning; the decision shows once the core records it on the item.
struct PlanCard: View {
    @Environment(ApolloStore.self) private var store
    let plan: PlanProposal
    let latest: Bool
    /// The chat is running: a plan can be decided only between turns.
    let busy: Bool
    @State private var full = false
    @State private var refining = false
    @State private var note = ""
    @State private var sending = false
    @State private var error: String?

    private static let longLines = 30

    private var lines: [Substring] { plan.text.split(separator: "\n", omittingEmptySubsequences: false) }
    private var long: Bool { lines.count > Self.longLines }
    private var actionable: Bool { latest && plan.decision == nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Label(plan.title.isEmpty ? "Plan" : plan.title, systemImage: "list.bullet.clipboard")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Palette.primary)
                Spacer(minLength: 4)
                if let decision = plan.decision {
                    Text(Self.label(decision))
                        .font(.caption)
                        .foregroundStyle(Palette.secondary)
                }
            }
            MarkdownText(long && !full ? lines.prefix(Self.longLines).joined(separator: "\n") : plan.text)
            if long {
                Button(full ? "Show less" : "Show the whole plan") { full.toggle() }
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(Palette.secondary)
                    .buttonStyle(.plain)
            }
            if actionable {
                if refining {
                    TextField("", text: $note, prompt: Text("What should change in the plan?").foregroundStyle(Palette.secondary), axis: .vertical)
                        .lineLimit(2...6)
                        .font(.subheadline)
                        .foregroundStyle(Palette.primary)
                        .padding(10)
                        .background(Palette.inset, in: .rect(cornerRadius: 12))
                        .accessibilityLabel("What to change")
                    HStack(spacing: 8) {
                        Button("Send Refinement") { resolve(.refine) }
                            .buttonStyle(PrimaryButtonStyle())
                            .disabled(sending || busy || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        Button("Cancel") { refining = false }
                            .buttonStyle(QuietButtonStyle(tint: Palette.secondary, outlined: false))
                            .disabled(sending)
                    }
                } else {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 8) { approve; refine; keep }
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 8) { approve; refine }
                            keep
                        }
                        VStack(alignment: .leading, spacing: 8) { approve; refine; keep }
                    }
                    .disabled(sending || busy)
                }
            }
            if let error { ErrorLine(message: error) }
        }
        .padding(14)
        .background(Palette.raised, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(actionable ? Palette.primary.opacity(0.25) : Palette.hairline, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("plan.\(plan.id)")
    }

    private var approve: some View {
        Button { resolve(.approved) } label: {
            HStack(spacing: 6) {
                if sending { ProgressView().controlSize(.small).tint(.black) }
                Text("Approve & Run")
            }
        }
        .buttonStyle(PrimaryButtonStyle())
    }

    private var refine: some View {
        Button("Refine") { refining = true }
            .buttonStyle(QuietButtonStyle())
    }

    private var keep: some View {
        Button("Keep Planning") { resolve(.keepPlanning) }
            .buttonStyle(QuietButtonStyle(tint: Palette.secondary, outlined: false))
    }

    static func label(_ decision: PlanDecision) -> String {
        switch decision {
        case .approved: "Approved and running"
        case .refine: "Sent back to refine"
        case .keepPlanning: "Kept planning"
        case .resolved: "Decided"
        }
    }

    private func resolve(_ decision: PlanDecision) {
        sending = true
        error = nil
        Task {
            do {
                try await store.resolvePlan(plan, decision, note: decision == .refine ? note.trimmingCharacters(in: .whitespacesAndNewlines) : nil)
                refining = false
            } catch {
                self.error = describe(error)
            }
            sending = false
        }
    }
}
