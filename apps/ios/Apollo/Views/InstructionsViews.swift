import SwiftUI

/// What the instruction editor opens: a listed file, or the project's AGENTS.md before it exists.
struct InstructionTarget: Identifiable, Equatable {
    /// nil: the project's AGENTS.md (`instructions/read` and `save` without a path).
    let path: String?
    let title: String
    let editable: Bool
    /// Why it opens read-only, in words.
    let readOnlyReason: String?
    var id: String { path ?? "AGENTS.md" }

    init(file: InstructionFile, root: String?) {
        path = file.path
        title = relativePath(file.path, to: root)
        editable = file.editable
        readOnlyReason = file.editable ? nil
            : file.readOnlyReason_v1 ?? (file.scope == "user" ? "A copy Apollo imports from your profile. Edit the original and import it again."
            : file.kind == "claude" ? "Claude Code's file, read here for compatibility."
            : "Apollo can't edit this file here.")
    }

    init(createAgentsIn root: String) {
        path = nil
        title = "AGENTS.md"
        editable = true
        readOnlyReason = nil
    }
}

/// The activity sheet's Instructions list (DEPTH2 §4): each file the next turn loads, in prompt order, with its scope,
/// size and whether it loaded, plus the budget; tap one to read or edit it, or create the project's AGENTS.md.
struct InstructionsList: View {
    @Environment(ApolloStore.self) private var store
    let thread: ChatThread
    @Binding var list: InstructionList?
    @State private var error: String?
    @State private var opening: InstructionTarget?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let error { Text(error).font(.footnote).foregroundStyle(Palette.danger).fixedSize(horizontal: false, vertical: true) }
            if let list {
                if let budget = list.budgetLabel {
                    Text("Uses \(budget)").font(.footnote).foregroundStyle(Palette.tertiary).padding(.bottom, 2)
                }
                if list.files.isEmpty, !list.needsAgents(projectRoot: thread.projectRoot) {
                    Text("No instruction files.").font(.footnote).foregroundStyle(Palette.tertiary)
                }
                ForEach(list.files) { file in row(file) }
                if list.needsAgents(projectRoot: thread.projectRoot), let root = thread.projectRoot {
                    Button { opening = InstructionTarget(createAgentsIn: root) } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "plus").font(.caption.weight(.semibold)).foregroundStyle(Palette.accentText).frame(width: 18)
                            VStack(alignment: .leading, spacing: 1) {
                                Text("Create AGENTS.md").font(.subheadline).foregroundStyle(Palette.primary)
                                Text("Project instructions every session here reads").font(.caption).foregroundStyle(Palette.tertiary)
                            }
                            Spacer(minLength: 0)
                        }
                        .frame(minHeight: 44)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("instructions.create")
                }
            } else if error == nil {
                Text("Loading…").font(.footnote).foregroundStyle(Palette.tertiary)
            }
        }
        .task(id: "\(thread.id)-\(thread.projectRoot ?? "")-\(thread.connectionId)-\(store.attachCount)") { await load() }
        .sheet(item: $opening) { target in
            InstructionEditor(threadId: thread.id, target: target) { Task { await load() } }
        }
    }

    private func row(_ file: InstructionFile) -> some View {
        let name = relativePath(file.path, to: thread.projectRoot)
        let status = file.statusLabel(root: thread.projectRoot)
        return Button { opening = InstructionTarget(file: file, root: thread.projectRoot) } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: file.loaded ? "doc.text" : "doc")
                    .font(.caption)
                    .foregroundStyle(file.loaded ? Palette.secondary : Palette.tertiary)
                    .frame(width: 18)
                    .padding(.top, 3)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(name)
                        .font(.footnote.monospaced())
                        .foregroundStyle(file.loaded ? Palette.primary : Palette.secondary)
                        .lineLimit(2)
                        .truncationMode(.head)
                    Text([file.scopeLabel, file.sizeLabel, file.editable ? nil : "read only"].compactMap(\.self).joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(Palette.tertiary)
                    Text(status)
                        .font(.caption)
                        .foregroundStyle(file.truncated || (!file.loaded && file.reason != "duplicate") ? Palette.approval : Palette.tertiary)
                }
                Spacer(minLength: 4)
                Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(Palette.tertiary).padding(.top, 4)
            }
            .padding(.vertical, 6)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(name), \(file.scopeLabel), \(status)\(file.editable ? "" : ", read only")")
        .accessibilityHint(file.editable ? "Opens it to edit" : "Opens it to read")
    }

    private func load() async {
        do {
            list = try await store.instructions(thread.id)
            error = nil
        } catch {
            self.error = "Couldn't read the instruction files: \(describe(error))"
        }
    }
}

/// One instruction file, read (`instructions/read`) and, when Apollo may edit it, saved (`instructions/save`); after a
/// save the core's note says when it applies. A file too long to load whole opens read-only, so a save never cuts it.
struct InstructionEditor: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String
    let target: InstructionTarget
    let saved: () -> Void
    @State private var text = ""
    @State private var original: String?
    @State private var exists = true
    @State private var truncated = false
    @State private var path: String?
    @State private var error: String?
    @State private var note: String?
    @State private var saving = false
    @FocusState private var editing: Bool

    private var editable: Bool { target.editable && !truncated }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 8) {
                if let path {
                    Text(path).font(.caption.monospaced()).foregroundStyle(Palette.tertiary).lineLimit(2).truncationMode(.head)
                        .textSelection(.enabled)
                }
                if let reason = target.readOnlyReason {
                    Label(reason, systemImage: "lock").font(.footnote).foregroundStyle(Palette.secondary)
                } else if truncated {
                    Label("This file is longer than Apollo reads here, so it opens read-only; saving would cut it.", systemImage: "lock")
                        .font(.footnote).foregroundStyle(Palette.approval)
                } else if !exists {
                    Text("The project has no AGENTS.md yet. Saving creates it.").font(.footnote).foregroundStyle(Palette.secondary)
                }
                if let note { Text(note).font(.footnote).foregroundStyle(Palette.done).accessibilityIdentifier("instructions.note") }
                if let error { ErrorLine(message: error) }
                if original == nil, error == nil {
                    HStack(spacing: 8) { ProgressView(); Text("Reading…").foregroundStyle(Palette.secondary) }.font(.footnote)
                    Spacer()
                } else if editable {
                    TextEditor(text: $text)
                        .font(.footnote.monospaced())
                        .foregroundStyle(Palette.primary)
                        .scrollContentBackground(.hidden)
                        .padding(8)
                        .background(Palette.field, in: .rect(cornerRadius: 12))
                        .focused($editing)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .accessibilityLabel("\(target.title) text")
                        .accessibilityIdentifier("instructions.text")
                } else {
                    ScrollView {
                        Text(text.isEmpty ? "(empty)" : text)
                            .font(.footnote.monospaced())
                            .foregroundStyle(Palette.primary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(10)
                    }
                    .background(Palette.field, in: .rect(cornerRadius: 12))
                }
            }
            .padding(16)
            .background(Palette.drawer.ignoresSafeArea())
            .navigationTitle(target.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(editable && text != original ? "Cancel" : "Done") { dismiss() } }
                if editable {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(saving ? "Saving…" : exists ? "Save" : "Create") { save() }
                            .disabled(saving || original == nil || (exists && text == original))
                            .accessibilityIdentifier("instructions.save")
                    }
                }
            }
        }
        .presentationDetents([.large])
        .task { await load() }
    }

    private func load() async {
        do {
            let read = try await store.readInstruction(threadId, path: target.path)
            text = read.text
            original = read.text
            exists = read.exists
            truncated = read.truncated
            path = read.path
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    private func save() {
        saving = true
        error = nil
        note = nil
        editing = false
        Task {
            do {
                let result = try await store.saveInstruction(threadId, path: target.path, text: text)
                original = text
                exists = true
                path = result.path
                note = result.created ? "Created. \(result.note)" : result.note
                saved()
            } catch {
                self.error = describe(error)
            }
            saving = false
        }
    }
}
