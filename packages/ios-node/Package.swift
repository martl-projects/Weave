// swift-tools-version: 5.9
import Foundation
import PackageDescription

// WeaveNode for iOS: a whole Weave node inside an app, with nothing of a web view around it. The node is the phone
// app's worker with a node of its own (apps/mobile/worklet/own.ts) on Bare; this package carries it (Resources), the
// pages of its web views (Web, and Resources/host: where the node's WebAssembly components run), the
// Bare runtime (Frameworks/BareKit.xcframework) and the worker's native addons (Frameworks/addons, listed from the
// folder: they are named by version). All three are put here by build.ts, and none is in the repository.
let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let addons = ((try? FileManager.default.contentsOfDirectory(atPath: root.appendingPathComponent("Frameworks/addons").path)) ?? [])
    .filter { $0.hasSuffix(".xcframework") }
    .sorted()
let addonTargets = addons.map { name in
    Target.binaryTarget(name: String(name.dropLast(".xcframework".count)).replacingOccurrences(of: ".", with: "_").replacingOccurrences(of: "-", with: "_"), path: "Frameworks/addons/\(name)")
}

let package = Package(
    name: "WeaveNode",
    platforms: [.iOS(.v15)],
    products: [
        .library(name: "WeaveNode", targets: ["WeaveNode"])
    ],
    targets: [
        .binaryTarget(name: "BareKit", path: "Frameworks/BareKit.xcframework"),
        .target(
            name: "WeaveNode",
            dependencies: ["BareKit"] + addonTargets.map { .target(name: $0.name) },
            path: "Sources/WeaveNode",
            resources: [.copy("Resources/worklet.ios.bundle"), .copy("Resources/host"), .copy("Web")]),
    ] + addonTargets
)
