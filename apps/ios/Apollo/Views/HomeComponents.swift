import SwiftUI

// Small marks shared by Home, the work strip, the Work view and the transcript's folded runs. Colour only as state:
// amber needs the owner, red failed, green done, lilac agents; ink is the chat's own run.

/// A row's state mark: an 8 pt dot or an 11 pt hollow ring, in a fixed 12 pt column.
struct StateMark: View {
    enum Kind: Equatable {
        case amberDot, lilacRing, inkDot, faintRing, redDot, greenDot, none
    }

    let kind: Kind

    var body: some View {
        Group {
            switch kind {
            case .amberDot: dot(Palette.approval)
            case .redDot: dot(Palette.danger)
            case .greenDot: dot(Palette.added)
            case .inkDot: dot(Palette.primary)
            case .lilacRing: ring(Palette.lilac)
            case .faintRing: ring(Palette.secondary.opacity(0.7))
            case .none: Color.clear
            }
        }
        .frame(width: 12, height: 12)
        .accessibilityHidden(true)
    }

    private func dot(_ color: Color) -> some View {
        Circle().fill(color).frame(width: 8, height: 8)
    }

    private func ring(_ color: Color) -> some View {
        Circle().strokeBorder(color, lineWidth: 2).frame(width: 11, height: 11)
    }
}

extension StateMark.Kind {
    init(_ glyph: HomeGlyph) {
        switch glyph {
        case .needsYou: self = .amberDot
        case .agents: self = .lilacRing
        case .run: self = .inkDot
        case .paused: self = .faintRing
        case .failed: self = .redDot
        case .none: self = .none
        }
    }

    /// An agent's state: lilac ring while it runs, amber while it needs the owner, green done, red failed or stopped, faint
    /// ring parked, queued or not loaded.
    init(_ status: AgentStatus) {
        switch status {
        case .running: self = .lilacRing
        case .waiting: self = .amberDot
        case .done: self = .greenDot
        case .failed, .stopped, .blocked: self = .redDot
        case .paused, .queued, .unloaded: self = .faintRing
        }
    }
    // Checklist items use `ChecklistMark` (Components.swift), the calm done / in progress / to do triad, not a dot.
}

/// How long a state has lasted ("12s", "6m", "2h 5m"), redrawn every few seconds; nothing ticks without a start.
struct SinceLabel: View {
    let since: Date
    var until: Date? = nil

    var body: some View {
        if let until {
            Text(HomeInbox.compact(until.timeIntervalSince(since)))
        } else {
            TimelineView(.periodic(from: .now, by: 5)) { context in
                Text(HomeInbox.compact(context.date.timeIntervalSince(since)))
            }
        }
    }
}

/// A checklist's progress, filled in exact proportion to completed items: steps, never time.
struct StepsBar: View {
    let completed: Int
    let total: Int

    var body: some View {
        Capsule()
            .fill(Color.white.opacity(0.16))
            .overlay(alignment: .leading) {
                Capsule()
                    .fill(Palette.lilac)
                    .scaleEffect(x: CGFloat(completed) / CGFloat(max(total, 1)), anchor: .leading)
            }
            .frame(height: 4)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Checklist")
            .accessibilityValue("\(completed) of \(total) steps completed")
    }
}

/// Quiet Pure Codex section label for Home lists and project folders.
struct SectionLabel: View {
    let text: String
    var tint: Color = Palette.secondary

    var body: some View {
        Text(text)
            .font(.caption.weight(.medium))
            .foregroundStyle(tint)
            .textCase(nil)
            .accessibilityAddTraits(.isHeader)
    }
}

/// A small capsule label, such as an agent's role.
struct TinyChip: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.caption2.weight(.medium))
            .foregroundStyle(Palette.primary.opacity(0.85))
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 7)
            .frame(minHeight: 20)
            .background(Color.white.opacity(0.08), in: .capsule)
    }
}

/// One choice among a few, on glass: each segment a full-width 44 pt target.
struct GlassSegments<Value: Hashable>: View {
    let options: [(value: Value, title: String)]
    @Binding var selection: Value

    var body: some View {
        HStack(spacing: 4) {
            ForEach(options.indices, id: \.self) { index in
                let option = options[index]
                let on = option.value == selection
                Button { selection = option.value } label: {
                    Text(option.title)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(on ? Palette.primary : Palette.secondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .frame(maxWidth: .infinity, minHeight: 36)
                        .background(on ? Color.white.opacity(0.12) : .clear, in: .rect(cornerRadius: 11))
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .frame(minHeight: 44)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(.horizontal, 3)
        .glassEffect(.regular, in: .rect(cornerRadius: 14))
    }
}
