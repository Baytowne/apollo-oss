import Foundation
import Observation

/// The first send owns a fixed snapshot through create/update/prompt. Failed prompts reuse the created thread.
@MainActor @Observable
final class NewChatSubmission {
    private struct Created {
        let id: String
        var model: String
        var thinking: ThinkingLevel
        var fallbackChain: [ModelFallback]
        var permission: PermissionMode
        var mode: ThreadMode
    }

    private var created: Created?
    var hasCreatedThread: Bool { created != nil }
    private(set) var sending = false
    private(set) var error: String?

    func send(store: ApolloStore, tray: AttachmentTray, connectionId: String?, projectRoot: String?, model: String?, focusComposer: @MainActor () -> Bool = { false }) async {
        let draft = store.draft
        let draftID = store.draftID
        let prompt = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sending, tray.isReady, !prompt.isEmpty || !tray.ids.isEmpty else { return }
        // A Chat chat runs on the core's own connection, so only a Work chat waits for the computer list.
        let chat = draft.surface == .chat
        guard chat || connectionId != nil else {
            error = "Waiting for Apollo to list its computers. Try again in a moment."
            return
        }
        guard let model else {
            error = "Choose a model before starting this chat. Claude API uses a separate allowance."
            return
        }
        let entries = tray.entries
        let ids = tray.ids
        sending = true
        error = nil
        defer { sending = false }
        do {
            var thread: Created
            if let created {
                thread = created
            } else {
                let title = String((prompt.isEmpty ? entries.first?.name ?? "New chat" : prompt).split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(64))
                let made = try await store.create(surface: draft.surface, connectionId: chat ? nil : connectionId, projectRoot: chat ? nil : projectRoot,
                                                  model: model, title: title, thinking: draft.thinking, fallbackChain: draft.fallbackChain,
                                                  worktree: !chat && projectRoot != nil && draft.worktree)
                thread = Created(id: made.id, model: made.model, thinking: made.thinking ?? .auto, fallbackChain: made.fallbackChain_v1 ?? [],
                                 permission: PermissionMode(mode: made.mode, autonomy: made.autonomy), mode: made.mode)
                created = thread
            }
            var patch: [String: JSONValue] = [:]
            if model != thread.model { patch["model"] = .string(model) }
            if draft.thinking != thread.thinking { patch["thinking"] = .string(draft.thinking.rawValue) }
            if draft.fallbackChain != thread.fallbackChain { patch["fallbackChain_v1"] = .array(draft.fallbackChain.map(\.json)) }
            if let permission = draft.permission, permission != thread.permission { patch.merge(permission.fields(current: thread.mode)) { $1 } }
            if !patch.isEmpty {
                let updated = try await store.update(thread.id, patch)
                thread.model = updated.model
                thread.thinking = updated.thinking ?? .auto
                thread.fallbackChain = updated.fallbackChain_v1 ?? []
                thread.permission = PermissionMode(mode: updated.mode, autonomy: updated.autonomy)
                thread.mode = updated.mode
                created = thread
            }
            guard thread.fallbackChain == draft.fallbackChain else {
                error = "The server did not confirm your fallback models. Your message is still here; update the server or change the fallbacks before sending."
                return
            }
            try await store.prompt(thread.id, text: prompt, attachmentIds: ids)
            for entry in entries { tray.remove(entry.id) }
            // A New Chat action or navigation during the request must not replace a newer draft/screen.
            guard store.draftID == draftID, store.selection == nil else { return }
            if store.draft == draft, tray.entries.isEmpty {
                store.finishDraft(opening: thread.id, focusComposer: focusComposer())
            } else {
                // Keep this composer mounted if external changes added a new draft or attachment while sending.
                if store.draft.text == draft.text { store.draft.text = "" }
            }
        } catch {
            self.error = describe(error)
        }
    }
}
