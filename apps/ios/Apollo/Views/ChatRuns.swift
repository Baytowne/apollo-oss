import SwiftUI

// Chat presentation (web `ChatRuns.tsx`): in a Chat thread a turn's consecutive tool calls and agent groups fold into one
// quiet line ("Searched the web, read 3 pages") that opens to the usual rows. Reasoning stays visible, as the web's
// Thinking view shows it; messages, notices, plans, published artifacts, approvals and questions pass through and split
// runs, as does a new turn. Work threads never use any of this.

/// One folded line of tool activity in a Chat thread.
struct ChatRun: Identifiable, Equatable, Sendable {
    enum Part: Identifiable, Equatable, Sendable {
        case tool(ToolCall)
        /// The turn's agent calls, grouped as Work groups them.
        case agents([ToolCall])

        var id: String {
            switch self {
            case .tool(let call): call.id
            case .agents(let calls): "agents:\(calls.first?.turnId ?? "")"
            }
        }

        var calls: [ToolCall] {
            switch self {
            case .tool(let call): [call]
            case .agents(let calls): calls
            }
        }
    }

    /// Its first part's id, so the line (and its open state) survives the run growing.
    let id: String
    var parts: [Part]

    var calls: [ToolCall] { parts.flatMap(\.calls) }
    var summary: ChatRunSummary { ChatRunSummary(calls) }
}

enum ChatFold {
    /// Refolds one turn's Work parts for Chat.
    static func parts(_ parts: [TurnSection.Part]) -> [TurnSection.Part] {
        var out: [TurnSection.Part] = []
        func fold(_ part: ChatRun.Part) {
            if case .chatRun(var run)? = out.last {
                run.parts.append(part)
                out[out.count - 1] = .chatRun(run)
            } else {
                out.append(.chatRun(ChatRun(id: part.id, parts: [part])))
            }
        }
        // Approvals, questions and imported messages keep their Work line; neighbouring ones share it.
        func keep(_ step: Run.Step) {
            if case .run(var run)? = out.last {
                run.steps.append(step)
                out[out.count - 1] = .run(run)
            } else {
                out.append(.run(Run(id: step.id, steps: [step])))
            }
        }
        for part in parts {
            switch part {
            case .run(let run):
                for step in run.steps {
                    switch step {
                    case .tool(let call): fold(.tool(call))
                    case .reasoning(let reasoning):
                        // An empty finished thought has nothing to show.
                        if !reasoning.complete || !reasoning.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            out.append(.thinking(reasoning))
                        }
                    case .approval, .question, .notice: keep(step)
                    }
                }
            case .agents(let calls): fold(.agents(calls))
            default: out.append(part)
            }
        }
        return out
    }
}

extension TurnSection {
    /// This turn as a Chat thread shows it.
    func chatFolded() -> TurnSection {
        var section = self
        section.parts = ChatFold.parts(parts)
        return section
    }
}

extension Transcript {
    /// The trajectory's rows for a Chat thread, cached like `rows`.
    var chatRows: [TrajectoryRow] {
        memoized("chatRows", at: revision) { TrajectoryRow.rows(sections.map { $0.chatFolded() }) }
    }
}

/// The run line: quiet secondary text, a spinner while its turn still runs a call, failures in red. Tapping it opens the
/// usual tool rows and agent cards; pictures the tools returned stay visible under the line.
struct ChatRunView: View {
    let run: ChatRun
    /// Its turn is still running, so open calls are live.
    let live: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = false

    var body: some View {
        let summary = run.summary
        let running = live && summary.running
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(reduceMotion ? nil : .snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    if running {
                        ShimmerText(text: summary.text, font: .subheadline)
                    } else {
                        Text(summary.text)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                    if summary.failed > 0 {
                        Text("· \(summary.failed) failed").foregroundStyle(Palette.danger)
                    }
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Palette.tertiary)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                    Spacer(minLength: 0)
                }
                .font(.subheadline)
                .foregroundStyle(Palette.secondary)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("chatrun.line")
            .accessibilityLabel(([running ? "Working" : nil, summary.text, summary.failed > 0 ? "\(summary.failed) failed" : nil] as [String?])
                .compactMap(\.self).joined(separator: ", "))
            .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            .accessibilityHint("Shows each tool call")
            // Blob ids are content hashes: the same image viewed twice shows once.
            let images = run.calls.flatMap { $0.attachments ?? [] }.filter { $0.mimeType.hasPrefix("image/") }
                .reduce(into: [AttachmentInfo]()) { seen, a in if !seen.contains(where: { $0.id == a.id }) { seen.append(a) } }
            if !images.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(images) { ToolImage(attachment: $0) }
                }
                .padding(.bottom, 8)
            }
            if expanded {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(run.parts) { part in
                        switch part {
                        case .tool(let call): ToolStep(call: call, live: live, compact: true)
                        case .agents(let calls): AgentGroupView(calls: calls)
                        }
                    }
                }
                .padding(.leading, 12)
                .overlay(alignment: .leading) {
                    Rectangle().fill(Palette.hairline).frame(width: 1).padding(.leading, 9)
                }
                .padding(.bottom, 4)
                .transition(.opacity)
            }
        }
    }
}
