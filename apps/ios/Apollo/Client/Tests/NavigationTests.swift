import Foundation
import Testing
@testable import Apollo

struct NavigationTests {
    @Test @MainActor func firstSendFocusIsConsumedOnceAndNeverSurvivesNavigation() {
        let store = ApolloStore(idToken: { "fixture" }, connect: { _ in fatalError("No network in this test") })
        store.finishDraft(opening: "new", focusComposer: true)
        #expect(!store.takeComposerFocus("another"))
        #expect(store.takeComposerFocus("new"))
        #expect(!store.takeComposerFocus("new"))
        store.finishDraft(opening: "second", focusComposer: true)
        store.startNewChat()
        store.open("second")
        #expect(!store.takeComposerFocus("second"))
        store.finishDraft(opening: "third", focusComposer: true)
        store.selection = "different"
        store.selection = "third"
        #expect(!store.takeComposerFocus("third"))
        store.finishDraft(opening: "keyboard-dismissed")
        #expect(!store.takeComposerFocus("keyboard-dismissed"))
    }

    @Test func leftEdgeBackAndDrawerCloseAcceptDeliberateDrags() {
        #expect(ChatBackSwipe.completes(startX: 12, horizontal: 100, vertical: 10, predicted: 110, opening: true))
        #expect(ChatBackSwipe.completes(startX: 12, horizontal: 30, vertical: 2, predicted: 170, opening: true))
        #expect(ChatBackSwipe.completes(startX: 200, horizontal: -100, vertical: 10, predicted: -110, opening: false))
    }

    @Test func verticalScrollingTextGesturesAndShortDragsDoNotNavigate() {
        for (start, x, y, prediction) in [
            (100.0, 110.0, 0.0, 120.0), // A horizontal control inside the conversation.
            (12.0, 40.0, 100.0, 150.0), // Vertical scroll near the edge.
            (12.0, -100.0, 0.0, -120.0), // Opposite direction.
            (12.0, 10.0, 0.0, 200.0), // Tiny movement with noisy velocity.
            (12.0, 45.0, 0.0, 55.0), // Released before committing.
            (12.0, 100.0, 90.0, 150.0), // Mostly diagonal.
        ] {
            #expect(!ChatBackSwipe.completes(startX: start, horizontal: x, vertical: y, predicted: prediction, opening: true))
        }
        #expect(!ChatBackSwipe.completes(startX: 200, horizontal: -30, vertical: 100, predicted: -180, opening: false))
    }
}
