import SwiftUI

/// Connects with the core's address and its config token instead of a sign-in. Both are saved together in this
/// iPhone's Keychain; the token field is never filled back in.
struct ManualConnectScreen: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var token = ""
    @State private var error: String?

    var body: some View {
        Form {
            Section("Address") {
                TextField("wss://host:8443/rpc", text: $address)
                    .font(.callout.monospaced())
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityLabel("Core address")
                    .accessibilityIdentifier("manual.address")
            }
            Section {
                SecureField("Token", text: $token)
                    .font(.callout.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("manual.token")
            } header: {
                Text("Token")
            } footer: {
                VStack(alignment: .leading, spacing: 6) {
                    if let error {
                        Text(error).foregroundStyle(Palette.danger)
                    }
                    Text(ManualConnection.hint)
                }
            }
            Section {
                Button("Connect") { connect() }
                    .disabled(address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("manual.connect")
            }
        }
        .navigationTitle("Connect with a Token")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { if address.isEmpty { address = store.coreURLString } }
    }

    private func connect() {
        do {
            try store.connectManually(.shared, urlText: address, tokenText: token)
            token = ""
            error = nil
            dismiss()
        } catch {
            self.error = describe(error)
        }
    }
}
