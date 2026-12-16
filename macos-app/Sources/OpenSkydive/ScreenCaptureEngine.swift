import AppKit
import CoreGraphics
import CoreVideo
import Foundation
import ScreenCaptureKit

public enum ScreenCaptureError: LocalizedError {
    case noDisplaysAvailable
    case screenRecordingPermissionDenied
    case bitmapCreationFailed
    case jpegEncodingFailed

    public var errorDescription: String? {
        switch self {
        case .noDisplaysAvailable:
            return "No active macOS displays were returned by ScreenCaptureKit."
        case .screenRecordingPermissionDenied:
            return "Screen Recording permission is required in System Settings -> Privacy & Security."
        case .bitmapCreationFailed:
            return "Failed to allocate 1:1 NSBitmapImageRep for Retina-safe image scaling."
        case .jpegEncodingFailed:
            return "Failed to encode JPEG screenshot representation."
        }
    }
}

public struct EncodedScreenshot: Sendable {
    public let base64: String
    public let mimeType: ImageMimeType
    public let widthPx: Int
    public let heightPx: Int
}

/// Tracks the most recent active non-OpenSkydive application so screenshots, AX trees, and URL opens
/// always target the user's real foreground app even when OpenSkydive's Floating Pill has focus.
@MainActor
public final class ActiveTargetAppTracker {
    public static let shared = ActiveTargetAppTracker()

    private static let browserBundleSubstrings: [String] = [
        "com.apple.safari",
        "com.google.chrome",
        "org.chromium",
        "company.thebrowser",
        "com.brave.browser",
        "org.mozilla.firefox",
        "com.microsoft.edgemac",
        "ai.perplexity.comet",
        "com.operasoftware.opera",
        "com.vivaldi.vivaldi",
        "app.zen-browser",
        "com.kagi.kagimacos",
        "com.sigmaos",
        "net.imput.helium",
        "org.torproject.torbrowser",
        "net.waterfox",
        "one.ablaze.floorp"
    ]

    private static let browserNameKeywords: [String] = [
        "safari", "chrome", "chromium", "arc", "dia", "brave", "firefox",
        "edge", "comet", "opera", "vivaldi", "zen", "orion", "helium", "sigmaos"
    ]

    private var lastTargetApp: NSRunningApplication?

    private init() {
        if let front = NSWorkspace.shared.frontmostApplication, !Self.isSelfApplication(front) {
            lastTargetApp = front
        }

        _ = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { notification in
            guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
                return
            }
            let pid = app.processIdentifier
            Task { @MainActor in
                guard let resolved = NSRunningApplication(processIdentifier: pid) else { return }
                if !ActiveTargetAppTracker.isSelfApplication(resolved) {
                    ActiveTargetAppTracker.shared.lastTargetApp = resolved
                }
            }
        }
    }

    public static func isSelfApplication(_ app: NSRunningApplication) -> Bool {
        if app.processIdentifier == ProcessInfo.processInfo.processIdentifier {
            return true
        }
        if let selfBundle = Bundle.main.bundleIdentifier,
           let appBundle = app.bundleIdentifier,
           selfBundle == appBundle
        {
            return true
        }
        return app.bundleIdentifier == "com.openskydive.app"
    }

    public static func isBrowserApplication(_ app: NSRunningApplication) -> Bool {
        let bundle = (app.bundleIdentifier ?? "").lowercased()
        if browserBundleSubstrings.contains(where: { bundle.contains($0) }) || bundle.contains("browser") {
            return true
        }
        let name = (app.localizedName ?? "").lowercased()
        return browserNameKeywords.contains(where: { name == $0 || name.contains($0) })
    }

    public func resolveTargetApplication() -> NSRunningApplication? {
        if let front = NSWorkspace.shared.frontmostApplication, !Self.isSelfApplication(front) {
            lastTargetApp = front
            return front
        }
        if let tracked = lastTargetApp, !tracked.isTerminated, !Self.isSelfApplication(tracked) {
            return tracked
        }
        // Fallback: find the topmost standard on-screen window owned by another application.
        let selfPid = ProcessInfo.processInfo.processIdentifier
        if let windowList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
            for info in windowList {
                let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
                guard layer == 0 else { continue }
                guard let ownerPid = info[kCGWindowOwnerPID as String] as? pid_t, ownerPid != selfPid else {
                    continue
                }
                if let app = NSRunningApplication(processIdentifier: ownerPid),
                   app.activationPolicy == .regular,
                   !Self.isSelfApplication(app)
                {
                    lastTargetApp = app
                    return app
                }
            }
        }
        return nil
    }
}

@MainActor
public final class ScreenCaptureEngine {
    nonisolated public static let defaultMaxDimensionPx: Int = 1280
    nonisolated public static let defaultJpegQuality: CGFloat = 0.80

    private let blackoutManager: PrivacyBlackoutManager
    private let axCollector: AXTreeCollector
    private let ocrCollector: VisionOCRCollector
    private var previousLumaGrid: [UInt8]?

    public init(
        blackoutManager: PrivacyBlackoutManager,
        axCollector: AXTreeCollector = AXTreeCollector(),
        ocrCollector: VisionOCRCollector = VisionOCRCollector()
    ) {
        self.blackoutManager = blackoutManager
        self.axCollector = axCollector
        self.ocrCollector = ocrCollector
    }

    public static func hasScreenCapturePermission() -> Bool {
        CGPreflightScreenCaptureAccess()
    }

    @discardableResult
    public static func requestScreenCapturePermission() -> Bool {
        CGRequestScreenCaptureAccess()
    }

    /// Maps every active `NSScreen` to CoreGraphics top-left display coordinates and sorts the display
    /// currently containing the mouse cursor first.
    public func orderedDisplays() -> [(displayId: CGDirectDisplayID, info: DisplayInfo, screen: NSScreen)] {
        let screens = NSScreen.screens
        guard !screens.isEmpty else { return [] }

        // AppKit primary screen has origin (0, 0) at bottom-left; its height anchors CoreGraphics Y inversion.
        let primaryScreen = screens.first(where: { $0.frame.origin == .zero }) ?? screens[0]
        let primaryHeight = Double(primaryScreen.frame.height)
        let mouseLocationAppKit = NSEvent.mouseLocation

        var results: [(displayId: CGDirectDisplayID, info: DisplayInfo, screen: NSScreen)] = []
        results.reserveCapacity(screens.count)

        for screen in screens {
            guard let screenNumber = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
                continue
            }
            let displayId = CGDirectDisplayID(screenNumber.uint32Value)
            let appKitFrame = screen.frame

            // Convert AppKit bottom-left frame to CoreGraphics top-left global coordinate space.
            let cgX = Double(appKitFrame.origin.x)
            let cgY = primaryHeight - Double(appKitFrame.origin.y + appKitFrame.height)
            let cgRect = Rect(
                x: cgX,
                y: cgY,
                width: Double(appKitFrame.width),
                height: Double(appKitFrame.height)
            )

            let containsCursor = appKitFrame.contains(mouseLocationAppKit)
            let info = DisplayInfo(
                id: String(displayId),
                widthPoints: Double(appKitFrame.width),
                heightPoints: Double(appKitFrame.height),
                scaleFactor: Double(screen.backingScaleFactor),
                frame: cgRect,
                isCursorScreen: containsCursor
            )
            results.append((displayId: displayId, info: info, screen: screen))
        }

        // Cursor-screen priority sorting: display under pointer comes first.
        results.sort { lhs, rhs in
            if lhs.info.isCursorScreen != rhs.info.isCursorScreen {
                return lhs.info.isCursorScreen
            }
            return lhs.displayId < rhs.displayId
        }

        return results
    }

    /// Captures the cursor-priority display using `ScreenCaptureKit` (`SCScreenshotManager`), excluding own overlay
    /// windows and privacy-blacklisted apps before encoding a Retina-safe 1:1 <=1280px JPEG (80% quality).
    public func captureSnapshot(
        includeImage: Bool = true,
        includeOCRFallback: Bool = true,
        maxDimensionPx: Int = ScreenCaptureEngine.defaultMaxDimensionPx
    ) async throws -> ScreenSnapshot {
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        } catch {
            if !Self.hasScreenCapturePermission() {
                throw ScreenCaptureError.screenRecordingPermissionDenied
            }
            throw error
        }

        let frontApp = ActiveTargetAppTracker.shared.resolveTargetApplication()
        let activeBundleId = frontApp?.bundleIdentifier ?? ""
        let activeAppName = frontApp?.localizedName ?? "Unknown"

        let activeSCWindow = content.windows.first(where: { window in
            window.owningApplication?.processID == frontApp?.processIdentifier
                && window.isOnScreen
                && window.frame.width >= 80
                && window.frame.height >= 60
        })
        let scWindowTitle = activeSCWindow?.title ?? content.windows.first(where: { window in
            window.owningApplication?.processID == frontApp?.processIdentifier
                && window.isOnScreen
                && !(window.title?.isEmpty ?? true)
        })?.title

        // Prefer the display hosting the active foreground window (crucial for multi-display Macs),
        // falling back to the cursor display when no window frame is available.
        let ordered = orderedDisplays()
        let activeWindowCenter: CGPoint? = activeSCWindow.map {
            CGPoint(x: $0.frame.midX, y: $0.frame.midY)
        }
        let preferredDisplayEntry = activeWindowCenter.flatMap { center in
            ordered.first { entry in
                let f = entry.info.frame
                return Double(center.x) >= f.x
                    && Double(center.x) <= f.x + f.width
                    && Double(center.y) >= f.y
                    && Double(center.y) <= f.y + f.height
            }
        } ?? ordered.first

        let selectedDisplay: SCDisplay
        let displayInfo: DisplayInfo

        if let preferred = preferredDisplayEntry,
           let matchedSC = content.displays.first(where: { $0.displayID == preferred.displayId })
        {
            selectedDisplay = matchedSC
            displayInfo = preferred.info
        } else if let fallbackSC = content.displays.first {
            selectedDisplay = fallbackSC
            let cgBounds = CGDisplayBounds(fallbackSC.displayID)
            displayInfo = DisplayInfo(
                id: String(fallbackSC.displayID),
                widthPoints: Double(cgBounds.width),
                heightPoints: Double(cgBounds.height),
                scaleFactor: 1.0,
                frame: Rect(
                    x: Double(cgBounds.origin.x),
                    y: Double(cgBounds.origin.y),
                    width: Double(cgBounds.width),
                    height: Double(cgBounds.height)
                ),
                isCursorScreen: true
            )
        } else {
            throw ScreenCaptureError.noDisplaysAvailable
        }

        let (filter, redactedBundles) = blackoutManager.makeContentFilter(for: selectedDisplay, from: content)

        // Collect AX tree only if frontmost app is not itself privacy-blacklisted.
        let isFrontBlacklisted = blackoutManager.isWindowBlacklisted(
            bundleId: activeBundleId,
            windowTitle: scWindowTitle
        )

        let axContext: AXWindowContext
        if let pid = frontApp?.processIdentifier, !isFrontBlacklisted {
            axContext = axCollector.collect(
                pid: pid,
                bundleId: activeBundleId,
                displayBounds: displayInfo.frame
            )
        } else {
            axContext = AXWindowContext(nodes: [], windowTitle: nil, documentUrl: nil, elapsedMs: 0)
        }

        let resolvedWindowTitle = isFrontBlacklisted
            ? "[Redacted]"
            : (axContext.windowTitle ?? scWindowTitle ?? "")

        var encoded: EncodedScreenshot?
        var changedTileRatio: Double?
        var mergedNodes = axContext.nodes

        if includeImage {
            let config = SCStreamConfiguration()
            let scale = max(displayInfo.scaleFactor, 1.0)
            let nativeWidth = Int((displayInfo.widthPoints * scale).rounded())
            let nativeHeight = Int((displayInfo.heightPoints * scale).rounded())
            let (captureW, captureH) = Self.scaledDimensions(
                width: max(nativeWidth, 1),
                height: max(nativeHeight, 1),
                maxDimension: maxDimensionPx
            )

            config.width = captureW
            config.height = captureH
            config.scalesToFit = true
            config.showsCursor = false
            config.pixelFormat = kCVPixelFormatType_32BGRA

            let cgImage = try await SCScreenshotManager.captureImage(
                contentFilter: filter,
                configuration: config
            )

            changedTileRatio = computeChangedTileRatio(for: cgImage)
            encoded = try Self.encodeRetinaSafeJPEG(
                cgImage: cgImage,
                maxDimensionPx: maxDimensionPx,
                quality: Self.defaultJpegQuality
            )

            // Supplement sparse AX trees (browsers, Electron/WebView apps, canvas apps) with fast Apple Vision OCR.
            if includeOCRFallback && mergedNodes.count < 40 && !isFrontBlacklisted {
                let ocrNodes = await ocrCollector.recognizeText(in: cgImage, display: displayInfo)
                let existingTitles = Set(mergedNodes.map { $0.title.lowercased() })
                for node in ocrNodes where !existingTitles.contains(node.title.lowercased()) {
                    mergedNodes.append(node)
                }
            }
        }

        let settled = (changedTileRatio ?? 0.0) < 0.02

        return ScreenSnapshot(
            frameId: UUID().uuidString,
            timestampMs: Double(Int64(Date().timeIntervalSince1970 * 1000)),
            display: displayInfo,
            activeAppBundleId: activeBundleId,
            activeAppName: activeAppName,
            activeWindowTitle: resolvedWindowTitle,
            activeUrl: isFrontBlacklisted ? nil : axContext.documentUrl,
            imageBase64: encoded?.base64,
            imageMimeType: encoded?.mimeType ?? .jpeg,
            imageWidthPx: encoded?.widthPx,
            imageHeightPx: encoded?.heightPx,
            redactedBundles: redactedBundles,
            axNodes: mergedNodes,
            changedTileRatio: changedTileRatio,
            settled: settled
        )
    }

    // MARK: - Retina-Safe 1:1 NSBitmapImageRep Downscaling

    public static func scaledDimensions(width: Int, height: Int, maxDimension: Int) -> (Int, Int) {
        let longest = max(width, height)
        guard longest > maxDimension, maxDimension > 0 else {
            return (max(width, 1), max(height, 1))
        }
        let ratio = Double(maxDimension) / Double(longest)
        let targetW = max(1, Int((Double(width) * ratio).rounded()))
        let targetH = max(1, Int((Double(height) * ratio).rounded()))
        return (targetW, targetH)
    }

    /// Downscales and encodes a `CGImage` using an explicit 1:1 pixel `NSBitmapImageRep` + `NSGraphicsContext`
    /// rather than `NSImage.lockFocus()`, avoiding the 2x Retina doubling bug on HiDPI displays.
    public static func encodeRetinaSafeJPEG(
        cgImage: CGImage,
        maxDimensionPx: Int = ScreenCaptureEngine.defaultMaxDimensionPx,
        quality: CGFloat = ScreenCaptureEngine.defaultJpegQuality
    ) throws -> EncodedScreenshot {
        let (targetW, targetH) = scaledDimensions(
            width: cgImage.width,
            height: cgImage.height,
            maxDimension: maxDimensionPx
        )

        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: targetW,
            pixelsHigh: targetH,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            throw ScreenCaptureError.bitmapCreationFailed
        }

        // Pin logical point size equal to pixel dimensions so backing scale is strictly 1.0x.
        rep.size = NSSize(width: targetW, height: targetH)

        guard let graphicsContext = NSGraphicsContext(bitmapImageRep: rep) else {
            throw ScreenCaptureError.bitmapCreationFailed
        }

        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = graphicsContext
        let cgContext = graphicsContext.cgContext
        cgContext.interpolationQuality = .high
        cgContext.draw(cgImage, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))
        NSGraphicsContext.restoreGraphicsState()

        guard let jpegData = rep.representation(
            using: .jpeg,
            properties: [.compressionFactor: quality]
        ) else {
            throw ScreenCaptureError.jpegEncodingFailed
        }

        return EncodedScreenshot(
            base64: jpegData.base64EncodedString(),
            mimeType: .jpeg,
            widthPx: targetW,
            heightPx: targetH
        )
    }

    // MARK: - Lightweight Tile Diff Heuristic

    private func computeChangedTileRatio(for cgImage: CGImage) -> Double {
        let gridSize = 16
        var pixels = [UInt8](repeating: 0, count: gridSize * gridSize)
        guard let colorSpace = CGColorSpace(name: CGColorSpace.linearGray),
              let ctx = CGContext(
                  data: &pixels,
                  width: gridSize,
                  height: gridSize,
                  bitsPerComponent: 8,
                  bytesPerRow: gridSize,
                  space: colorSpace,
                  bitmapInfo: CGImageAlphaInfo.none.rawValue
              )
        else {
            return 0.0
        }

        ctx.interpolationQuality = .low
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: gridSize, height: gridSize))

        defer { previousLumaGrid = pixels }
        guard let previous = previousLumaGrid, previous.count == pixels.count else {
            return 0.0
        }

        var changedTiles = 0
        for idx in 0 ..< pixels.count {
            let diff = abs(Int(pixels[idx]) - Int(previous[idx]))
            if diff > 10 {
                changedTiles += 1
            }
        }
        return Double(changedTiles) / Double(pixels.count)
    }
}
