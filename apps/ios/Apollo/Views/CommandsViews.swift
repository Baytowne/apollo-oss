import SwiftUI

/// What the Commands screen opens in its editor.
struct CommandRoute: Hashable, Identifiable {
    /// nil: a new command.
    let name: String?
    /// The command's own source, so a hidden one (another of the same name wins) opens as itself.
    var source: CommandSource? = nil
    var id: String { name.map { "\(source?.rawValue ?? ""):\($0)" } ?? "+new" }
}

/// Commands (DEPTH2 §3): every command for the open session's project and computer (or, from Settings, personal ones
/// only), grouped by source, with the files that couldn't be read and the ones a same-named command hides. New opens an
/// empty editor; a row opens its editor. Pushed in Settings, or in its own sheet from the composer's + menu.
struct CommandsScreen: View {
    @Environment(ApolloStore.self) private var store
    /// The session whose project and computer the list is for; nil lists personal commands only.
    let threadId: String?
    /// Without a session: the new-session screen's computer and picked folder, whose project commands it lists.
    var place: CommandWhere? = nil
    /// A command to open straight away (a slash list row the session can't run).
    var open: CommandRoute? = nil
    @State private var list: CommandList?
    @State private var error: String?
    @State private var editing: CommandRoute?

    private var thread: ChatThread? { threadId.flatMap { store.threads[$0] } }
    private var canProject: Bool { thread.map { !$0.isChat && $0.projectRoot != nil } ?? false }

    var body: some View {
        List {
            Section {
                Text(intro)
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
                    .listRowBackground(Color.clear)
            }
            if let error { Section { ErrorLine(message: error) } }
            if let list {
                let groups = CommandGroups(list)
                if groups.groups.isEmpty, list.errors.isEmpty {
                    Section {
                        Text("No commands yet. New makes one: a prompt you run by typing /name in the composer.")
                            .font(.footnote)
                            .foregroundStyle(Palette.tertiary)
                    }
                }
                ForEach(groups.groups) { group in
                    Section(group.source.group) {
                        ForEach(group.commands) { command in
                            Button { editing = CommandRoute(name: command.name, source: command.source) } label: { CommandRow(command: command) }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("commands.row.\(command.name)")
                        }
                    }
                }
                if !groups.shadowed.isEmpty {
                    Section {
                        // A hidden command still opens (by its source): Claude Code's read-only, with Copy to Apollo.
                        ForEach(groups.shadowed, id: \.command.id) { entry in
                            Button { editing = CommandRoute(name: entry.command.name, source: entry.command.source) } label: {
                                HStack(spacing: 8) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("/\(entry.command.name)").font(.subheadline.monospaced()).foregroundStyle(Palette.secondary)
                                        Text("\(entry.command.source.group) · hidden by the \(entry.winner?.source.group ?? "other") command of the same name")
                                            .font(.caption)
                                            .foregroundStyle(Palette.tertiary)
                                    }
                                    Spacer(minLength: 4)
                                    Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(Palette.tertiary)
                                }
                                .frame(minHeight: 44, alignment: .leading)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .accessibilityElement(children: .combine)
                            .accessibilityHint(entry.command.editable ? "Opens it to edit" : "Opens it to read or copy")
                            .accessibilityIdentifier("commands.hidden.\(entry.command.source.rawValue).\(entry.command.name)")
                        }
                    } header: {
                        Text("Hidden by a same-named command")
                    }
                }
                if !list.errors.isEmpty {
                    Section("Couldn't read") {
                        ForEach(list.errors) { item in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.path).font(.caption.monospaced()).foregroundStyle(Palette.secondary).lineLimit(2).truncationMode(.head)
                                Text(item.error).font(.caption).foregroundStyle(Palette.danger)
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                }
            } else if error == nil {
                Section { HStack { ProgressView(); Text("Loading commands…").foregroundStyle(Palette.secondary) } }
            }
        }
        .settingsList()
        .navigationTitle("Commands")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button("New", systemImage: "plus") { editing = CommandRoute(name: nil) }
                    .accessibilityLabel("New command")
                    .accessibilityIdentifier("commands.new")
            }
        }
        .refreshable { await load() }
        .task(id: "\(threadId ?? "")-\(thread?.projectRoot ?? "")-\(thread?.connectionId ?? "")-\(place?.connectionId ?? "")-\(place?.projectRoot ?? "")-\(store.attachCount)") { await load() }
        .onAppear { if let open, editing == nil { editing = open } }
        .navigationDestination(item: $editing) { route in
            CommandEditor(threadId: threadId, name: route.name, source: route.source, place: threadId == nil ? place : nil,
                          canProject: canProject, taken: (list?.commands ?? []) + (list?.shadowed ?? [])) { Task { await load() } }
        }
    }

    private var intro: String {
        if let thread, canProject {
            return "Commands for \(HomeInbox.projectName(thread) ?? "this project"). Project commands live in .apollo/commands in the project; personal ones in Apollo's home on the core's computer. Claude Code's are read for compatibility and can be copied to Apollo."
        }
        if threadId == nil, let root = place?.projectRoot {
            let folder = root.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? root
            return "Commands for \(folder), the folder picked for the new session. Its project commands are added from a session in that folder; from here a new command is personal. Claude Code's are read for compatibility and can be copied to Apollo."
        }
        return "Personal commands, kept in Apollo's home on the core's computer. Open a session in a project folder to see and add its project commands."
    }

    private func load() async {
        do {
            list = try await store.commands(threadId, where: threadId == nil ? place : nil)
            error = nil
        } catch {
            self.error = "Couldn't list commands: \(describe(error))"
        }
    }
}

/// One command's row: /name with its argument hint, the description, the source, and warnings for what Apollo ignores.
struct CommandRow: View {
    let command: CommandInfo

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text("/\(command.name)").font(.subheadline.weight(.semibold).monospaced()).foregroundStyle(Palette.primary)
                    if let hint = command.argumentHint {
                        Text(hint).font(.caption.monospaced()).foregroundStyle(Palette.tertiary).lineLimit(1)
                    }
                }
                if let description = command.description {
                    Text(description).font(.footnote).foregroundStyle(Palette.secondary).lineLimit(2)
                }
                HStack(spacing: 6) {
                    Text(command.source.label)
                    if !command.editable { Text("· read only") }
                    if !command.unsupported.isEmpty {
                        Text("\(Image(systemName: "exclamationmark.triangle")) \(command.unsupported.count) ignored")
                            .foregroundStyle(Palette.approval)
                    }
                }
                .font(.caption)
                .foregroundStyle(Palette.tertiary)
            }
            Spacer(minLength: 4)
            Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(Palette.tertiary).padding(.top, 4)
        }
        .frame(minHeight: 44)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

/// A command's editor (`commands/get`): name (subfolders as `a:b`), scope, description, argument hint and the prompt,
/// with the `$ARGUMENTS` / `$1`–`$9` help; Save (`commands/save`, renaming with `previousName`) and Delete with a
/// confirm. A Claude Code command opens read-only with Copy to Apollo.
struct CommandEditor: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String?
    /// nil: a new command.
    let name: String?
    /// The command's own source (a hidden one opens as itself); nil: the one that wins the name.
    var source: CommandSource? = nil
    /// Without a session: the new-session screen's computer and folder it was listed from.
    var place: CommandWhere? = nil
    let canProject: Bool
    /// Every listed command, so Copy to Apollo never replaces one of the owner's own.
    var taken: [CommandInfo] = []
    let changed: () -> Void
    @State private var draft = CommandDraft()
    @State private var detail: CommandDetail?
    @State private var loaded = false
    @State private var error: String?
    @State private var message: String?
    @State private var saving = false
    @State private var confirmingDelete = false
    /// The name Copy to Apollo saves under; starts as the command's own.
    @State private var copyName = ""

    /// An opened Claude Code command (read-only); nil for an Apollo command or a new one.
    private var claude: CommandInfo? {
        guard let command = detail?.command, !command.editable else { return nil }
        return command
    }

    var body: some View {
        Form {
            if let error { Section { ErrorLine(message: error) } }
            if let message {
                Section { Text(message).font(.footnote).foregroundStyle(Palette.done).accessibilityIdentifier("commands.message") }
            }
            if !loaded {
                Section { HStack { ProgressView(); Text("Reading the command…").foregroundStyle(Palette.secondary) } }
            } else if let claude, let detail {
                readOnly(claude, detail)
            } else {
                editor
            }
        }
        .scrollContentBackground(.hidden)
        .background(Palette.canvas)
        .navigationTitle(name == nil ? "New command" : "/\(name ?? "")")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if loaded, claude == nil {
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "Saving…" : "Save") { save() }
                        .disabled(!draft.canSave || saving)
                        .accessibilityIdentifier("commands.save")
                }
            }
        }
        .confirmationDialog("Delete /\(draft.original?.name ?? "")?", isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button("Delete Command", role: .destructive) { delete() }
        } message: {
            Text("Apollo deletes its file (\(detail?.command.path ?? "the command's file")). This can't be undone here.")
        }
        .task { await load() }
    }

    @ViewBuilder private var editor: some View {
        Section {
            TextField("Name, e.g. review or frontend:component", text: $draft.name)
                .font(.body.monospaced())
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityLabel("Name")
                .accessibilityIdentifier("commands.name")
            Picker("Scope", selection: $draft.scope) {
                ForEach(CommandDraft.Scope.allCases) { scope in
                    Text(scope.label).tag(scope)
                }
            }
            .pickerStyle(.segmented)
            .disabled(!canProject && draft.scope == .personal)
            .accessibilityIdentifier("commands.scope")
        } header: {
            Text("Name")
        } footer: {
            VStack(alignment: .leading, spacing: 4) {
                if let problem = draft.nameProblem, !draft.name.isEmpty { Text(problem).foregroundStyle(Palette.danger) }
                Text("Run it by typing /\(draft.trimmedName.isEmpty ? "name" : draft.trimmedName) in the composer. Use : for a subfolder.")
                if !canProject {
                    Text("Project needs a session in a project folder; from here a command is personal.")
                } else if draft.scope == .project {
                    Text("Project: saved in the project's .apollo/commands, so every session in this folder has it.")
                } else {
                    Text("Personal: saved in Apollo's home on the core's computer, for every session.")
                }
            }
        }
        .onChange(of: draft.scope) { _, scope in if scope == .project, !canProject { draft.scope = .personal } }
        Section("Details") {
            TextField("What it does (optional)", text: $draft.description, axis: .vertical)
                .accessibilityLabel("Description")
            TextField("Argument hint, e.g. <file> [focus] (optional)", text: $draft.argumentHint)
                .font(.body.monospaced())
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityLabel("Argument hint")
        }
        Section {
            TextEditor(text: $draft.body)
                .font(.footnote.monospaced())
                .frame(minHeight: 180)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityLabel("Prompt")
                .accessibilityIdentifier("commands.body")
        } header: {
            Text("Prompt")
        } footer: {
            Text(CommandDraft.help)
        }
        if let unsupported = detail?.command.unsupported, !unsupported.isEmpty { warnings(unsupported) }
        if draft.original != nil {
            Section {
                Button("Delete Command", role: .destructive) { confirmingDelete = true }
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("commands.delete")
            }
        }
    }

    @ViewBuilder private func readOnly(_ command: CommandInfo, _ detail: CommandDetail) -> some View {
        Section {
            LabeledContent("Source", value: "Claude Code (\(command.source == .claudeProject ? "project" : "personal"))")
            if let description = command.description { LabeledContent("Description", value: description) }
            if let hint = command.argumentHint { LabeledContent("Arguments", value: hint) }
            Text(command.path).font(.caption.monospaced()).foregroundStyle(Palette.tertiary).textSelection(.enabled)
        } footer: {
            Text("Claude Code's commands are read here, not changed. Copy it to Apollo to edit it; Apollo's copy runs instead of this one.")
        }
        Section("Prompt") {
            Text(detail.body.isEmpty ? "(empty)" : detail.body)
                .font(.footnote.monospaced())
                .foregroundStyle(Palette.primary)
                .textSelection(.enabled)
        }
        if !command.unsupported.isEmpty { warnings(command.unsupported) }
        Section {
            TextField("Name for the copy", text: $copyName)
                .font(.body.monospaced())
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityLabel("Name for the copy")
                .accessibilityIdentifier("commands.copyName")
            Button(saving ? "Copying…" : canProject ? "Copy to Apollo (Project)" : "Copy to Apollo (Personal)") { copy(detail) }
                .disabled(saving || copyName.trimmingCharacters(in: .whitespaces).isEmpty)
                .frame(minHeight: 44)
                .accessibilityIdentifier("commands.copy")
        } footer: {
            Text("Copy to Apollo saves it as /\(copyName.trimmingCharacters(in: .whitespaces).isEmpty ? "name" : copyName.trimmingCharacters(in: .whitespaces)).")
        }
    }

    private func warnings(_ keys: [String]) -> some View {
        Section("Ignored by Apollo") {
            ForEach(keys, id: \.self) { key in
                Label(unsupportedWarning(key), systemImage: "exclamationmark.triangle")
                    .font(.footnote)
                    .foregroundStyle(Palette.approval)
            }
        }
    }

    private func load() async {
        guard !loaded else { return }
        guard let name else {
            draft.scope = canProject ? .project : .personal
            loaded = true
            return
        }
        do {
            let read = try await store.command(name, threadId: threadId, source: source, where: place)
            detail = read
            draft = CommandDraft(read)
            copyName = read.command.name
            error = nil
        } catch {
            self.error = describe(error)
        }
        loaded = true
    }

    private func save() {
        saving = true
        error = nil
        message = nil
        Task {
            do {
                let saved = try await store.saveCommand(draft, threadId: threadId)
                let renamed = draft.original.map { $0.name != saved.name } ?? false
                message = renamed ? "Saved as /\(saved.name); the old name is gone." : "Saved /\(saved.name)."
                detail = CommandDetail(command: saved, body: draft.body, raw: "")
                draft.original = (saved.name, saved.source == .project ? .project : .personal)
                changed()
            } catch {
                self.error = describe(error)
            }
            saving = false
        }
    }

    private func copy(_ detail: CommandDetail) {
        let scope: CommandDraft.Scope = canProject ? .project : .personal
        // Saving over the owner's own command of that name and place would replace it without a word.
        if let clash = CommandDraft.copyClash(copyName, scope: scope, taken: taken) {
            error = clash
            return
        }
        let copy = CommandDraft.copy(detail, scope: scope, as: copyName)
        saving = true
        error = nil
        Task {
            do {
                let saved = try await store.saveCommand(copy, threadId: threadId)
                self.detail = CommandDetail(command: saved, body: copy.body, raw: "")
                var next = copy
                next.original = (saved.name, copy.scope)
                draft = next
                message = saved.name == detail.command.name
                    ? "Copied to Apollo as a \(copy.scope.label.lowercased()) command. It runs instead of Claude Code's /\(saved.name)."
                    : "Copied to Apollo as /\(saved.name), a \(copy.scope.label.lowercased()) command."
                changed()
            } catch {
                self.error = describe(error)
            }
            saving = false
        }
    }

    private func delete() {
        saving = true
        error = nil
        Task {
            do {
                try await store.deleteCommand(draft, threadId: threadId)
                changed()
                dismiss()
            } catch {
                self.error = describe(error)
            }
            saving = false
        }
    }
}

/// "/name arguments" on a message or queued message sent from a command; the expanded prompt is one tap away.
struct CommandChip: View {
    let command: SentCommand

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "command").font(.caption2.weight(.semibold)).foregroundStyle(Palette.accentText)
            Text(command.label)
                .font(.footnote.weight(.medium).monospaced())
                .foregroundStyle(Palette.primary)
                .lineLimit(2)
            Text(command.source.label)
                .font(.caption2)
                .foregroundStyle(Palette.tertiary)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(Color.white.opacity(0.07), in: .rect(cornerRadius: 7))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Command \(command.label), \(command.source.label)")
    }
}
