import SwiftUI

/// One turn's summary line (`TurnWork`) and the card it opens in place. A finished turn reads "Worked 6m 41s · 3 agents
/// · 6 files · 12 tool calls ›"; a running turn's line is the progress line (working dots, the step, "N of M steps", the
/// elapsed time, then its agents and tool calls so far; never an estimate); a turn waiting on the owner says so. The card
/// holds Agents (rows open the agent's session), Files changed (rows open the diff), Tool calls (the first eight, then
/// Show all; rows open the tool card), the Checklist and Timing, with Show every step to put the turn's rows back in
/// place. Outside the fold, always: a failed agent's red notice. Failed calls fold in too, counted in red on the line.
struct TurnSummaryView: View {
    enum Phase {
        case finished
        case running(ProgressLine)
        case waiting
    }

    @Environment(ApolloStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let work: TurnWork
    let phase: Phase
    /// The model the turn's last request ran on, for Timing.
    let model: String?
    let open: Bool
    let stepsShown: Bool
    let toggle: () -> Void
    let toggleSteps: () -> Void
    /// Opens review on one file's diff, or on every change with nil.
    let showChanges: (String?) -> Void
    /// The run in detail (the Work view, or the agent list in a Chat thread).
    let openDetail: () -> Void
    @State private var allCalls = false
    @State private var agentDetails = false

    var body: some View {
        let models = work.agentCalls.isEmpty ? [] : agentCardModels(work.agentCalls, store: store)
        VStack(alignment: .leading, spacing: 8) {
            Button { withAnimation(reduceMotion ? nil : .snappy) { toggle() } } label: {
                line
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(spoken)
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            .accessibilityHint(open ? "Hides the work" : "Shows agents, files, tool calls, the checklist and timing")
            .accessibilityIdentifier(identifier)
            if open {
                card(models).transition(.opacity)
            }
            ForEach(Array(TurnWork.failedAgents(models).enumerated()), id: \.offset) { _, agent in
                failedAgent(agent)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .sheet(isPresented: $agentDetails) { AgentListView(parentId: work.agentCalls.first?.threadId ?? "") }
    }

    // MARK: The line

    private var identifier: String {
        switch phase {
        case .finished: "work.summary.\(work.turnId)"
        case .running: "chat.status"
        case .waiting: "stream.needsInput"
        }
    }

    private var spoken: String {
        switch phase {
        case .finished: return work.text
        case .running(let line): return "Working: \(work.progressWords(line))"
        case .waiting: return (["Waiting for you"] + work.counts.map(\.text)).joined(separator: ", ")
        }
    }

    @ViewBuilder private var line: some View {
        switch phase {
        case .finished:
            words(lead: work.lead, leadColor: Palette.secondary, middle: [], elapsedSince: nil)
        case .running(let progress):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                WorkingDots().alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
                words(lead: progress.step, leadColor: Palette.secondary, middle: [progress.stepsLabel].compactMap(\.self),
                      elapsedSince: progress.since ?? work.startedAt)
            }
        case .waiting:
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                ZStack {
                    Circle().fill(Palette.approval.opacity(0.28)).frame(width: 12, height: 12)
                    Circle().fill(Palette.approval).frame(width: 6, height: 6)
                }
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
                words(lead: "Waiting for you", leadColor: Palette.approval, middle: [], elapsedSince: work.startedAt)
            }
        }
    }

    /// The line as one text that wraps between its parts, never inside one: the lead, then the middle parts, the ticking
    /// time, the counts (a retried failure in red), and the chevron kept with the last part. Only a live line ticks.
    @ViewBuilder private func words(lead: String, leadColor: Color, middle: [String], elapsedSince: Date?) -> some View {
        if let elapsedSince {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                text(lead: lead, leadColor: leadColor, middle: middle + [WorkFold.compact(max(0, context.date.timeIntervalSince(elapsedSince)))])
            }
        } else {
            text(lead: lead, leadColor: leadColor, middle: middle)
        }
    }

    private func text(lead: String, leadColor: Color, middle: [String]) -> some View {
        var text = AttributedString(Self.unbroken(lead))
        text.foregroundColor = leadColor
        for part in middle.map({ TurnWork.Part(text: $0) }) + work.counts {
            text += AttributedString("\u{00A0}· ")
            var piece = AttributedString(Self.unbroken(part.text))
            if part.failure { piece.foregroundColor = Palette.danger }
            text += piece
        }
        let chevron = Text(Image(systemName: open ? "chevron.down" : "chevron.right")).font(.caption2.weight(.semibold))
        return Text("\(text)\u{00A0}\u{00A0}\(chevron)")
            .font(.subheadline.monospacedDigit())
            .foregroundStyle(Palette.tertiary)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
    }

    /// Spaces inside one part never break the line.
    private static func unbroken(_ text: String) -> String { text.replacingOccurrences(of: " ", with: "\u{00A0}") }

    // MARK: The card

    private func card(_ models: [AgentCardModel]) -> some View {
        let sections = work.sections(allCalls: allCalls)
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(sections.enumerated()), id: \.offset) { index, section in
                if index > 0 { Hairline() }
                VStack(alignment: .leading, spacing: 4) {
                    header(section, models: models)
                    content(section, models: models)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.line, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("work.card")
    }

    private func header(_ section: TurnWork.Section, models: [AgentCardModel]) -> some View {
        HStack(spacing: 8) {
            Text(section.title)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Palette.secondary)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 8)
            meta(section)
                .font(.footnote.monospacedDigit())
                .foregroundStyle(Palette.tertiary)
        }
        .frame(minHeight: 24)
    }

    @ViewBuilder private func meta(_ section: TurnWork.Section) -> some View {
        switch section {
        case .agents(let calls): Text("\(calls.count)")
        case .files(let files):
            let total = files.reduce((0, 0)) { sum, file in
                let c = LineDiff.counts(LineDiff.diff(old: file.oldText, new: file.newText))
                return (sum.0 + c.added, sum.1 + c.removed)
            }
            HStack(spacing: 4) {
                Text("\(files.count) ·")
                Text("+\(total.0)").foregroundStyle(Palette.added)
                Text("−\(total.1)").foregroundStyle(Palette.removed)
            }
        case .calls(_, let total):
            let failed = work.calls.filter { $0.status == .failed }.count
            HStack(spacing: 4) {
                Text("\(total)")
                if failed > 0 { Text("· \(failed) failed").foregroundStyle(Palette.danger) }
            }
        case .checklist(let todos): Text("\(todos.filter { $0.status == .done }.count)/\(todos.count)")
        case .timing: EmptyView()
        }
    }

    @ViewBuilder private func content(_ section: TurnWork.Section, models: [AgentCardModel]) -> some View {
        switch section {
        case .agents(let calls):
            DeskAgentsCard(calls: calls, framed: false)
        case .files(let files):
            ForEach(files) { file in fileRow(file) }
            if files.count > 1 { link("Review all") { perform(.reviewAll) } }
        case .calls(let shown, let total):
            VStack(alignment: .leading, spacing: 2) {
                ForEach(shown, id: \.id) { call in ToolStep(call: call, live: work.live, compact: true) }
            }
            if shown.count < total { link("Show all \(total)") { perform(.showAllCalls) }.accessibilityIdentifier("work.card.showAll") }
        case .checklist(let todos):
            ChecklistCard(todos: todos, framed: false).padding(.vertical, 4)
        case .timing:
            timing(models)
        }
    }

    private func fileRow(_ file: FileChange) -> some View {
        let counts = LineDiff.counts(LineDiff.diff(old: file.oldText, new: file.newText))
        let created = file.oldText.isEmpty
        let name = lastPathComponent(file.path)
        // The folder from the session's project down, as the prototype shows it ("apps/web/src/styles/").
        let root = work.calls.first.flatMap { store.threads[$0.threadId]?.projectRoot }.map { $0.hasSuffix("/") ? $0 : $0 + "/" }
        var folder = String(file.path.dropLast(name.count))
        if let root, folder.hasPrefix(root) { folder.removeFirst(root.count) }
        return Button { perform(.openDiff(path: file.path)) } label: {
            HStack(spacing: 8) {
                Image(systemName: "doc").font(.caption).foregroundStyle(Palette.tertiary)
                Text(name).font(.footnote).foregroundStyle(Palette.primary).lineLimit(1).layoutPriority(1)
                Text(folder).font(.caption).foregroundStyle(Palette.tertiary).lineLimit(1).truncationMode(.head)
                Spacer(minLength: 6)
                if created {
                    Text("new file").font(.footnote).foregroundStyle(Palette.added)
                } else {
                    Text("+\(counts.added)").font(.footnote.monospacedDigit()).foregroundStyle(Palette.added)
                    Text("−\(counts.removed)").font(.footnote.monospacedDigit()).foregroundStyle(Palette.removed)
                }
            }
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(created ? "\(name), new file" : "\(name), \(counts.added) lines added, \(counts.removed) removed")
        .accessibilityHint("Opens this file's diff")
    }

    private func timing(_ models: [AgentCardModel]) -> some View {
        let combined = models.reduce(0.0) { sum, agent in
            guard let start = agent.startedAt, let end = agent.endedAt, end > start else { return sum }
            return sum + end.timeIntervalSince(start)
        }
        return VStack(alignment: .leading, spacing: 4) {
            Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 4) {
                if let started = work.startedAt {
                    pair("Started", started.formatted(date: .omitted, time: .shortened))
                }
                switch phase {
                case .finished:
                    if let duration = work.duration { pair("Worked", MessageTiming.duration(duration)) }
                case .running, .waiting:
                    if let started = work.startedAt {
                        GridRow {
                            Text(phaseWord).foregroundStyle(Palette.tertiary)
                            SecondsLabel(since: started).foregroundStyle(Palette.secondary)
                        }
                    }
                }
                if combined >= 1 { pair("Agents", "\(MessageTiming.duration(combined)) combined") }
                if let model { pair("Model", model) }
            }
            .font(.footnote.monospacedDigit())
            HStack(spacing: 16) {
                link(stepsShown ? "Hide steps" : "Show every step") { withAnimation(reduceMotion ? nil : .snappy) { toggleSteps() } }
                    .accessibilityIdentifier("work.card.steps")
                if case .finished = phase {} else {
                    link("Work details", action: openDetail).accessibilityIdentifier("chat.status.detail")
                }
            }
        }
    }

    private var phaseWord: String {
        if case .waiting = phase { return "Waiting" }
        return "Running"
    }

    private func pair(_ key: String, _ value: String) -> some View {
        GridRow {
            Text(key).foregroundStyle(Palette.tertiary)
            Text(value).foregroundStyle(Palette.secondary)
        }
    }

    private func link(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text("\(title)\u{00A0}\(Text(Image(systemName: "chevron.right")).font(.caption2.weight(.semibold)))")
                .font(.footnote.weight(.medium))
                .foregroundStyle(Palette.secondary)
                .frame(minHeight: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }

    private func perform(_ action: TurnWork.Action) {
        switch action {
        case .openDiff(let path): showChanges(path)
        case .reviewAll: showChanges(nil)
        case .showAllCalls: withAnimation(reduceMotion ? nil : .snappy) { allCalls = true }
        // Agent rows and tool rows act through their own views (the agents card's row, the tool step).
        case .openAgent, .openTool: break
        }
    }

    // MARK: Outside the fold

    /// A failed agent, in red, one tap from its session.
    private func failedAgent(_ agent: AgentCardModel) -> some View {
        let detail: String? = (agent.result ?? agent.step)?.split(separator: "\n").first.map { $0.trimmingCharacters(in: .whitespaces) }
        let name: Text = Text("\(agent.title) failed.").foregroundStyle(Palette.primary).fontWeight(.medium)
        let rest: String = detail.map { " \($0)" } ?? ""
        return Button { if let id = agent.childId { store.open(id) } else { agentDetails = true } } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Circle().fill(Palette.danger).frame(width: 6, height: 6)
                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
                Text("\(name)\(rest)")
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
                    .lineLimit(3)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text("Open\u{00A0}\(Text(Image(systemName: "chevron.right")).font(.caption2.weight(.semibold)))")
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(minHeight: 44)
            .background(Palette.danger.opacity(0.08), in: .rect(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.danger.opacity(0.35), lineWidth: 1))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(agent.title) failed. \(detail ?? "")")
        .accessibilityHint(agent.childId == nil ? "Shows the agents' details" : "Opens this agent's session")
        .accessibilityIdentifier("work.failedAgent")
    }
}

/// The progress line's three working dots; still under Reduce Motion.
struct WorkingDots: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if reduceMotion {
            HStack(spacing: 3) { ForEach(0..<3, id: \.self) { _ in Circle().fill(Palette.accentText).frame(width: 4, height: 4) } }
        } else {
            TimelineView(.animation(minimumInterval: 1 / 20)) { context in
                let t = context.date.timeIntervalSinceReferenceDate
                HStack(spacing: 3) {
                    ForEach(0..<3, id: \.self) { i in
                        let phase = (t / 1.2 - Double(i) * 0.125).truncatingRemainder(dividingBy: 1)
                        Circle().fill(Palette.accentText).frame(width: 4, height: 4)
                            .opacity(0.25 + 0.75 * max(0, sin(phase * .pi * 2.5)))
                    }
                }
            }
            .accessibilityHidden(true)
        }
    }
}
