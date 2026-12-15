import SwiftUI

/// The manifest's title when the core sent one (`PluginSummary.title`), else the id.
private func pluginTitle(_ id: String, _ title: String? = nil) -> String { title ?? id }

/// The plugins the Apollo server runs, read fresh from `settings/get`, and the way to add one from a folder on that
/// server. Each opens its own screen with what it can reach and its settings.
struct PluginsScreen: View {
    @Environment(ApolloStore.self) private var store
    @State private var snapshot: PluginSettingsSnapshot?
    @State private var error: String?

    private var plugins: [PluginSummary] { (snapshot?.plugins ?? store.server?.plugins ?? []).sorted { $0.id < $1.id } }

    var body: some View {
        Form {
            Section {
                NavigationLink("Add a Plugin") { AddPluginScreen { snapshot = $0 } }
                    .accessibilityIdentifier("plugins.add")
            }
            Section("On This Server") {
                ForEach(plugins) { plugin in
                    NavigationLink {
                        PluginScreen(plugin: plugin, settings: snapshot?.settings.pluginSettings[plugin.id] ?? [:]) { snapshot = $0 }
                    } label: {
                        PluginRow(plugin: plugin)
                    }
                    .disabled(snapshot == nil)
                }
            }
            if let error {
                Section { ErrorLine(message: error) }
            }
        }
        .navigationTitle("Plugins")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task(id: store.attachCount) { await load() }
    }

    private func load() async {
        do {
            snapshot = try await store.call("settings/get")
            error = nil
        } catch {
            self.error = describe(error)
        }
    }
}

private struct PluginRow: View {
    let plugin: PluginSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Text(pluginTitle(plugin.id, plugin.title))
                    .font(.callout.monospaced())
                    .foregroundStyle(Palette.primary)
                Spacer()
                if plugin.builtin == true {
                    Text("Built in")
                        .font(.caption)
                        .foregroundStyle(Palette.secondary)
                }
                Text(plugin.state)
                    .font(.caption)
                    .foregroundStyle(plugin.error != nil || plugin.state == "error" ? Palette.danger : Palette.secondary)
            }
            if let error = plugin.error {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(Palette.secondary)
                    .lineLimit(3)
            }
        }
    }
}

/// `plugins/inspect`: what a plugin folder on the server asks for, shown before the owner trusts it.
struct PluginManifestInfo: Decodable, Equatable, Sendable {
    let id: String
    let version: String
    /// Absolute folder on the server.
    let path: String
    let permissions: [String]
    /// Names of the server's secrets it may read.
    let secretRefs: [String]
    let tools: [String]
    let providers: [String]
    let installed: Bool
}

/// Adds a plugin from a folder on the Apollo server's computer: the core reads its manifest first, the owner reviews
/// exactly what it asks for, and only an explicit trust installs it with that grant.
private struct AddPluginScreen: View {
    @Environment(ApolloStore.self) private var store
    let onInstalled: (PluginSettingsSnapshot) -> Void
    @State private var path = ""
    @State private var info: PluginManifestInfo?
    @State private var trusted = false
    @State private var busy = false
    @State private var installed: String?
    @State private var error: String?

    private var typed: String { path.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        Form {
            Section {
                TextField("Folder", text: $path, prompt: Text("/path/to/plugin-folder"))
                    .font(path.isEmpty ? Font.body : Font.body.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.go)
                    .onSubmit { Task { await review() } }
                    .disabled(busy)
                    .onChange(of: path) {
                        info = nil
                        trusted = false
                        installed = nil
                    }
                    .accessibilityIdentifier("plugins.path")
                Button("Review Plugin") { Task { await review() } }
                    .disabled(busy || typed.isEmpty)
                    .accessibilityIdentifier("plugins.review")
            } header: {
                Text("Folder on the Apollo Server")
            } footer: {
                Text("The full path of an unpacked Apollo plugin on the computer running Apollo, not a folder on this phone.")
            }
            if let info { review(info) }
            if let installed {
                Section { Label("\(installed) is installed and running.", systemImage: "checkmark.circle") }
            }
            if let error {
                Section { ErrorLine(message: error) }
            }
        }
        .navigationTitle("Add a Plugin")
        .navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder private func review(_ info: PluginManifestInfo) -> some View {
        Section {
            LabeledContent("Plugin", value: "\(pluginTitle(info.id)) \(info.version)")
            LabeledContent("Access", value: info.permissions.isEmpty ? "Nothing extra" : info.permissions.joined(separator: ", "))
            if !info.secretRefs.isEmpty { LabeledContent("Secrets it can read", value: info.secretRefs.joined(separator: ", ")) }
            if !info.tools.isEmpty { LabeledContent("Tools", value: info.tools.joined(separator: ", ")) }
            if !info.providers.isEmpty { LabeledContent("Models from", value: info.providers.joined(separator: ", ")) }
            Toggle("I trust this plugin and allow this access", isOn: $trusted)
                .disabled(busy)
                .accessibilityIdentifier("plugins.trust")
        } header: {
            Text(info.installed ? "Already Installed · Review Again" : "Review")
        } footer: {
            Text("Plugins run code on the Apollo server's computer. Only install one from an author you trust; these permissions are not a sandbox.")
        }
        Section {
            Button(info.installed ? "Reinstall Plugin" : "Install Plugin") { Task { await install(info) } }
                .disabled(busy || !trusted)
                .accessibilityIdentifier("plugins.install")
        }
    }

    private func review() async {
        guard !typed.isEmpty, !busy else { return }
        busy = true
        defer { busy = false }
        info = nil
        trusted = false
        do {
            info = try await store.call("plugins/inspect", ["path": .string(typed)])
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    /// Grants exactly what the review showed; the core refuses a grant that no longer matches the manifest.
    private func install(_ info: PluginManifestInfo) async {
        guard trusted, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let result: PluginSettingsSnapshot = try await store.call("plugins/install", [
                "path": .string(info.path),
                "permissions": .array(info.permissions.map(JSONValue.string)),
                "secretRefs": .array(info.secretRefs.map(JSONValue.string)),
            ])
            onInstalled(result)
            await store.refreshModels()
            installed = pluginTitle(info.id)
            self.info = nil
            trusted = false
            error = nil
        } catch {
            self.error = describe(error)
        }
    }
}

/// One scalar setting from a plugin's `settingsSchema`: text, a whole number, a number, on/off, or one of a list.
struct PluginSettingField: Identifiable, Equatable {
    enum Kind: Equatable { case text, integer, number, toggle, choice([String]) }
    let key: String
    let kind: Kind
    let detail: String?
    let fallback: String?
    var id: String { key }
}

/// The schema's top-level scalar properties, by name; anything nested is left to the server's config file.
func pluginSettingFields(_ schema: JSONValue?) -> [PluginSettingField] {
    guard case .object(let root)? = schema, case .object(let properties)? = root["properties"] else { return [] }
    return properties.keys.sorted().compactMap { key in
        guard case .object(let spec)? = properties[key], case .string(let type)? = spec["type"] else { return nil }
        guard key != "homeDir", key != "stateDir", spec["readOnly"] != .bool(true) else { return nil }
        let kind: PluginSettingField.Kind
        var options: [String] = []
        if case .array(let values)? = spec["enum"] {
            for case .string(let option) in values { options.append(option) }
        }
        if !options.isEmpty {
            kind = .choice(options)
        } else {
            switch type {
            case "string": kind = .text
            case "integer": kind = .integer
            case "number": kind = .number
            case "boolean": kind = .toggle
            default: return nil
            }
        }
        let detail: String? = if case .string(let d)? = spec["description"] { d } else { nil }
        return PluginSettingField(key: key, kind: kind, detail: detail, fallback: spec["default"].map(\.text))
    }
}

/// `settings` with `drafts` applied: an empty field goes back to the plugin's default, anything else is typed by its
/// field; text that isn't a valid number is an error naming the field, and nothing is sent.
func pluginSettingsApplying(_ drafts: [String: String], fields: [PluginSettingField], to settings: [String: JSONValue]) throws -> [String: JSONValue] {
    var next = settings
    for field in fields {
        guard let raw = drafts[field.key] else { continue }
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty {
            next[field.key] = nil
            continue
        }
        switch field.kind {
        case .text, .choice: next[field.key] = .string(text)
        case .toggle: next[field.key] = .bool(text == "true")
        case .integer:
            guard let value = Int(text) else { throw RPCError(code: .invalidParams, message: "\(field.key) must be a whole number.") }
            next[field.key] = .int(value)
        case .number:
            guard let value = Double(text), value.isFinite else { throw RPCError(code: .invalidParams, message: "\(field.key) must be a number.") }
            next[field.key] = .number(value)
        }
    }
    return next
}

/// Secrets with their own setup elsewhere: `plugins/secret/set` refuses them, so no field is offered here.
let secretsSetElsewhere: [String: String] = [
    "APOLLO_ANTHROPIC_API_KEY": "Set the Claude API key under Settings → Providers & Models → Claude API Key.",
    "APOLLO_IMAGE_API_KEY": "Set the image provider key in Apollo's Settings on your computer, under Plugins.",
]

/// `plugins/secret/set` and `plugins/secret/clear`: the plugins the core runs now and each secret's status, never a value.
struct PluginSecretChange: Decodable, Sendable {
    let plugins: [PluginSummary]
    let secrets: [PluginSecretInfo]
}

/// One plugin: its state, what it can reach, its scalar settings, saved through `settings/update` (the core restarts it
/// with them and checks them against its schema), and its secrets, write-only: a value is sent once and cleared here at
/// once, and the core only ever answers whether one is set and where from.
struct PluginScreen: View {
    @Environment(ApolloStore.self) private var store
    let plugin: PluginSummary
    let settings: [String: JSONValue]
    let onSaved: (PluginSettingsSnapshot) -> Void
    /// Edited fields only, as typed.
    @State private var drafts: [String: String] = [:]
    @State private var busy = false
    @State private var saved = false
    @State private var error: String?
    /// The plugin as the core reported it after a secret change restarted it.
    @State private var restarted: PluginSummary?
    /// Each secret's status; nil until read.
    @State private var secrets: [PluginSecretInfo]?
    /// A secret value being typed, by name, until it is sent.
    @State private var secretDrafts: [String: String] = [:]
    @State private var confirmingRemoval: String?

    private var shown: PluginSummary { restarted ?? plugin }
    private var fields: [PluginSettingField] { pluginSettingFields(plugin.settingsSchema) }
    private var secretNames: [String] { plugin.secretRefs ?? [] }

    var body: some View {
        Form {
            Section {
                LabeledContent("Status", value: shown.state)
                if let version = shown.version { LabeledContent("Version", value: version) }
                if shown.builtin == true { LabeledContent("Source", value: "Built in") }
                if let permissions = shown.permissions {
                    LabeledContent("Access", value: permissions.isEmpty ? "Nothing extra" : permissions.joined(separator: ", "))
                }
                if let error = shown.error { ErrorLine(message: error) }
            }
            if !fields.isEmpty {
                Section {
                    ForEach(fields) { field($0) }
                } header: {
                    Text("Settings")
                } footer: {
                    Text("Empty fields use the plugin's default. Saving restarts the plugin, so it can't happen while a chat is working.")
                }
                if !drafts.isEmpty {
                    Section {
                        Button("Save Settings") { Task { await save() } }
                            .disabled(busy)
                            .accessibilityIdentifier("plugin.save")
                    }
                }
            }
            if !secretNames.isEmpty {
                Section {
                    ForEach(secretNames, id: \.self) { secretRow($0) }
                } header: {
                    Text("Secrets")
                } footer: {
                    if secretNames.contains(where: { secretsSetElsewhere[$0] == nil }) {
                        Text("Saved on your Apollo server and given only to this plugin; Apollo never shows them again. A secret saved here wins over the server's own environment. Saving restarts the plugin, so it can't happen while a chat is working.")
                    }
                }
            }
            if saved {
                Section { Label("Saved.", systemImage: "checkmark.circle") }
            }
            if let error {
                Section { ErrorLine(message: error) }
            }
        }
        .navigationTitle(pluginTitle(plugin.id, plugin.title))
        .navigationBarTitleDisplayMode(.inline)
        .task(id: store.attachCount) { await loadSecrets() }
        .alert("Remove the saved \(confirmingRemoval ?? "")?", isPresented: Binding { confirmingRemoval != nil } set: { if !$0 { confirmingRemoval = nil } }) {
            Button("Remove", role: .destructive) {
                if let name = confirmingRemoval { Task { await clearSecret(name) } }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Apollo deletes the value saved on your server and restarts \(pluginTitle(plugin.id, plugin.title)). If the server’s own environment sets this secret, that value applies again.")
        }
    }

    @ViewBuilder private func secretRow(_ name: String) -> some View {
        let info = secrets?.first { $0.name == name }
        VStack(alignment: .leading, spacing: 8) {
            LabeledContent {
                Text(secretStatus(info, loaded: secrets != nil))
            } label: {
                Text(name).font(.callout.monospaced())
            }
            if let elsewhere = secretsSetElsewhere[name] {
                Text(elsewhere).font(.footnote).foregroundStyle(Palette.secondary)
            } else {
                SecureField(name, text: Binding { secretDrafts[name] ?? "" } set: { secretDrafts[name] = $0 }, prompt: Text(info?.configured == true ? "Paste a new value to replace it" : "Paste the value"))
                    .textContentType(.password)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .onSubmit { Task { await setSecret(name) } }
                    .accessibilityIdentifier("plugin.secret.\(name)")
                HStack {
                    if !(secretDrafts[name] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Button("Save") { Task { await setSecret(name) } }
                            .buttonStyle(.borderless)
                            .accessibilityIdentifier("plugin.secret.save.\(name)")
                    }
                    Spacer()
                    // Only a value saved from an app can be removed here; the environment's belongs to the server.
                    if info?.source == .app {
                        Button("Remove", role: .destructive) { confirmingRemoval = name }
                            .buttonStyle(.borderless)
                            .accessibilityIdentifier("plugin.secret.remove.\(name)")
                    }
                }
            }
        }
        .disabled(busy)
    }

    private func current(_ field: PluginSettingField) -> String {
        drafts[field.key] ?? settings[field.key]?.text ?? ""
    }

    private func binding(_ field: PluginSettingField) -> Binding<String> {
        Binding {
            current(field)
        } set: { value in
            drafts[field.key] = value
            saved = false
        }
    }

    @ViewBuilder private func field(_ field: PluginSettingField) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            switch field.kind {
            case .toggle:
                Toggle(field.key, isOn: Binding {
                    (current(field).isEmpty ? field.fallback : current(field)) == "true"
                } set: {
                    binding(field).wrappedValue = $0 ? "true" : "false"
                })
            case .choice(let options):
                Picker(field.key, selection: binding(field)) {
                    Text(field.fallback.map { "Default (\($0))" } ?? "Default").tag("")
                    ForEach(options, id: \.self) { Text($0).tag($0) }
                }
            case .text, .integer, .number:
                LabeledContent(field.key) {
                    TextField(field.key, text: binding(field), prompt: Text(field.fallback.flatMap { $0.isEmpty ? nil : $0 } ?? "Default"))
                        .multilineTextAlignment(.trailing)
                        .keyboardType(field.kind == .text ? .default : field.kind == .integer ? .numberPad : .decimalPad)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
            }
            if let detail = field.detail {
                Text(detail).font(.footnote).foregroundStyle(Palette.secondary)
            }
        }
        .disabled(busy)
    }

    private func save() async {
        busy = true
        defer { busy = false }
        do {
            let edits = drafts, fields = fields
            let result = try await store.updatePluginSettings(plugin.id) { try pluginSettingsApplying(edits, fields: fields, to: $0) }
            onSaved(result)
            await store.refreshModels()
            drafts = [:]
            saved = true
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    private func loadSecrets() async {
        guard !secretNames.isEmpty else { return }
        do {
            let status: PluginSecrets = try await store.call("plugins/secrets/status", ["pluginId": .string(plugin.id)])
            secrets = status.secrets
        } catch {
            self.error = describe(error)
        }
    }

    /// Sends the typed value once, trimmed, and clears it here before the core answers, whatever it answers.
    private func setSecret(_ name: String) async {
        let value = (secretDrafts[name] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        secretDrafts[name] = nil
        guard !value.isEmpty, !busy, secretsSetElsewhere[name] == nil else { return }
        await changeSecret("plugins/secret/set", ["pluginId": .string(plugin.id), "name": .string(name), "value": .string(value)])
    }

    private func clearSecret(_ name: String) async {
        guard !busy else { return }
        await changeSecret("plugins/secret/clear", ["pluginId": .string(plugin.id), "name": .string(name)])
    }

    private func changeSecret(_ method: String, _ params: [String: JSONValue]) async {
        busy = true
        saved = false
        defer { busy = false }
        do {
            let result: PluginSecretChange = try await store.call(method, params)
            secrets = result.secrets
            restarted = result.plugins.first { $0.id == plugin.id }
            await store.refreshModels()
            saved = true
            error = nil
        } catch {
            self.error = describe(error)
        }
    }
}

/// A secret's state in words, never its value.
func secretStatus(_ info: PluginSecretInfo?, loaded: Bool) -> String {
    guard let info else { return loaded ? "Not set" : "Checking…" }
    guard info.configured else { return "Not set" }
    switch info.source {
    case .app?: return "Saved in Apollo"
    case .env?: return "From the server’s environment"
    default: return "Configured"
    }
}
