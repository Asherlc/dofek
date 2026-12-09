// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "AppHangTelemetryLib",
    platforms: [.macOS(.v13), .iOS(.v16)],
    targets: [
        .target(
            name: "AppHangTelemetryLib",
            path: "ios",
            exclude: [
                "AppHangTelemetryAppDelegateSubscriber.swift",
                "AppHangTelemetryModule.swift",
                "AppHangTelemetryRuntime.swift",
                "ExpoAppHangTelemetry.podspec",
            ]
        ),
        .testTarget(
            name: "AppHangTelemetryLibTests",
            dependencies: ["AppHangTelemetryLib"],
            path: "Tests"
        ),
    ]
)
