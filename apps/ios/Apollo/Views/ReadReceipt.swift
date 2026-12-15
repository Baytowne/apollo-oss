import SwiftUI

/// Attach to the visible conversation, after its transcript has loaded.
struct ConversationReadReceipt: ViewModifier {
    @Environment(ApolloStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @State private var isVisible = false
    let threadId: String
    let transcript: Transcript

    func body(content: Content) -> some View {
        content.onAppear { isVisible = true }.onDisappear { isVisible = false }
        .task(id: "\(isVisible):\(threadId):\(transcript.readThrough):\(transcript.phase):\(scenePhase):\(store.attachCount)") {
            guard isVisible, scenePhase == .active, !Task.isCancelled else { return }
            await store.markRead(threadId)
        }
    }
}
