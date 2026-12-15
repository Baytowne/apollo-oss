// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "ApolloWindowView",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "apollo-window-view", targets: ["ApolloWindowView"])],
    targets: [
        .executableTarget(name: "ApolloWindowView"),
        .testTarget(name: "ApolloWindowViewTests", dependencies: ["ApolloWindowView"]),
    ]
)
