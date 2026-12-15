import SwiftUI

// Desk's shared controls: the permission-mode chip and its menu, the context ring, the top bar, and the shell's
// actions that a session screen reaches through the environment.

extension EnvironmentValues {
    /// Opens the sessions drawer (the top bar's menu button).
    @Entry var openDrawer: () -> Void = {}
    /// Returns to the session an agent was opened from; nil when there is none to go back to.
    @Entry var deskBack: DeskBack? = nil
    /// A SwiftUI preview's or snapshot's request to show a session with a panel already open.
    @Entry var deskPreview: DeskPreview = []
    /// A preview's or snapshot's text already typed in the composer (the slash list open, say).
    @Entry var deskPreviewDraft: String? = nil
}

/// Panels a preview opens on appear; the app itself always starts with none.
struct DeskPreview: OptionSet {
    let rawValue: Int
    static let modeMenu = DeskPreview(rawValue: 1)
    static let activity = DeskPreview(rawValue: 2)
    /// With `.activity`: the sheet opens on its Connectors section.
    static let connectors = DeskPreview(rawValue: 4)
    /// With `.activity`: the sheet opens on its Nested sessions section.
    static let nested = DeskPreview(rawValue: 8)
    /// The newest turn's summary line opens on its card (the running turn's line is the progress line).
    static let progress = DeskPreview(rawValue: 16)
}

/// Where Back goes: the session this one was opened from.
struct DeskBack {
    let title: String
    let action: () -> Void
}

extension PermissionMode {
    var tint: Color {
        switch self {
        case .ask: Palette.secondary
        case .acceptEdits: Palette.modeEdits
        case .plan: Palette.modePlan
        case .auto: Palette.accentText
        case .fullAccess: Palette.modeFull
        }
    }
}

/// The composer's permission-mode chip; it opens the five modes with what each lets Apollo do.
struct ModeChip: View {
    /// nil: not known yet (a new session before the server's default arrives).
    let mode: PermissionMode?
    let choose: (PermissionMode) -> Void
    @State private var showing: Bool
    @Environment(\.deskPreview) private var preview

    init(mode: PermissionMode?, startOpen: Bool = false, choose: @escaping (PermissionMode) -> Void) {
        self.mode = mode
        self.choose = choose
        _showing = State(initialValue: startOpen)
    }

    var body: some View {
        Button { showing = true } label: {
            Text(mode?.short ?? "Mode")
                .font(.subheadline)
                .foregroundStyle(mode?.tint ?? Palette.secondary)
                .lineLimit(1)
                .padding(.horizontal, 9)
                .frame(height: 32)
                .frame(minHeight: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Permission mode: \(mode?.label ?? "not set")")
        .accessibilityHint("Chooses what Apollo may do without asking")
        .accessibilityIdentifier("composer.mode")
        .popover(isPresented: $showing, arrowEdge: .bottom) {
            menu.presentationCompactAdaptation(.popover)
        }
        .task {
            guard preview.contains(.modeMenu) else { return }
            try? await Task.sleep(for: .milliseconds(600))
            showing = true
        }
    }

    private var menu: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(PermissionMode.order) { option in
                Button {
                    showing = false
                    if option != mode { choose(option) }
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Image(systemName: "checkmark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Palette.accentText)
                            .opacity(option == mode ? 1 : 0)
                            .frame(width: 14)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(option.label)
                                .font(.subheadline)
                                .foregroundStyle(option == .ask ? Palette.primary : option.tint)
                            Text(option.detail)
                                .font(.caption)
                                .foregroundStyle(Palette.tertiary)
                                .fixedSize(horizontal: false, vertical: true)
                            if let long = option.longDetail {
                                Text(long)
                                    .font(.caption2)
                                    .foregroundStyle(Palette.tertiary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .frame(minHeight: 44)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(option.label)
                .accessibilityValue(option == mode ? "Selected" : "")
                .accessibilityHint(option.detail)
                .accessibilityAddTraits(option == mode ? .isSelected : [])
                .accessibilityIdentifier("mode.\(option.rawValue)")
            }
            Rectangle().fill(Palette.hairline).frame(height: 1).padding(.top, 4)
            Text("Shift+Tab in the composer cycles modes on a keyboard.")
                .font(.caption2)
                .foregroundStyle(Palette.tertiary)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
        }
        .padding(.vertical, 6)
        .frame(width: 300)
        .background(Palette.popover)
    }
}

/// The share of the context window the last request used, as a small ring; nil before any usage is reported.
struct ContextRing: View {
    let fraction: Double?
    var size: CGFloat = 20

    var body: some View {
        let color: Color = (fraction ?? 0) >= 0.9 ? Palette.danger : (fraction ?? 0) >= 0.7 ? Palette.approval : Palette.accent
        ZStack {
            Circle().stroke(Color.white.opacity(0.16), lineWidth: 2.4)
            if let fraction, fraction > 0 {
                Circle()
                    .trim(from: 0, to: min(1, fraction))
                    .stroke(color, style: StrokeStyle(lineWidth: 2.4, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// What a session's context gauge reads: the last request's input against its window.
struct ContextUsage: Equatable {
    let fraction: Double?
    let label: String
    let inputTokens: Double?

    @MainActor init(thread: ChatThread, store: ApolloStore) {
        let transcript = store.transcript(for: thread.id)
        let status = RequestStatus(thread: thread, items: transcript.items, turns: transcript.turns)
        let capacity = status.reportedContextWindow ?? store.models.first { $0.id == status.actualModel }?.contextWindow
        inputTokens = status.reportedInputTokens
        if let input = status.reportedInputTokens, let limit = capacity, limit > 0 {
            let f = min(1, max(0, input / limit))
            fraction = f
            label = "\(Int((f * 100).rounded()))%"
        } else {
            fraction = nil
            label = status.reportedInputTokens.map { "\(tokenCount($0)) tokens" } ?? "Not reported yet"
        }
    }
}

/// Desk's iPhone top bar: the drawer button (Back beside it for an agent opened from its parent), the centred title
/// with "project · computer" under it (tap for the session menu), and the context ring (the activity sheet).
struct DeskTopBar<TitleMenu: View>: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.openDrawer) private var openDrawer
    @Environment(\.deskBack) private var back
    let title: String
    let subtitle: String
    /// The session in view, so the drawer button's amber mark speaks only for the others.
    var current: String? = nil
    var context: ContextUsage? = nil
    var openActivity: (() -> Void)? = nil
    @ViewBuilder let menu: () -> TitleMenu

    var body: some View {
        let othersNeedYou = store.threads.values.contains { $0.status == .waitingApproval && $0.id != current }
        HStack(spacing: 2) {
            Button(action: openDrawer) {
                Image(systemName: "line.3.horizontal")
                    .font(.system(size: 19, weight: .regular))
                    .foregroundStyle(Palette.primary)
                    .frame(width: 44, height: 44)
                    .overlay(alignment: .topTrailing) {
                        if othersNeedYou {
                            Circle().fill(Palette.approval).frame(width: 8, height: 8).offset(x: -8, y: 9)
                        }
                    }
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Sessions")
            .accessibilityValue(othersNeedYou ? "A session needs you" : "")
            .accessibilityIdentifier("desk.drawer")
            if let back {
                Button(action: back.action) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(Palette.secondary)
                        .frame(width: 36, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Back to \(back.title)")
                .accessibilityIdentifier("desk.back")
            }
            Menu {
                menu()
            } label: {
                VStack(spacing: 1) {
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Palette.primary)
                        .lineLimit(1)
                    if !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(Palette.tertiary)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44)
                .contentShape(.rect)
            }
            .accessibilityLabel("\(title), \(subtitle)")
            .accessibilityHint("Session menu")
            .accessibilityIdentifier("thread.title")
            if let openActivity {
                Button(action: openActivity) {
                    ContextRing(fraction: context?.fraction)
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Activity")
                .accessibilityValue(context.map { "Context \($0.label) used" } ?? "")
                .accessibilityHint("Shows environment, context, connectors, nested sessions and outputs")
                .accessibilityIdentifier("desk.activity")
            } else {
                Color.clear.frame(width: back == nil ? 44 : 80, height: 44)
            }
        }
        .padding(.horizontal, 6)
        .frame(height: 52)
        .background(Palette.canvas)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.hairline).frame(height: 1) }
    }
}
