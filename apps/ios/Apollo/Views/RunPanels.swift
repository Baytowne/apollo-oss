import SwiftUI

/// Messages waiting for the run to end, oldest first: tap one to take it back into the box, Steer it into the run
/// now, or remove it.
struct QueueChips: View {
    let queue: [QueuedMessage]
    let edit: (QueuedMessage) -> Void
    let steer: (QueuedMessage) -> Void
    let remove: (QueuedMessage) -> Void
    /// Queued commands showing their expanded prompt.
    @State private var expanded: Set<String> = []

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(queue) { queued in
                if let agent = queued.agentEntry {
                    agentChip(queued, agent)
                } else {
                    ownChip(queued)
                    if let command = queued.command_v1, expanded.contains(queued.id) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(queued.text)
                                .font(.footnote)
                                .foregroundStyle(Palette.secondary)
                                .lineLimit(12)
                                .textSelection(.enabled)
                            Button("Edit in the box") { edit(queued) }
                                .font(.footnote.weight(.medium))
                                .frame(minHeight: 44)
                                .accessibilityHint("Puts \(command.label) back in the message box")
                        }
                        .padding(.horizontal, 12)
                    }
                }
            }
        }
        .padding(.horizontal, 10)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Queued messages")
    }

    /// An agent's message waits for the run's next model request on its own: no Steer or Edit, only Remove.
    private func agentChip(_ queued: QueuedMessage, _ agent: AgentEntry) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "person.2")
                .font(.caption2)
                .foregroundStyle(Palette.secondary)
            Text(agent.label()).fontWeight(.semibold).foregroundStyle(Palette.primary).lineLimit(1).layoutPriority(1)
            Text(agent.preview.isEmpty ? "waiting" : agent.preview).foregroundStyle(Palette.secondary).lineLimit(1)
            Spacer(minLength: 4)
            Text("Next step").font(.caption).foregroundStyle(Palette.secondary)
            Button { remove(queued) } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Palette.secondary)
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove: \(agent.label())")
        }
        .font(.footnote)
        .frame(minHeight: 44)
        .padding(.leading, 12)
        .overlay(Capsule().strokeBorder(Palette.hairline, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(agent.label()), delivered automatically at the agent's next step")
    }

    /// Desk's queued row: "Queued", the text (tap to take it back into the box), Send now (steers it into the run), and
    /// remove.
    private func ownChip(_ queued: QueuedMessage) -> some View {
        let command = queued.command_v1
        return HStack(spacing: 8) {
            Button {
                // A queued command opens its expanded prompt; a plain message goes back into the box.
                if command != nil {
                    if expanded.contains(queued.id) { expanded.remove(queued.id) } else { expanded.insert(queued.id) }
                } else {
                    edit(queued)
                }
            } label: {
                HStack(spacing: 8) {
                    Text("Queued").foregroundStyle(Palette.tertiary)
                    if let command {
                        Text(command.label)
                            .font(.footnote.weight(.medium).monospaced())
                            .lineLimit(1)
                            .foregroundStyle(Palette.primary)
                    } else {
                        Text(queued.text)
                            .lineLimit(1)
                            .foregroundStyle(Palette.primary)
                    }
                    if let files = queued.attachmentIds?.count, files > 0 {
                        Text("· \(files) \(files == 1 ? "file" : "files")")
                            .foregroundStyle(Palette.tertiary)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Queued: \(command?.label ?? queued.text)")
            .accessibilityHint(command == nil ? "Puts this back in the message box" : expanded.contains(queued.id) ? "Hides the prompt" : "Shows the prompt it sends")
            Button { steer(queued) } label: {
                Text("Send now")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Palette.primary)
                    .padding(.horizontal, 10)
                    .frame(height: 28)
                    .background(Color.white.opacity(0.07), in: .rect(cornerRadius: 7))
                    .frame(minHeight: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Send now: \(queued.text)")
            .accessibilityHint("Sends it into the running turn")
            .accessibilityIdentifier("queue.sendNow")
            Button { remove(queued) } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Palette.secondary)
                    .frame(width: 36, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove queued message: \(queued.text)")
        }
        .font(.footnote)
        .padding(.leading, 12)
        .padding(.trailing, 2)
        .background(Color.white.opacity(0.04), in: .rect(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.hairline, lineWidth: 1))
    }
}

/// The chat's goal above the composer: status, the objective's first line (tap for all of it), tokens against the
/// budget, and Pause, Resume or Drop.
struct GoalBar: View {
    let goal: Goal
    let run: (_ op: String) async throws -> Void
    @State private var open = false
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Label(statusLabel, systemImage: "scope")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(goal.status == .active ? Palette.added : Palette.secondary)
                Spacer(minLength: 4)
                Text(tokens)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(Palette.secondary)
            }
            Button { open.toggle() } label: {
                Text(open ? goal.objective : goal.headline)
                    .font(.footnote)
                    .foregroundStyle(Palette.primary)
                    .lineLimit(open ? nil : 1)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint(open ? "Shows less" : "Shows the whole objective")
            HStack(spacing: 8) {
                if goal.status == .active { control("Pause", op: "pause") }
                if goal.status == .paused { control("Resume", op: "resume") }
                control("Drop", op: "drop", role: .destructive)
            }
            if let error { ErrorLine(message: error) }
        }
        .padding(12)
        .background(Palette.raised, in: .rect(cornerRadius: 16))
        .padding(.horizontal, 10)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Goal")
    }

    private var statusLabel: String {
        switch goal.status {
        case .active: "Goal active"
        case .paused: "Goal paused"
        case .complete: "Goal complete"
        }
    }

    private var tokens: String {
        let budget = goal.tokenBudget.map { " / \(tokenCount($0))" } ?? ""
        return "\(tokenCount(goal.tokensUsed))\(budget) tokens"
    }

    private func control(_ title: String, op: String, role: ButtonRole? = nil) -> some View {
        Button(title, role: role) {
            busy = true
            error = nil
            Task {
                do {
                    try await run(op)
                } catch {
                    self.error = describe(error)
                }
                busy = false
            }
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(role == .destructive ? Palette.danger : Palette.primary)
        .padding(.horizontal, 12)
        .frame(minHeight: 44)
        .background(Color.white.opacity(0.08), in: .capsule)
        .buttonStyle(.plain)
        .disabled(busy)
    }
}

/// Commands for what follows "/", above the composer: the built-in ones and the session's command files (with their
/// source), each with its description or argument hint; tap one to run it, or to start typing its arguments. A command
/// file whose name a built-in takes says so and stays inert.
struct SlashMenu: View {
    let entries: [SlashEntry]
    let blocked: (SlashCommand) -> String?
    let pick: (SlashEntry) -> Void
    /// Why the session's command files are missing from the list, when they could not be read.
    var note: String? = nil

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if let note {
                    Text(note)
                        .font(.caption)
                        .foregroundStyle(Palette.danger)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                }
                ForEach(entries) { entry in
                    switch entry {
                    case .builtin(let command): builtin(command)
                    case .custom(let command, let shadowedBy): custom(command, shadowedBy: shadowedBy)
                    case .hidden(let command, let winner): hidden(command, winner: winner)
                    }
                }
            }
            .padding(.vertical, 4)
        }
        .frame(maxHeight: 260)
        .fixedSize(horizontal: false, vertical: true)
        .background(Palette.raised, in: .rect(cornerRadius: 18))
        .padding(.horizontal, 10)
        .accessibilityLabel("Commands")
    }

    private func builtin(_ command: SlashCommand) -> some View {
        let reason = blocked(command)
        return Button { pick(.builtin(command)) } label: {
            row(name: command.name, args: command.args, detail: reason ?? command.description, dim: reason != nil, source: nil)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("slash.\(command.name)")
    }

    private func custom(_ command: CommandInfo, shadowedBy: String?) -> some View {
        let detail = shadowedBy.map { "The built-in /\($0) runs instead; open this command to rename it." }
            ?? command.description ?? "No description"
        return Button { pick(.custom(command, shadowedBy: shadowedBy)) } label: {
            row(name: command.name, args: command.argumentHint, detail: detail, dim: shadowedBy != nil, source: command.source.label)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("/\(command.name), \(command.source.label) command")
        .accessibilityValue(detail)
        .accessibilityHint(shadowedBy == nil ? "" : "Opens it in Commands")
        .accessibilityIdentifier("slash.command.\(command.name)")
    }

    /// A command another of the same name hides: it opens in Commands (Claude Code's read-only, with Copy to Apollo).
    private func hidden(_ command: CommandInfo, winner: CommandInfo?) -> some View {
        let detail = "Not used: \(winner.map { "the \($0.source.label.lowercased()) /\($0.name) wins" } ?? "another command wins"). Open it to \(command.editable ? "edit or rename it" : "read or copy it")."
        return Button { pick(.hidden(command, winner: winner)) } label: {
            row(name: command.name, args: nil, detail: detail, dim: true, source: command.source.label)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("/\(command.name), \(command.source.label) command, not used")
        .accessibilityValue(detail)
        .accessibilityHint("Opens it in Commands")
        .accessibilityIdentifier("slash.hidden.\(command.source.rawValue).\(command.name)")
    }

    private func row(name: String, args: String?, detail: String, dim: Bool, source: String?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text("/\(name)")
                    .font(.subheadline.weight(.semibold).monospaced())
                    .foregroundStyle(dim ? Palette.secondary : Palette.primary)
                    .lineLimit(1)
                if let args {
                    Text(args)
                        .font(.caption.monospaced())
                        .foregroundStyle(Palette.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if let source {
                    Text(source)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(Palette.tertiary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .overlay(Capsule().strokeBorder(Palette.line, lineWidth: 1))
                }
            }
            Text(detail)
                .font(.caption)
                .foregroundStyle(Palette.secondary)
                .lineLimit(2)
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .padding(.horizontal, 14)
        .contentShape(.rect)
    }
}

/// A slash command's answer above the composer (`/btw`, `/usage`); nothing is added to the chat.
struct SlashCard: View {
    let title: String
    /// Markdown; nil while the answer is on its way.
    let text: String?
    let dismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Palette.primary)
                    .lineLimit(2)
                Spacer(minLength: 4)
                Button(action: dismiss) {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Palette.secondary)
                        .frame(width: 32, height: 32)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss")
            }
            if let text {
                CappedScroll(maxHeight: 240) {
                    MarkdownText(text).frame(maxWidth: .infinity, alignment: .leading)
                }
            } else {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Thinking…")
                }
                .font(.footnote)
                .foregroundStyle(Palette.secondary)
            }
        }
        .padding(14)
        .background(Palette.raised, in: .rect(cornerRadius: 18))
        .padding(.horizontal, 10)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("slash.card")
    }
}
