import SwiftUI

/// Owner-assigned model roles: subagents can only run on a role that has a model. Every change sends the full list.
struct ModelRolesScreen: View {
    @Environment(ApolloStore.self) private var store
    @Binding var roles: [ModelRole]?
    @State private var error: String?
    @State private var adding = false

    private var list: [ModelRole] { roles ?? [] }

    var body: some View {
        Form {
            if let error {
                Section { Text(error).foregroundStyle(.red).font(.footnote) }
            }
            Section {
                ForEach(list) { role in
                    NavigationLink {
                        ModelRoleEditor(name: role.name, roles: $roles, save: save)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(role.name).font(.body.monospaced())
                            if !role.description.isEmpty {
                                Text(role.description).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                            }
                            Text(summary(role)).font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityIdentifier("modelRoles.role.\(role.name)")
                }
                .onDelete { offsets in
                    var next = list
                    next.remove(atOffsets: offsets)
                    Task { await save(next) }
                }
            } footer: {
                Text("Agents can delegate to these roles or name a model themselves. A role without a model is not offered.")
            }
        }
        .navigationTitle("Model Roles")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button("Add", systemImage: "plus") { adding = true }
                    .disabled(list.count >= ModelRoles.maxRoles)
                    .accessibilityIdentifier("modelRoles.add")
            }
        }
        .sheet(isPresented: $adding) {
            NewModelRoleSheet(existing: list) { role in await save(list + [role]) }
        }
    }

    private func summary(_ role: ModelRole) -> String {
        guard let model = role.model else { return "Not set" }
        let name = modelName(model, in: store.models)
        let base = role.thinking == .auto ? name : "\(name) · \(role.thinking.label)"
        return role.fallbacks.isEmpty ? base : "\(base) · \(role.fallbacks.count) fallback\(role.fallbacks.count == 1 ? "" : "s")"
    }

    /// Sends the full list; on an error shows the server's message and reloads what the core has.
    @discardableResult
    private func save(_ next: [ModelRole]) async -> Bool {
        let before = roles
        roles = next
        do {
            roles = try await store.saveModelRoles(next) ?? next
            error = nil
            return true
        } catch {
            self.error = errorSummary(error.localizedDescription)
            roles = (try? await store.loadModelRoles()) ?? before
            return false
        }
    }
}

private struct ModelRoleEditor: View {
    @Environment(ApolloStore.self) private var store
    let name: String
    @Binding var roles: [ModelRole]?
    let save: ([ModelRole]) async -> Bool

    private var role: ModelRole? { roles?.first { $0.name == name } }

    private func change(_ edit: (inout ModelRole) -> Void) {
        guard var next = roles, let index = next.firstIndex(where: { $0.name == name }) else { return }
        edit(&next[index])
        Task { _ = await save(next) }
    }

    var body: some View {
        if let role {
            Form {
                Section {
                    NavigationLink {
                        ModelChooser(selected: role.model) { id in change { $0.choose(model: id, models: store.models) } }
                    } label: {
                        LabeledContent("Model", value: role.model.map { modelName($0, in: store.models) } ?? "Not set")
                    }
                    .accessibilityIdentifier("modelRoles.model")
                    if role.model != nil {
                        Button("Clear Model", role: .destructive) { change { $0.choose(model: nil, models: store.models) } }
                    }
                    let levels = effortChoices(model: role.model, models: store.models)
                    Picker("Effort", selection: Binding(get: { role.thinking }, set: { level in change { $0.thinking = level } })) {
                        ForEach(levels, id: \.self) { Text($0.label).tag($0) }
                    }
                    .disabled(role.model == nil || levels.count < 2)
                    .accessibilityIdentifier("modelRoles.effort")
                } header: {
                    Text(role.description.isEmpty ? role.name : role.description)
                }
                if let model = role.model {
                    Section {
                        NavigationLink {
                            FallbackEditor(rolePrimary: model, chain: role.fallbacks) { chain in
                                guard var next = roles, let index = next.firstIndex(where: { $0.name == name }) else { return "This role no longer exists." }
                                next[index].fallbacks = chain
                                return await save(next) ? nil : "Not saved. Model Roles shows the reason."
                            }
                        } label: {
                            LabeledContent("Fallback models", value: role.fallbacks.isEmpty ? "None" : "\(role.fallbacks.count)")
                        }
                        .accessibilityIdentifier("modelRoles.fallbacks")
                    } footer: {
                        Text("Tried in order if this role's model fails before answering.")
                    }
                }
            }
            .navigationTitle(role.name)
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}

private struct NewModelRoleSheet: View {
    @Environment(\.dismiss) private var dismiss
    let existing: [ModelRole]
    let add: (ModelRole) async -> Bool
    @State private var name = ""
    @State private var description = ""

    private var problem: String? {
        (name.isEmpty ? nil : ModelRoles.nameProblem(name, existing: existing)) ?? ModelRoles.descriptionProblem(description)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("name (e.g. researcher)", text: $name)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .font(.body.monospaced())
                    TextField("Description", text: $description, axis: .vertical)
                } footer: {
                    Text(problem ?? "Pick its model afterwards; a role without a model is not offered to agents.")
                        .foregroundStyle(problem == nil ? Color.secondary : Color.red)
                }
            }
            .navigationTitle("New Role")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Add") {
                        Task {
                            if await add(ModelRole(name: name, description: description)) { dismiss() }
                        }
                    }
                    .disabled(name.isEmpty || ModelRoles.nameProblem(name, existing: existing) != nil || problem != nil)
                }
            }
        }
    }
}
