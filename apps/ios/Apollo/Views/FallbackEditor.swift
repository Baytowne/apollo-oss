import SwiftUI

/// Edits an explicit ordered chain. A failed or unsupported save keeps the draft on screen.
struct FallbackEditor: View {
    @Environment(ApolloStore.self) private var store
    let threadId: String?
    /// A model role's chain instead of a chat's: its primary, saved chain, and a save that returns an error or nil.
    private var role: (primary: String?, chain: [ModelFallback], save: ([ModelFallback]) async -> String?)?
    @State private var chain: [ModelFallback] = []
    @State private var loaded = false
    @State private var saving = false
    @State private var error: String?
    @State private var notice: String?
    @State private var saved = false

    init(threadId: String?) { self.threadId = threadId; role = nil }

    init(rolePrimary: String?, chain: [ModelFallback], save: @escaping ([ModelFallback]) async -> String?) {
        threadId = nil
        role = (rolePrimary, chain, save)
    }

    private var primary: String? {
        if let role { return role.primary }
        return threadId.flatMap { store.threads[$0]?.model } ?? store.draft.model ?? store.defaultModel
    }

    var body: some View {
        Form {
            Section {
                if chain.isEmpty { Text("No fallback models configured.").foregroundStyle(Palette.secondary) }
                ForEach(chain.indices, id: \.self) { index in
                    VStack(alignment: .leading, spacing: 8) {
                        Text("\(index + 1). \(modelName(chain[index].model, in: store.models))")
                            .font(.headline).fixedSize(horizontal: false, vertical: true)
                        Text(chain[index].model).font(.caption).foregroundStyle(Palette.secondary).textSelection(.enabled)
                        Picker("Effort", selection: Binding(get: { chain[index].thinking ?? .auto }, set: {
                            chain[index].thinking = $0; saved = false
                        })) {
                            let choices = effortChoices(model: chain[index].model, models: store.models)
                            if let level = chain[index].thinking, !choices.contains(level) {
                                Text("\(level.label) (not offered)").tag(level)
                            }
                            ForEach(choices, id: \.self) { Text($0.label).tag($0) }
                        }
                        .disabled(saving)
                        HStack {
                            Button { chain.swapAt(index, index - 1); saved = false } label: {
                                Image(systemName: "arrow.up").frame(minWidth: 44, minHeight: 44)
                            }.accessibilityLabel("Move fallback up").disabled(index == 0 || saving)
                            Button { chain.swapAt(index, index + 1); saved = false } label: {
                                Image(systemName: "arrow.down").frame(minWidth: 44, minHeight: 44)
                            }.accessibilityLabel("Move fallback down").disabled(index == chain.count - 1 || saving)
                            Spacer()
                            Button(role: .destructive) { chain.remove(at: index); saved = false } label: {
                                Image(systemName: "trash").frame(minWidth: 44, minHeight: 44)
                            }.accessibilityLabel("Remove fallback").disabled(saving)
                        }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.borderless)
                        .frame(minHeight: 44)
                    }
                    .padding(.vertical, 4)
                }
                if chain.count < 5 {
                    NavigationLink {
                        FallbackCatalog(excluding: Set(chain.map(\.model) + [primary].compactMap { $0 })) { model in
                            chain.append(ModelFallback(model: model, thinking: .auto))
                            saved = false
                        }
                    } label: { Label("Add fallback model", systemImage: "plus") }
                    .disabled(saving)
                }
            } header: { Text("Try in this order") } footer: {
                Text("Up to five models. Apollo automatically tries this chain when an eligible model request fails, and reports each switch in the conversation. Changes during a turn apply next turn.")
            }
            Section {
                Button(saving ? "Saving…" : "Save fallbacks") { Task { await save() } }.disabled(saving)
                if saved { Label("Fallbacks saved", systemImage: "checkmark").foregroundStyle(Palette.secondary) }
                if let notice { Text(notice).font(.footnote) }
                if let error { ErrorLine(message: error) }
            }
        }
        .navigationTitle("Fallback models")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            guard !loaded else { return }
            chain = role?.chain ?? threadId.flatMap { store.threads[$0]?.fallbackChain_v1 } ?? (threadId == nil ? store.draft.fallbackChain : [])
            loaded = true
        }
    }

    private func save() async {
        guard !saving else { return }
        saving = true
        error = nil
        notice = nil
        saved = false
        defer { saving = false }
        guard chain.count <= 5 else { error = "Choose at most five fallback models."; return }
        guard Set(chain.map(\.model)).count == chain.count, !chain.contains(where: { $0.model == primary }) else {
            error = "Each fallback must be different from the primary model and other fallbacks."; return
        }
        for entry in chain {
            guard let model = store.models.first(where: { $0.id == entry.model }) else {
                error = "The catalog no longer offers \(entry.model). Remove it or refresh the model catalog before saving."; return
            }
            if let effort = entry.thinking, !effortChoices(model: model.id, models: store.models).contains(effort) {
                error = "\(modelName(model.id, in: store.models)) does not offer \(effort.label) effort. Choose one of its available efforts."; return
            }
        }
        if let role {
            if let problem = await role.save(chain) { error = problem } else { saved = true }
            return
        }
        guard let threadId else { store.draft.fallbackChain = chain; saved = true; return }
        do {
            let updated = try await store.update(threadId, ["fallbackChain_v1": .array(chain.map(\.json))])
            guard (updated.fallbackChain_v1 ?? []) == chain else {
                error = "The server did not confirm these fallbacks. Your draft is still here; update the server or try again."
                return
            }
            saved = true
            if updated.isBusy { notice = "Saved for the next turn." }
        } catch { self.error = describe(error) }
    }
}

private struct FallbackCatalog: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let excluding: Set<String>
    let choose: (String) -> Void
    @State private var query = ""

    private var matches: [ModelInfo] {
        store.models.filter {
            !excluding.contains($0.id) && (query.isEmpty || $0.id.localizedStandardContains(query) || ($0.displayName ?? "").localizedStandardContains(query))
        }
    }

    var body: some View {
        List(matches) { model in
            Button {
                choose(model.id)
                dismiss()
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Text(modelName(model.id, in: store.models)).foregroundStyle(Palette.primary)
                    Text(model.id).font(.caption).foregroundStyle(Palette.secondary)
                }
                .fixedSize(horizontal: false, vertical: true)
                .frame(minHeight: 44)
            }
        }
        .overlay { if matches.isEmpty { ContentUnavailableView.search(text: query) } }
        .searchable(text: $query, prompt: "Search all models")
        .refreshable { await store.refreshModels() }
        .navigationTitle("Add fallback")
        .navigationBarTitleDisplayMode(.inline)
    }
}
