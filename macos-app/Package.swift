// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "OpenSkydive",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(
            name: "OpenSkydive",
            targets: ["OpenSkydive"]
        )
    ],
    targets: [
        .executableTarget(
            name: "OpenSkydive",
            path: "Sources/OpenSkydive"
        )
    ]
)
