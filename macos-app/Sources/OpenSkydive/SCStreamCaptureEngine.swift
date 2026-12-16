import AppKit
import Combine
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import ScreenCaptureKit

/// Lightweight entry stored in the 24-frame local RAM ring buffer.
/// Stores tile-diff luma grids and optional encoded JPEG without retaining `CVPixelBuffer`s,
/// preventing `SCStream` IOSurface pool starvation.
public struct BufferedStreamFrame: Sendable {
    public let frameId: String
    public let timestampMs: Double
    public let display: DisplayInfo
    public let widthPx: Int
    public let heightPx: Int
    public let lumaGrid: [UInt8]
    public let changedTileRatio: Double
    public let settled: Bool
    public let jpegBase64: String?
}

/// Result produced on the ScreenCaptureKit capture queue before handing off to `@MainActor`.
private struct ProcessedFramePayload: Sendable {
    let buffered: BufferedStreamFrame
    let shouldEmit: Bool
    let transitionedToSettled: Bool
    let measuredFPS: Double
    let redactedBundles: [String]
}

/// Thread-safe zero-copy tile pixel-diff engine and 24-frame ring buffer.
/// Accessed from the serial `SCStream` capture queue; ring-buffer reads are lock-protected.
private final class StreamTileDiffProcessor: @unchecked Sendable {
    static let ringCapacity: Int = 24
    static let tileGridDimension: Int = 16 // 16x16 = 256 tiles
    static let tileLumaDeltaThreshold: Int = 10
    static let changeRatioThreshold: Double = 0.015

    private let lock = NSLock()

    private var ringBuffer: [BufferedStreamFrame?] = Array(repeating: nil, count: StreamTileDiffProcessor.ringCapacity)
    private var ringWriteIndex: Int = 0
    private var ringCount: Int = 0

    private var previousLumaGrid: [UInt8]?
    private var lastSettledState: Bool = true
    private var settledEmissionRemaining: Int = 0
    private var hasEmittedInitialFrame: Bool = false
    private var recentFrameTimestamps: [CFAbsoluteTime] = []

    private var activeDisplayInfo: DisplayInfo?
    private var activeRedactedBundles: [String] = []
    private var jpegQuality: CGFloat = ScreenCaptureEngine.defaultJpegQuality

    func reset() {
        lock.lock()
        ringBuffer = Array(repeating: nil, count: Self.ringCapacity)
        ringWriteIndex = 0
        ringCount = 0
        previousLumaGrid = nil
        lastSettledState = true
        settledEmissionRemaining = 0
        hasEmittedInitialFrame = false
        recentFrameTimestamps.removeAll(keepingCapacity: true)
        lock.unlock()
    }

    func updateContext(display: DisplayInfo, redactedBundles: [String], jpegQuality: CGFloat) {
        lock.lock()
        activeDisplayInfo = display
        activeRedactedBundles = redactedBundles
        self.jpegQuality = jpegQuality
        lock.unlock()
    }

    func updateRedactedBundles(_ redactedBundles: [String]) {
        lock.lock()
        activeRedactedBundles = redactedBundles
        lock.unlock()
    }

    func latestRedactedBundles() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return activeRedactedBundles
    }

    func recentFramesSnapshot() -> [BufferedStreamFrame] {
        lock.lock()
        defer { lock.unlock() }
        guard ringCount > 0 else { return [] }
        var ordered: [BufferedStreamFrame] = []
        ordered.reserveCapacity(ringCount)
        let startIndex = ringCount < Self.ringCapacity ? 0 : ringWriteIndex
        for offset in 0 ..< ringCount {
            let idx = (startIndex + offset) % Self.ringCapacity
            if let item = ringBuffer[idx] {
                ordered.append(item)
            }
        }
        return ordered
    }

    func latestEncodedFrame() -> BufferedStreamFrame? {
        lock.lock()
        defer { lock.unlock() }
        guard ringCount > 0 else { return nil }
        for offset in 1 ... ringCount {
            let idx = (ringWriteIndex - offset + Self.ringCapacity) % Self.ringCapacity
            if let item = ringBuffer[idx], item.jpegBase64 != nil {
                return item
            }
        }
        return nil
    }

    /// Performs zero-copy tile luma diff directly on locked `CVPixelBuffer` BGRA bytes.
    /// Only encodes JPEG when `changedTileRatio >= 0.015`, transitioning moving -> settled, or on initial keyframe.
    func process(pixelBuffer: CVPixelBuffer) -> ProcessedFramePayload? {
        let nowMono = CFAbsoluteTimeGetCurrent()
        let timestampMs = Double(Int64(Date().timeIntervalSince1970 * 1000))

        lock.lock()
        guard let displayInfo = activeDisplayInfo else {
            lock.unlock()
            return nil
        }
        let redacted = activeRedactedBundles
        let quality = jpegQuality
        lock.unlock()

        let lockResult = CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        guard lockResult == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
        guard width > 0, height > 0, bytesPerRow >= width * 4,
              let baseAddress = CVPixelBufferGetBaseAddress(pixelBuffer)
        else {
            return nil
        }

        let bytes = baseAddress.assumingMemoryBound(to: UInt8.self)
        let lumaGrid = computeTileLumaGridBGRA(
            bytes: bytes,
            width: width,
            height: height,
            bytesPerRow: bytesPerRow
        )

        lock.lock()
        let changedTileRatio: Double
        if let prev = previousLumaGrid, prev.count == lumaGrid.count {
            var changedTiles = 0
            for i in 0 ..< lumaGrid.count {
                if abs(Int(lumaGrid[i]) - Int(prev[i])) > Self.tileLumaDeltaThreshold {
                    changedTiles += 1
                }
            }
            changedTileRatio = min(1.0, max(0.0, Double(changedTiles) / Double(lumaGrid.count)))
        } else {
            changedTileRatio = 0.0
        }
        previousLumaGrid = lumaGrid

        let isMoving = changedTileRatio >= Self.changeRatioThreshold
        let currentlySettled = !isMoving
        let transitionedToSettled = (!lastSettledState && currentlySettled)

        // On `moving -> settled`, emit 2 consecutive quiet frames so both 1-frame and 2-frame
        // settle consumers (e.g., daemon FrameStreamEngine) settle immediately.
        if isMoving {
            settledEmissionRemaining = 0
        } else if transitionedToSettled {
            settledEmissionRemaining = 2
        }

        let emitForSettle = (!isMoving && settledEmissionRemaining > 0)
        let shouldEmit = !hasEmittedInitialFrame || isMoving || emitForSettle
        if emitForSettle {
            settledEmissionRemaining -= 1
        }

        lastSettledState = currentlySettled
        if shouldEmit {
            hasEmittedInitialFrame = true
        }

        // Rolling 2-second window for live FPS measurement.
        recentFrameTimestamps.append(nowMono)
        let cutoff = nowMono - 2.0
        if let firstValid = recentFrameTimestamps.firstIndex(where: { $0 >= cutoff }), firstValid > 0 {
            recentFrameTimestamps.removeFirst(firstValid)
        }
        let measuredFPS: Double
        if recentFrameTimestamps.count >= 2,
           let first = recentFrameTimestamps.first,
           let last = recentFrameTimestamps.last,
           last > first
        {
            measuredFPS = Double(recentFrameTimestamps.count - 1) / (last - first)
        } else {
            measuredFPS = Double(recentFrameTimestamps.count)
        }
        lock.unlock()

        // Encode JPEG while pixelBuffer remains locked (zero extra buffer copy before encode).
        let jpegBase64: String?
        if shouldEmit {
            jpegBase64 = Self.encodeLockedBGRAAsJPEG(
                baseAddress: baseAddress,
                width: width,
                height: height,
                bytesPerRow: bytesPerRow,
                quality: quality
            )
        } else {
            jpegBase64 = nil
        }

        let frame = BufferedStreamFrame(
            frameId: UUID().uuidString,
            timestampMs: timestampMs,
            display: displayInfo,
            widthPx: width,
            heightPx: height,
            lumaGrid: lumaGrid,
            changedTileRatio: changedTileRatio,
            settled: currentlySettled,
            jpegBase64: jpegBase64
        )

        lock.lock()
        ringBuffer[ringWriteIndex] = frame
        ringWriteIndex = (ringWriteIndex + 1) % Self.ringCapacity
        if ringCount < Self.ringCapacity {
            ringCount += 1
        }
        lock.unlock()

        return ProcessedFramePayload(
            buffered: frame,
            shouldEmit: shouldEmit && (jpegBase64 != nil),
            transitionedToSettled: transitionedToSettled,
            measuredFPS: measuredFPS,
            redactedBundles: redacted
        )
    }

    /// Computes a 16x16 tile average luma grid directly from 32-bit BGRA bytes (4x4 strided samples per tile).
    private func computeTileLumaGridBGRA(
        bytes: UnsafePointer<UInt8>,
        width: Int,
        height: Int,
        bytesPerRow: Int
    ) -> [UInt8] {
        let grid = Self.tileGridDimension
        let tileCount = grid * grid
        var result = [UInt8](repeating: 0, count: tileCount)

        let samplesPerAxis = 4
        let samplesPerTile = samplesPerAxis * samplesPerAxis

        for ty in 0 ..< grid {
            let y0 = (ty * height) / grid
            let y1 = max(y0 + 1, ((ty + 1) * height) / grid)
            let tileH = y1 - y0

            for tx in 0 ..< grid {
                let x0 = (tx * width) / grid
                let x1 = max(x0 + 1, ((tx + 1) * width) / grid)
                let tileW = x1 - x0

                var lumaSum: UInt32 = 0
                for sy in 0 ..< samplesPerAxis {
                    let py = min(height - 1, y0 + ((sy * 2 + 1) * tileH) / (samplesPerAxis * 2))
                    let rowOffset = py * bytesPerRow
                    for sx in 0 ..< samplesPerAxis {
                        let px = min(width - 1, x0 + ((sx * 2 + 1) * tileW) / (samplesPerAxis * 2))
                        let offset = rowOffset + px * 4
                        // kCVPixelFormatType_32BGRA byte order: [B, G, R, A]
                        let b = UInt32(bytes[offset])
                        let g = UInt32(bytes[offset + 1])
                        let r = UInt32(bytes[offset + 2])
                        lumaSum &+= (77 &* r &+ 150 &* g &+ 29 &* b) >> 8
                    }
                }
                result[ty * grid + tx] = UInt8(min(255, lumaSum / UInt32(samplesPerTile)))
            }
        }
        return result
    }

    private static func encodeLockedBGRAAsJPEG(
        baseAddress: UnsafeMutableRawPointer,
        width: Int,
        height: Int,
        bytesPerRow: Int,
        quality: CGFloat
    ) -> String? {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue
        guard let cgContext = CGContext(
            data: baseAddress,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ),
        let cgImage = cgContext.makeImage()
        else {
            return nil
        }

        let mutableData = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            mutableData,
            "public.jpeg" as CFString,
            1,
            nil
        ) else {
            return nil
        }

        let options: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: quality
        ]
        CGImageDestinationAddImage(destination, cgImage, options as CFDictionary)
        guard CGImageDestinationFinalize(destination) else {
            return nil
        }
        return (mutableData as Data).base64EncodedString()
    }
}

/// Thread-safe waiter store guaranteeing every `CheckedContinuation` is resumed at most once
/// and drained on `deinit` so continuations can never leak if `SCStreamCaptureEngine` deallocates.
private final class SettleWaiterStore: @unchecked Sendable {
    private struct Entry {
        let id: UUID
        let continuation: CheckedContinuation<ScreenSnapshot?, Never>
        var timeoutTask: Task<Void, Never>?
    }

    private let lock = NSLock()
    private var entries: [Entry] = []

    var isEmpty: Bool {
        lock.lock()
        defer { lock.unlock() }
        return entries.isEmpty
    }

    func add(id: UUID, continuation: CheckedContinuation<ScreenSnapshot?, Never>) {
        lock.lock()
        entries.append(Entry(id: id, continuation: continuation, timeoutTask: nil))
        lock.unlock()
    }

    func attachTimeoutTask(_ task: Task<Void, Never>, for id: UUID) {
        lock.lock()
        if let idx = entries.firstIndex(where: { $0.id == id }) {
            entries[idx].timeoutTask = task
        } else {
            lock.unlock()
            task.cancel()
            return
        }
        lock.unlock()
    }

    func take(id: UUID) -> CheckedContinuation<ScreenSnapshot?, Never>? {
        lock.lock()
        guard let idx = entries.firstIndex(where: { $0.id == id }) else {
            lock.unlock()
            return nil
        }
        let entry = entries.remove(at: idx)
        lock.unlock()
        entry.timeoutTask?.cancel()
        return entry.continuation
    }

    func resumeAll(with snapshot: ScreenSnapshot?) {
        lock.lock()
        let drained = entries
        entries.removeAll()
        lock.unlock()
        for entry in drained {
            entry.timeoutTask?.cancel()
            entry.continuation.resume(returning: snapshot)
        }
    }

    deinit {
        resumeAll(with: nil)
    }
}

/// Thread-safe holder so `SCStreamCaptureEngine.deinit` (nonisolated in Swift 5.9)
/// can cleanly remove `NotificationCenter` observers.
private final class StreamObserverCleanupBox: @unchecked Sendable {
    private let lock = NSLock()
    private var workspaceObserver: NSObjectProtocol?
    private var screenObserver: NSObjectProtocol?

    func setObservers(workspace: NSObjectProtocol?, screen: NSObjectProtocol?) {
        lock.lock()
        let prevWorkspace = workspaceObserver
        let prevScreen = screenObserver
        workspaceObserver = workspace
        screenObserver = screen
        lock.unlock()

        if let prevWorkspace {
            NSWorkspace.shared.notificationCenter.removeObserver(prevWorkspace)
        }
        if let prevScreen {
            NotificationCenter.default.removeObserver(prevScreen)
        }
    }

    func removeAll() {
        lock.lock()
        let ws = workspaceObserver
        let scr = screenObserver
        workspaceObserver = nil
        screenObserver = nil
        lock.unlock()

        if let ws {
            NSWorkspace.shared.notificationCenter.removeObserver(ws)
        }
        if let scr {
            NotificationCenter.default.removeObserver(scr)
        }
    }

    deinit {
        removeAll()
    }
}

/// Continuous `ScreenCaptureKit` (`SCStream`) engine running at configurable 4–8 FPS with
/// dynamic `PrivacyBlackoutManager` filtering, zero-copy tile pixel-diff settle detection,
/// and a 24-frame local ring buffer. Falls back to one-shot `ScreenCaptureEngine` when paused.
@MainActor
public final class SCStreamCaptureEngine: NSObject, ObservableObject, SCStreamOutput, SCStreamDelegate {
    public static let minFPS: Int = 4
    public static let maxFPS: Int = 8
    public static let defaultFPS: Int = 6
    public static let changeTileThreshold: Double = StreamTileDiffProcessor.changeRatioThreshold

    private static let targetFPSStorageKey = "com.openskydive.capture.streamTargetFPS"
    private static let settledQuickCheckMs: UInt64 = 60

    @Published public private(set) var isStreaming: Bool = false
    @Published public private(set) var targetFPS: Int
    @Published public private(set) var measuredFPS: Double = 0.0
    @Published public private(set) var isSettled: Bool = true
    @Published public private(set) var lastChangedTileRatio: Double = 0.0
    @Published public private(set) var lastFrameTimestampMs: Double?
    @Published public private(set) var lastError: String?

    /// Invoked on `@MainActor` whenever a changed or newly settled frame should be emitted as `frame_update`.
    public var onFrameSnapshot: ((ScreenSnapshot) -> Void)?

    private let blackoutManager: PrivacyBlackoutManager
    private let fallbackEngine: ScreenCaptureEngine
    private let axCollector: AXTreeCollector
    private let maxDimensionPx: Int

    nonisolated private let captureQueue = DispatchQueue(
        label: "com.openskydive.capture.scstream",
        qos: .userInitiated
    )
    nonisolated private let processor = StreamTileDiffProcessor()
    nonisolated private let settleWaiterStore = SettleWaiterStore()
    nonisolated private let observerCleaner = StreamObserverCleanupBox()

    private var stream: SCStream?
    private var activeDisplayId: CGDirectDisplayID?
    private var isStarting: Bool = false
    private var lifecycleGeneration: UInt64 = 0
    private var cancellables: Set<AnyCancellable> = []
    private var filterRefreshTask: Task<Void, Never>?

    private var isEmittingSnapshot: Bool = false
    private var pendingSettledPayload: ProcessedFramePayload?

    public init(
        blackoutManager: PrivacyBlackoutManager,
        fallbackEngine: ScreenCaptureEngine,
        axCollector: AXTreeCollector = AXTreeCollector(),
        maxDimensionPx: Int = ScreenCaptureEngine.defaultMaxDimensionPx
    ) {
        self.blackoutManager = blackoutManager
        self.fallbackEngine = fallbackEngine
        self.axCollector = axCollector
        self.maxDimensionPx = maxDimensionPx

        let savedFPS = UserDefaults.standard.integer(forKey: Self.targetFPSStorageKey)
        if savedFPS >= Self.minFPS && savedFPS <= Self.maxFPS {
            self.targetFPS = savedFPS
        } else {
            self.targetFPS = Self.defaultFPS
        }

        super.init()
        bindDynamicFilterObservers()
    }

    deinit {
        observerCleaner.removeAll()
        settleWaiterStore.resumeAll(with: nil)
    }

    // MARK: - Ring Buffer Accessors

    public func recentBufferedFrames() -> [BufferedStreamFrame] {
        processor.recentFramesSnapshot()
    }

    public func latestBufferedEncodedFrame() -> BufferedStreamFrame? {
        processor.latestEncodedFrame()
    }

    // MARK: - Stream Lifecycle

    public func start() async {
        guard !isStreaming && !isStarting else { return }
        isStarting = true
        lifecycleGeneration &+= 1
        let startGen = lifecycleGeneration
        defer { isStarting = false }
        lastError = nil

        guard ScreenCaptureEngine.hasScreenCapturePermission() else {
            lastError = ScreenCaptureError.screenRecordingPermissionDenied.localizedDescription
            return
        }

        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard startGen == lifecycleGeneration else { return }

            let (selectedDisplay, displayInfo) = try selectTargetDisplay(from: content)
            let (filter, redactedBundles) = blackoutManager.makeContentFilter(for: selectedDisplay, from: content)

            let config = makeStreamConfiguration(for: displayInfo, fps: targetFPS)

            processor.reset()
            processor.updateContext(
                display: displayInfo,
                redactedBundles: redactedBundles,
                jpegQuality: ScreenCaptureEngine.defaultJpegQuality
            )

            let newStream = SCStream(filter: filter, configuration: config, delegate: self)
            try newStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: captureQueue)
            try await newStream.startCapture()

            guard startGen == lifecycleGeneration else {
                try? newStream.removeStreamOutput(self, type: .screen)
                try? await newStream.stopCapture()
                return
            }

            self.stream = newStream
            self.activeDisplayId = selectedDisplay.displayID
            self.isStreaming = true
            self.isSettled = true
            self.lastChangedTileRatio = 0.0
            self.measuredFPS = 0.0
        } catch {
            guard startGen == lifecycleGeneration else { return }
            self.stream = nil
            self.activeDisplayId = nil
            self.isStreaming = false
            self.lastError = error.localizedDescription
        }
    }

    public func stop() async {
        lifecycleGeneration &+= 1
        filterRefreshTask?.cancel()
        filterRefreshTask = nil

        let activeStream = self.stream
        self.stream = nil
        self.activeDisplayId = nil
        self.isStreaming = false
        self.measuredFPS = 0.0
        self.pendingSettledPayload = nil
        resumeAllSettleWaiters(with: nil)

        if let activeStream {
            do {
                try activeStream.removeStreamOutput(self, type: .screen)
            } catch {
                // Best-effort cleanup if stream already terminated.
            }
            do {
                try await activeStream.stopCapture()
            } catch {
                // Ignore already-stopped errors during teardown.
            }
        }
    }

    public func stopImmediately() {
        Task { @MainActor [weak self] in
            await self?.stop()
        }
    }

    public func setTargetFPS(_ fps: Int) {
        let clamped = min(Self.maxFPS, max(Self.minFPS, fps))
        guard clamped != targetFPS else { return }
        targetFPS = clamped
        UserDefaults.standard.set(clamped, forKey: Self.targetFPSStorageKey)

        guard isStreaming, let activeStream = stream else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            let ordered = self.fallbackEngine.orderedDisplays()
            let displayInfo: DisplayInfo? = ordered.first(where: { $0.displayId == self.activeDisplayId })?.info
                ?? ordered.first?.info
            guard let displayInfo else { return }
            let config = self.makeStreamConfiguration(for: displayInfo, fps: clamped)
            try? await activeStream.updateConfiguration(config)
        }
    }

    /// Captures a current `ScreenSnapshot`: prefers a fresh encoded frame from the active `SCStream`
    /// ring buffer when streaming, and falls back to one-shot `ScreenCaptureEngine` when paused.
    public func captureSnapshotWithFallback(
        includeImage: Bool = true,
        includeOCRFallback: Bool = true
    ) async throws -> ScreenSnapshot {
        if isStreaming,
           let latest = processor.latestEncodedFrame(),
           let base64 = latest.jpegBase64
        {
            let ageMs = Double(Int64(Date().timeIntervalSince1970 * 1000)) - latest.timestampMs
            if ageMs <= 2_500 {
                return buildSnapshot(
                    from: latest,
                    includeImage: includeImage,
                    jpegBase64: base64,
                    redactedBundles: processor.latestRedactedBundles()
                )
            }
        }
        return try await fallbackEngine.captureSnapshot(
            includeImage: includeImage,
            includeOCRFallback: includeOCRFallback,
            maxDimensionPx: maxDimensionPx
        )
    }

    /// Waits for the next `moving -> settled` snapshot, or resumes immediately after a short 60 ms
    /// settle check when `isSettled` is already true (falling back after `timeoutMs`).
    public func waitForSettledSnapshot(timeoutMs: UInt64 = 450) async -> ScreenSnapshot? {
        guard isStreaming else {
            return try? await fallbackEngine.captureSnapshot(includeImage: true, maxDimensionPx: maxDimensionPx)
        }

        let waiterId = UUID()
        let quickCheckMs = min(Self.settledQuickCheckMs, timeoutMs)
        let remainingMs = timeoutMs > quickCheckMs ? (timeoutMs - quickCheckMs) : 0

        return await withCheckedContinuation { continuation in
            settleWaiterStore.add(id: waiterId, continuation: continuation)

            let timeoutTask = Task { @MainActor [weak self] in
                if quickCheckMs > 0 {
                    try? await Task.sleep(nanoseconds: quickCheckMs * 1_000_000)
                }
                guard !Task.isCancelled else { return }

                if let strongSelf = self {
                    if strongSelf.isSettled {
                        let snapshot = try? await strongSelf.captureSnapshotWithFallback(includeImage: true)
                        if let pending = strongSelf.settleWaiterStore.take(id: waiterId) {
                            pending.resume(returning: snapshot)
                        }
                        return
                    }
                } else {
                    return
                }

                if remainingMs > 0 {
                    try? await Task.sleep(nanoseconds: remainingMs * 1_000_000)
                }
                guard !Task.isCancelled, let strongSelf = self else { return }

                let snapshot = try? await strongSelf.captureSnapshotWithFallback(includeImage: true)
                if let pending = strongSelf.settleWaiterStore.take(id: waiterId) {
                    pending.resume(returning: snapshot)
                }
            }

            settleWaiterStore.attachTimeoutTask(timeoutTask, for: waiterId)
        }
    }

    // MARK: - Dynamic SCContentFilter & Display Management

    public func refreshContentFilter() {
        guard isStreaming, let activeStream = stream else { return }
        filterRefreshTask?.cancel()
        filterRefreshTask = Task { @MainActor [weak self] in
            guard let self, self.isStreaming, self.stream === activeStream else { return }
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                let (selectedDisplay, displayInfo) = try self.selectTargetDisplay(from: content)
                let (filter, redactedBundles) = self.blackoutManager.makeContentFilter(for: selectedDisplay, from: content)

                if selectedDisplay.displayID != self.activeDisplayId {
                    let config = self.makeStreamConfiguration(for: displayInfo, fps: self.targetFPS)
                    self.processor.updateContext(
                        display: displayInfo,
                        redactedBundles: redactedBundles,
                        jpegQuality: ScreenCaptureEngine.defaultJpegQuality
                    )
                    try await activeStream.updateConfiguration(config)
                    self.activeDisplayId = selectedDisplay.displayID
                } else {
                    self.processor.updateRedactedBundles(redactedBundles)
                }

                try await activeStream.updateContentFilter(filter)
            } catch {
                // Non-fatal: keep existing filter until next refresh.
            }
        }
    }

    private func bindDynamicFilterObservers() {
        blackoutManager.$userBlackoutBundleIds
            .dropFirst()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                self?.refreshContentFilter()
            }
            .store(in: &cancellables)

        blackoutManager.$userBlackoutTitleKeywords
            .dropFirst()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                self?.refreshContentFilter()
            }
            .store(in: &cancellables)

        let wsObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.refreshContentFilter()
            }
        }

        let scrObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.refreshContentFilter()
            }
        }

        observerCleaner.setObservers(workspace: wsObserver, screen: scrObserver)
    }

    private func selectTargetDisplay(from content: SCShareableContent) throws -> (SCDisplay, DisplayInfo) {
        let ordered = fallbackEngine.orderedDisplays()
        if let preferred = ordered.first,
           let matchedSC = content.displays.first(where: { $0.displayID == preferred.displayId })
        {
            return (matchedSC, preferred.info)
        }
        if let fallbackSC = content.displays.first {
            let cgBounds = CGDisplayBounds(fallbackSC.displayID)
            let info = DisplayInfo(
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
            return (fallbackSC, info)
        }
        throw ScreenCaptureError.noDisplaysAvailable
    }

    private func makeStreamConfiguration(for displayInfo: DisplayInfo, fps: Int) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        let scale = max(displayInfo.scaleFactor, 1.0)
        let nativeWidth = Int((displayInfo.widthPoints * scale).rounded())
        let nativeHeight = Int((displayInfo.heightPoints * scale).rounded())
        let (captureW, captureH) = ScreenCaptureEngine.scaledDimensions(
            width: max(nativeWidth, 1),
            height: max(nativeHeight, 1),
            maxDimension: maxDimensionPx
        )

        let clampedFPS = min(Self.maxFPS, max(Self.minFPS, fps))
        config.width = captureW
        config.height = captureH
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(clampedFPS))
        config.queueDepth = 5
        config.scalesToFit = true
        config.showsCursor = false
        config.pixelFormat = kCVPixelFormatType_32BGRA
        return config
    }

    // MARK: - SCStreamOutput & SCStreamDelegate (nonisolated callbacks)

    nonisolated public func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .screen else { return }
        guard CMSampleBufferIsValid(sampleBuffer) else { return }

        guard let attachmentsArray = CMSampleBufferGetSampleAttachmentsArray(
            sampleBuffer,
            createIfNecessary: false
        ) as? [[SCStreamFrameInfo: Any]],
              let attachments = attachmentsArray.first,
              let statusRaw = attachments[SCStreamFrameInfo.status] as? Int,
              let status = SCFrameStatus(rawValue: statusRaw),
              status == .complete
        else {
            return
        }

        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        guard let payload = processor.process(pixelBuffer: pixelBuffer) else { return }

        Task { @MainActor [weak self] in
            self?.handleProcessedFrame(payload)
        }
    }

    nonisolated public func stream(_ stream: SCStream, didStopWithError error: Error) {
        let message = error.localizedDescription
        let streamId = ObjectIdentifier(stream)
        Task { @MainActor [weak self] in
            guard let self,
                  let activeStream = self.stream,
                  ObjectIdentifier(activeStream) == streamId
            else {
                return
            }
            self.stream = nil
            self.activeDisplayId = nil
            self.isStreaming = false
            self.measuredFPS = 0.0
            self.lastError = "SCStream stopped: \(message)"
            self.resumeAllSettleWaiters(with: nil)
        }
    }

    // MARK: - MainActor Snapshot Assembly & Emission

    private func handleProcessedFrame(_ payload: ProcessedFramePayload) {
        measuredFPS = payload.measuredFPS
        isSettled = payload.buffered.settled
        lastChangedTileRatio = payload.buffered.changedTileRatio
        lastFrameTimestampMs = payload.buffered.timestampMs

        guard payload.shouldEmit, let jpegBase64 = payload.buffered.jpegBase64 else {
            return
        }

        if isEmittingSnapshot {
            // Never drop a settled frame under temporary MainActor load.
            if payload.buffered.settled {
                pendingSettledPayload = payload
            }
            return
        }

        emitPayload(payload, jpegBase64: jpegBase64)
    }

    private func emitPayload(_ payload: ProcessedFramePayload, jpegBase64: String) {
        isEmittingSnapshot = true
        let snapshot = buildSnapshot(
            from: payload.buffered,
            includeImage: true,
            jpegBase64: jpegBase64,
            redactedBundles: payload.redactedBundles
        )
        onFrameSnapshot?(snapshot)

        if payload.buffered.settled {
            resumeAllSettleWaiters(with: snapshot)
        }

        isEmittingSnapshot = false

        if let pending = pendingSettledPayload, let pendingBase64 = pending.buffered.jpegBase64 {
            pendingSettledPayload = nil
            emitPayload(pending, jpegBase64: pendingBase64)
        }
    }

    private func buildSnapshot(
        from buffered: BufferedStreamFrame,
        includeImage: Bool,
        jpegBase64: String?,
        redactedBundles: [String]
    ) -> ScreenSnapshot {
        let frontApp = ActiveTargetAppTracker.shared.resolveTargetApplication()
        let activeBundleId = frontApp?.bundleIdentifier ?? ""
        let activeAppName = frontApp?.localizedName ?? "Unknown"

        let prelimBlacklisted = blackoutManager.isWindowBlacklisted(bundleId: activeBundleId, windowTitle: nil)
        let axContext: AXWindowContext
        if let pid = frontApp?.processIdentifier, !prelimBlacklisted {
            axContext = axCollector.collect(
                pid: pid,
                bundleId: activeBundleId,
                displayBounds: buffered.display.frame
            )
        } else {
            axContext = AXWindowContext(nodes: [], windowTitle: nil, documentUrl: nil, elapsedMs: 0)
        }

        let isBlacklisted = prelimBlacklisted || blackoutManager.isWindowBlacklisted(
            bundleId: activeBundleId,
            windowTitle: axContext.windowTitle
        )
        let resolvedTitle = isBlacklisted ? "[Redacted]" : (axContext.windowTitle ?? "")
        let resolvedNodes = isBlacklisted ? [] : axContext.nodes

        return ScreenSnapshot(
            frameId: buffered.frameId,
            timestampMs: buffered.timestampMs,
            display: buffered.display,
            activeAppBundleId: activeBundleId,
            activeAppName: activeAppName,
            activeWindowTitle: resolvedTitle,
            activeUrl: isBlacklisted ? nil : axContext.documentUrl,
            imageBase64: includeImage ? jpegBase64 : nil,
            imageMimeType: .jpeg,
            imageWidthPx: includeImage ? buffered.widthPx : nil,
            imageHeightPx: includeImage ? buffered.heightPx : nil,
            redactedBundles: redactedBundles,
            axNodes: resolvedNodes,
            changedTileRatio: buffered.changedTileRatio,
            settled: buffered.settled
        )
    }

    private func resumeAllSettleWaiters(with snapshot: ScreenSnapshot?) {
        settleWaiterStore.resumeAll(with: snapshot)
    }

    public func teardown() {
        observerCleaner.removeAll()
        cancellables.removeAll()
        filterRefreshTask?.cancel()
        filterRefreshTask = nil
        resumeAllSettleWaiters(with: nil)
        stopImmediately()
    }
}
