import ActivityKit
import SwiftUI
import WidgetKit

@main
struct ApolloActivityWidgets: WidgetBundle {
    var body: some Widget {
        ApolloRunActivity()
    }
}

/// An Apollo run on the Lock Screen and in the Dynamic Island: warm graphite like the app, colour only for an
/// approval, a failure or a finished run. Taps open the chat.
struct ApolloRunActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ApolloActivityAttributes.self) { context in
            LockScreenRun(title: context.attributes.title, look: Look(context.state, stale: context.isStale))
                .activityBackgroundTint(Ink.canvas)
                .activitySystemActionForegroundColor(Ink.primary)
                .widgetURL(context.attributes.url)
        } dynamicIsland: { context in
            let look = Look(context.state, stale: context.isStale)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Image(systemName: look.symbol)
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(look.tint)
                        .accessibilityHidden(true)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    ApolloMark()
                        .stroke(Ink.secondary, style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                        .frame(width: 20, height: 20)
                        .accessibilityHidden(true)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(context.attributes.title)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Ink.secondary)
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(look.headline).font(.headline)
                        if let detail = look.detail {
                            Text(detail).font(.caption).foregroundStyle(Ink.secondary).lineLimit(2)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .combine)
                }
            } compactLeading: {
                ApolloMark()
                    .stroke(Ink.primary, style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                    .frame(width: 16, height: 16)
                    .accessibilityLabel("Apollo")
            } compactTrailing: {
                Image(systemName: look.symbol)
                    .foregroundStyle(look.tint)
                    .accessibilityLabel(look.headline)
            } minimal: {
                Image(systemName: look.symbol)
                    .foregroundStyle(look.tint)
                    .accessibilityLabel(look.headline)
            }
            .widgetURL(context.attributes.url)
            .keylineTint(look.tint)
        }
    }
}

/// The Lock Screen and banner presentation.
struct LockScreenRun: View {
    let title: String
    let look: Look

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: look.symbol)
                .font(.title3.weight(.semibold))
                .foregroundStyle(look.tint)
                .frame(width: 28, height: 28)
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Ink.secondary)
                    .lineLimit(1)
                Text(look.headline)
                    .font(.headline)
                    .foregroundStyle(Ink.primary)
                if let detail = look.detail {
                    Text(detail)
                        .font(.subheadline)
                        .foregroundStyle(Ink.secondary)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 0)
            ApolloMark()
                .stroke(Ink.secondary, style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                .frame(width: 22, height: 22)
                .accessibilityHidden(true)
        }
        .padding(16)
        .accessibilityElement(children: .combine)
    }
}

/// How a state reads. Past its stale date an unfinished run may have moved on, so it says so instead of claiming it
/// is still working; a finished, failed or stopped run never goes stale.
struct Look {
    let state: ApolloActivityAttributes.ContentState
    let outdated: Bool

    init(_ state: ApolloActivityAttributes.ContentState, stale: Bool) {
        self.state = state
        outdated = stale && !state.status.isTerminal
    }

    var headline: String { outdated ? "May be out of date" : status }

    /// The summary unless it only repeats the headline; once outdated, what it last showed.
    var detail: String? {
        if outdated { return "\(status) when last seen. Open Apollo to refresh." }
        return state.summary == status ? nil : state.summary
    }

    private var status: String {
        switch state.status {
        case .working: "Working"
        case .needsInput: "Needs your approval"
        case .completed: "Finished"
        case .failed: "Failed"
        case .interrupted: "Stopped"
        }
    }

    var symbol: String {
        if outdated { return "clock.badge.exclamationmark" }
        switch state.status {
        case .working: return "ellipsis.circle"
        case .needsInput: return "hand.raised.fill"
        case .completed: return "checkmark.circle.fill"
        case .failed: return "exclamationmark.triangle.fill"
        case .interrupted: return "stop.circle.fill"
        }
    }

    var tint: Color {
        if outdated { return Ink.secondary }
        switch state.status {
        case .working: return Ink.primary
        case .needsInput: return Ink.approval
        case .completed: return Ink.added
        case .failed: return Ink.danger
        case .interrupted: return Ink.secondary
        }
    }
}

/// The app's `Palette` (Views/Components.swift), which the extension does not link.
private enum Ink {
    static let canvas = Color(red: 0.043, green: 0.039, blue: 0.035)
    static let primary = Color(red: 0.96, green: 0.94, blue: 0.91)
    static let secondary = Color(red: 0.67, green: 0.64, blue: 0.61)
    static let approval = Color(red: 0.96, green: 0.69, blue: 0.29)
    static let danger = Color(red: 1.0, green: 0.46, blue: 0.43)
    static let added = Color(red: 0.43, green: 0.81, blue: 0.54)
}

/// The app's `ApolloMark` (the Apollo capsule) on the same 24-unit grid; the extension does not link the app.
private struct ApolloMark: Shape {
    func path(in rect: CGRect) -> Path {
        let unit = min(rect.width, rect.height) / 24
        let origin = CGPoint(x: rect.midX - 12 * unit, y: rect.midY - 12 * unit)
        func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: origin.x + x * unit, y: origin.y + y * unit) }
        var path = Path()
        path.move(to: point(10.6, 5.2))
        path.addQuadCurve(to: point(13.4, 5.2), control: point(12, 4.7))
        path.addLine(to: point(17.2, 15.6))
        path.addQuadCurve(to: point(6.8, 15.6), control: point(12, 16.8))
        path.closeSubpath()
        path.move(to: point(6.6, 18.2))
        path.addQuadCurve(to: point(17.4, 18.2), control: point(12, 19.5))
        path.addEllipse(in: CGRect(origin: point(10.3, 9.5), size: CGSize(width: 3.4 * unit, height: 3.4 * unit)))
        return path
    }
}
