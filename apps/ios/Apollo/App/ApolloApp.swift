import SwiftUI

@main
struct ApolloApp: App {
    @UIApplicationDelegateAdaptor(ApolloAppDelegate.self) private var appDelegate
    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(ApolloStore.shared)
                .preferredColorScheme(.dark)
                .tint(Palette.primary)
                .apolloPush()
        }
    }
}
