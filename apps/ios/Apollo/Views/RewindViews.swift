import SwiftUI

/// "Rewind to here" (DEPTH2 §2): reads `thread/rewind/preview` and offers code and conversation, conversation only or
/// code only, each said with the preview's numbers. The code choices are disabled with the core's reason when the files
/// can't go back; a running session says why nothing can run yet.
struct RewindSheet: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String
    let message: UserMessage
    let done: (RewindDone) -> Void
    @State private var preview: RewindPreview?
    @State private var error: String?
    @State private var running: RewindMode?
    @State private var showingFiles = false

    var body: some View {
        let busy = store.threads[threadId]?.isBusy ?? false
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Text(message.command_v1?.label ?? message.text)
                        .font(message.command_v1 == nil ? .callout : .callout.monospaced())
                        .foregroundStyle(Palette.primary)
                        .lineLimit(4)
                        .padding(.horizontal, 15)
                        .padding(.vertical, 9)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                        .background(Palette.bubble, in: .rect(cornerRadius: 16))
                        .accessibilityLabel("Your message: \(message.text)")
                    Text("Go back to just before this message. Your message comes back to the composer to edit; nothing is sent.")
                        .font(.footnote)
                        .foregroundStyle(Palette.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    if busy {
                        Label("This session is working; stop it or wait for it to finish before rewinding.", systemImage: "hourglass")
                            .font(.footnote)
                            .foregroundStyle(Palette.approval)
                            .accessibilityIdentifier("rewind.busy")
                    }
                    if let preview {
                        VStack(spacing: 8) {
                            ForEach(RewindChoice.choices(preview)) { choice in choiceRow(choice, busy: busy) }
                        }
                        if preview.code.available, !preview.code.files.isEmpty {
                            DisclosureGroup(isExpanded: $showingFiles) {
                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(preview.code.files) { file in
                                        HStack(spacing: 8) {
                                            Text(file.status.capitalized).font(.caption).foregroundStyle(Palette.tertiary).frame(width: 64, alignment: .leading)
                                            Text(file.path).font(.caption.monospaced()).foregroundStyle(Palette.secondary).lineLimit(1).truncationMode(.head)
                                        }
                                        .accessibilityElement(children: .combine)
                                    }
                                }
                                .padding(.top, 4)
                            } label: {
                                Text("Files a code rewind restores").font(.footnote).foregroundStyle(Palette.secondary)
                            }
                            .tint(Palette.secondary)
                        }
                    } else if error == nil {
                        HStack(spacing: 8) { ProgressView(); Text("Checking what a rewind would change…") }
                            .font(.footnote)
                            .foregroundStyle(Palette.secondary)
                    }
                    if let error { ErrorLine(message: error).accessibilityIdentifier("rewind.error") }
                    Text("The per-turn checkpoints in Work stay available; a rewind can be undone from the banner or the session menu's Rewinds.")
                        .font(.caption)
                        .foregroundStyle(Palette.tertiary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(16)
            }
            .background(Palette.drawer)
            .navigationTitle("Rewind to here")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(Palette.drawer)
        .task { await load() }
    }

    private func choiceRow(_ choice: RewindChoice, busy: Bool) -> some View {
        let enabled = choice.enabled && !busy && running == nil
        return Button { rewind(choice.mode) } label: {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: icon(choice.mode))
                    .font(.body)
                    .foregroundStyle(enabled ? Palette.accentText : Palette.tertiary)
                    .frame(width: 24)
                    .padding(.top, 1)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(choice.mode.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(choice.enabled ? Palette.primary : Palette.tertiary)
                    Text(choice.detail)
                        .font(.footnote)
                        .foregroundStyle(choice.enabled ? Palette.secondary : Palette.tertiary)
                        .fixedSize(horizontal: false, vertical: true)
                    if let reason = choice.disabledReason {
                        Text(reason)
                            .font(.footnote)
                            .foregroundStyle(Palette.approval)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
                if running == choice.mode { ProgressView().controlSize(.small) }
            }
            .padding(12)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .background(Color.white.opacity(choice.enabled ? 0.06 : 0.03), in: .rect(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline, lineWidth: 1))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(choice.mode.title). \(choice.detail)")
        .accessibilityValue(choice.disabledReason ?? (busy ? "Available when the run ends" : ""))
        .accessibilityIdentifier("rewind.\(choice.mode.rawValue)")
    }

    private func icon(_ mode: RewindMode) -> String {
        switch mode {
        case .both: "arrow.uturn.backward.circle"
        case .conversation: "bubble.left.and.text.bubble.right"
        case .code: "doc.badge.clock"
        }
    }

    private func load() async {
        do {
            preview = try await store.rewindPreview(threadId, itemId: message.id)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    private func rewind(_ mode: RewindMode) {
        running = mode
        error = nil
        Task {
            do {
                let result = try await store.rewind(threadId, itemId: message.id, mode: mode)
                done(result)
                dismiss()
            } catch {
                self.error = describe(error)
            }
            running = nil
        }
    }
}

/// The quiet banner at the end of the chat while `thread.lastRewind_v1` is set: "Rewound to … · Undo".
struct RewindBanner: View {
    @Environment(ApolloStore.self) private var store
    let threadId: String
    let rewind: RewindSummary
    let busy: Bool
    let undone: (String) -> Void
    @State private var undoing = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Image(systemName: "arrow.uturn.backward").font(.caption).foregroundStyle(Palette.tertiary).accessibilityHidden(true)
                Text(rewind.bannerText)
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Button { undo() } label: {
                    Text(undoing ? "Undoing…" : "Undo")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(busy ? Palette.tertiary : Palette.accentText)
                        .padding(.horizontal, 8)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .disabled(busy || undoing)
                .accessibilityLabel("Undo rewind")
                .accessibilityHint(busy ? "Available when the run ends" : "Puts back what this rewind removed")
                .accessibilityIdentifier("rewind.banner.undo")
            }
            if let error { ErrorLine(message: error) }
        }
        .padding(.leading, 14)
        .padding(.trailing, 4)
        .background(Color.white.opacity(0.04), in: .rect(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.hairline, lineWidth: 1))
        .padding(.horizontal, 10)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("rewind.banner")
    }

    private func undo() {
        undoing = true
        error = nil
        Task {
            do {
                let result = try await store.undoRewind(threadId)
                var words = "Rewind undone."
                if let code = result.code { words += " Put back \(plural(code.restored.count, "file"))." }
                undone(words)
            } catch {
                self.error = describe(error)
            }
            undoing = false
        }
    }
}

/// The session menu's Rewinds: every rewind of this session, newest first. The newest can be undone in place until a
/// message is sent after it; any rewind that changed the conversation opens as a new session from before it.
struct RewindsSheet: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String
    let undone: (String) -> Void
    @State private var rewinds: [RewindSummary]?
    @State private var error: String?
    @State private var working: String?

    var body: some View {
        let thread = store.threads[threadId]
        NavigationStack {
            List {
                if let error { ErrorLine(message: error).listRowBackground(Color.clear) }
                if let rewinds {
                    if rewinds.isEmpty {
                        Text("No rewinds in this session yet. Long-press one of your messages and choose Rewind to here.")
                            .font(.footnote)
                            .foregroundStyle(Palette.tertiary)
                    }
                    ForEach(rewinds) { rewind in row(rewind, thread: thread) }
                } else if error == nil {
                    HStack { ProgressView(); Text("Loading rewinds…").foregroundStyle(Palette.secondary) }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Palette.drawer)
            .navigationTitle("Rewinds")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .task { await load() }
    }

    private func row(_ rewind: RewindSummary, thread: ChatThread?) -> some View {
        let newest = rewind.id == thread?.lastRewind_v1?.id && rewind.undoneAt == nil
        let busy = thread?.isBusy ?? false
        return VStack(alignment: .leading, spacing: 6) {
            Text(rewind.preview.isEmpty ? "(no text)" : rewind.preview)
                .font(.subheadline)
                .foregroundStyle(Palette.primary)
                .lineLimit(2)
            Text(meta(rewind))
                .font(.caption)
                .foregroundStyle(Palette.tertiary)
            if let forked = rewind.recoveredAs {
                Button("Open \(store.threads[forked]?.displayTitle ?? "the restored session")") { store.open(forked); dismiss() }
                    .font(.caption.weight(.medium))
                    .frame(minHeight: 44)
            }
            HStack(spacing: 8) {
                if newest {
                    DeskPill("Undo") { act("Undoing…") { try await store.undoRewind(threadId); return "Rewind undone." } }
                        .disabled(busy || working != nil)
                        .accessibilityHint(busy ? "Available when the run ends" : "Puts back what this rewind removed")
                }
                if rewind.mode != .code {
                    DeskPill("Restore as a new session") {
                        act("Opening…") {
                            _ = try await store.undoRewind(threadId, rewindId: rewind.id, asFork: true)
                            dismiss()
                            return "Opened the conversation from before that rewind as a new session."
                        }
                    }
                    .disabled(working != nil)
                } else if let tree = rewind.backupTree {
                    Text("Code only: its files are kept as Git tree \(String(tree.prefix(10))).")
                        .font(.caption)
                        .foregroundStyle(Palette.tertiary)
                }
            }
        }
        .padding(.vertical, 4)
        .listRowBackground(Palette.drawer)
        .accessibilityElement(children: .contain)
    }

    private func meta(_ rewind: RewindSummary) -> String {
        var parts = [rewind.modeLabel]
        if rewind.mode != .code { parts.append("removed \(plural(rewind.turnsRemoved, "turn"))") }
        if let date = MessageTiming.date(rewind.at) { parts.append(date.formatted(.relative(presentation: .named))) }
        if rewind.undoneAt != nil { parts.append(rewind.recoveredAs == nil ? "undone" : "restored as a new session") }
        return parts.joined(separator: " · ")
    }

    private func load() async {
        do {
            rewinds = try await store.rewinds(threadId)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    private func act(_ label: String, _ action: @escaping @MainActor () async throws -> String) {
        working = label
        error = nil
        Task {
            do {
                undone(try await action())
                await load()
            } catch {
                self.error = describe(error)
            }
            working = nil
        }
    }
}
