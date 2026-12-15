import SwiftUI

/// A Settings row: its name, then the value the server or phone reported (none when nothing was read). Colour only
/// marks state: amber when something waits on the owner.
struct SettingsValueRow: View {
    let title: String
    var value: String?
    var tint: Color = Palette.secondary
    var titleColor: Color = Palette.primary

    var body: some View {
        HStack(spacing: 12) {
            Text(title)
                .font(.body.weight(.medium))
                .foregroundStyle(titleColor)
            Spacer(minLength: 8)
            if let value {
                Text(value)
                    .font(.subheadline)
                    .foregroundStyle(tint)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
        }
        .frame(minHeight: 36)
        .accessibilityElement(children: .combine)
    }
}

/// The Connections row: a dot and the name of each machine, green while healthy, red while failing.
struct SettingsConnectionsRow: View {
    let connections: [Connection]

    var body: some View {
        let summary = SettingsValues.connections(connections)
        HStack(spacing: 12) {
            Text("Connections")
                .font(.body.weight(.medium))
                .foregroundStyle(Palette.primary)
                .layoutPriority(1)
            Spacer(minLength: 8)
            HStack(spacing: 6) {
                ForEach(summary.shown) { connection in
                    HStack(spacing: 5) {
                        if let color = dot(connection.health) {
                            Circle().fill(color).frame(width: 7, height: 7)
                        }
                        Text(connection.name).lineLimit(1)
                    }
                }
                if summary.more > 0 { Text("+\(summary.more)") }
            }
            .font(.subheadline)
            .foregroundStyle(Palette.secondary)
        }
        .frame(minHeight: 36)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibility(summary))
    }

    private func dot(_ health: ConnectionHealth) -> Color? {
        switch health {
        case .ok: Palette.added
        case .error: Palette.danger
        case .unknown: nil
        }
    }

    private func accessibility(_ summary: (shown: [Connection], more: Int)) -> String {
        let names = connections.map { c in c.health == .ok ? "\(c.name), healthy" : c.health == .error ? "\(c.name), failing" : c.name }
        return names.isEmpty ? "Connections" : "Connections: " + names.joined(separator: "; ")
    }
}

/// The account card at the top of Settings: who this phone is signed in as, with the sign-in service's name.
struct SettingsAccountCard: View {
    let name: String?
    private var provider: String { BayIDAuth.shared.config.name }

    var body: some View {
        HStack(spacing: 12) {
            Text(Monogram.letter(name ?? provider))
                .font(.headline)
                .foregroundStyle(Palette.primary)
                .frame(width: 44, height: 44)
                .background(Palette.primary.opacity(0.08), in: .circle)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(name ?? provider)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(Palette.primary)
                Text(name == nil ? "Signed in on this iPhone" : "\(provider) · signed in on this iPhone")
                    .font(.subheadline)
                    .foregroundStyle(Palette.secondary)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}

extension View {
    /// A Settings card: raised rows on the canvas.
    func settingsCard() -> some View {
        listRowBackground(Palette.raised)
    }

    /// Settings' grouped list: native rows on the canvas colour, raised cards.
    func settingsList() -> some View {
        listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Palette.canvas.ignoresSafeArea())
            .listSectionSpacing(14)
    }
}
