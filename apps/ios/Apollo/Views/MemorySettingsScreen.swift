import SwiftUI

/// Settings → Memory: Apollo's automatic memory policy, whether finished app conversations are saved to memory.
struct MemorySettingsScreen: View {
    @Environment(ApolloStore.self) private var store
    @State private var state = MemoryPolicyState()

    var body: some View {
        Form {
            Section {
                Toggle(isOn: Binding(
                    get: { state.policy?.automatic.app ?? false },
                    set: { value in Task { await state.save(app: value, store: store) } }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("App conversations")
                        Text("Finished replies in every chat, with or without a project.").font(.footnote).foregroundStyle(Palette.secondary)
                    }
                }
                .disabled(state.busy || state.policy?.canSave != true || store.link != .online)
                .accessibilityIdentifier("memory.automatic.app")
            } header: {
                Text("Automatic memory")
            } footer: {
                if let policy = state.policy { Text(policy.scope) }
            }

            if let policy = state.policy, !policy.available {
                Section { Text("The memory policy can't be read, so automatic saving is blocked.").foregroundStyle(Palette.danger) }
            }
            if store.link != .online || state.busy || state.error != nil {
                Section {
                    if store.link != .online { Text("\(store.link.label). Reconnect to change automatic memory.").foregroundStyle(Palette.secondary) }
                    if state.busy { ProgressView() }
                    if let error = state.error {
                        ErrorLine(message: error)
                        Button("Retry") { Task { await state.load(store) } }
                            .disabled(state.busy || store.link != .online)
                    }
                }
            }
        }
        .navigationTitle("Memory")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: store.attachCount) { await state.load(store) }
    }
}
