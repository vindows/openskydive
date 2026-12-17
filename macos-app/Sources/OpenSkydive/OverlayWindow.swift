import AppKit
import Combine
import CoreGraphics
import os
import SwiftUI

extension Color {
    /// Parses CSS `rgba(r, g, b, a)`, `rgb(r, g, b)`, and `#RGB`/`#RRGGBB`/`#RRGGBBAA` hex strings.
    /// Falls back to `#3B82F6` on unrecognized input.
    init(cssColor raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lowered = trimmed.lowercased()

        if (lowered.hasPrefix("rgba(") || lowered.hasPrefix("rgb(")), lowered.hasSuffix(")") {
            let prefixLen = lowered.hasPrefix("rgba(") ? 5 : 4
            let startIdx = lowered.index(lowered.startIndex, offsetBy: prefixLen)
            let endIdx = lowered.index(before: lowered.endIndex)
            let inner = String(lowered[startIdx ..< endIdx])
            let tokens = inner
                .replacingOccurrences(of: "/", with: " ")
                .replacingOccurrences(of: ",", with: " ")
                .split(whereSeparator: { $0.isWhitespace })
                .map(String.init)

            if tokens.count >= 3,
               let r = Self.parseCSSColorChannel(tokens[0]),
               let g = Self.parseCSSColorChannel(tokens[1]),
               let b = Self.parseCSSColorChannel(tokens[2])
            {
                let alpha: Double
                if tokens.count >= 4, let parsedAlpha = Self.parseCSSAlphaChannel(tokens[3]) {
                    alpha = parsedAlpha
                } else {
                    alpha = 1.0
                }
                self.init(.sRGB, red: r, green: g, blue: b, opacity: alpha)
                return
            }
        }

        let cleaned = trimmed.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        let r, g, b, a: UInt64
        if let int = UInt64(cleaned, radix: 16) {
            switch cleaned.count {
            case 3:
                let r4 = (int >> 8) & 0xF
                let g4 = (int >> 4) & 0xF
                let b4 = int & 0xF
                (r, g, b, a) = (r4 * 17, g4 * 17, b4 * 17, 255)
            case 6:
                (r, g, b, a) = ((int >> 16) & 0xFF, (int >> 8) & 0xFF, int & 0xFF, 255)
            case 8:
                (r, g, b, a) = ((int >> 24) & 0xFF, (int >> 16) & 0xFF, (int >> 8) & 0xFF, int & 0xFF)
            default:
                (r, g, b, a) = (59, 130, 246, 255) // Default #3B82F6
            }
        } else {
            (r, g, b, a) = (59, 130, 246, 255) // Default #3B82F6
        }

        self.init(
            .sRGB,
            red: Double(r) / 255.0,
            green: Double(g) / 255.0,
            blue: Double(b) / 255.0,
            opacity: Double(a) / 255.0
        )
    }

    init(hex: String) {
        self.init(cssColor: hex)
    }

    private static func parseCSSColorChannel(_ token: String) -> Double? {
        if token.hasSuffix("%") {
            guard let pct = Double(token.dropLast()), pct.isFinite else { return nil }
            return min(1.0, max(0.0, pct / 100.0))
        }
        guard let value = Double(token), value.isFinite else { return nil }
        return min(1.0, max(0.0, value / 255.0))
    }

    private static func parseCSSAlphaChannel(_ token: String) -> Double? {
        if token.hasSuffix("%") {
            guard let pct = Double(token.dropLast()), pct.isFinite else { return nil }
            return min(1.0, max(0.0, pct / 100.0))
        }
        guard let value = Double(token), value.isFinite else { return nil }
        return min(1.0, max(0.0, value))
    }
}

@MainActor
public final class OverlayViewModel: ObservableObject {
    @Published public var annotations: [OverlayAnnotation] = []
    @Published public var cursorPosition: CGPoint?
    @Published public var cursorTrail: [CGPoint] = []
    @Published public var isAgentActing: Bool = false
    @Published public var hoveredAnnotationId: String?

    public func updateCursor(_ point: CGPoint?) {
        cursorPosition = point
        guard let point else {
            cursorTrail.removeAll()
            return
        }
        cursorTrail.append(point)
        if cursorTrail.count > 16 {
            cursorTrail.removeFirst(cursorTrail.count - 16)
        }
    }
}

private final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        level = .screenSaver
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        ignoresMouseEvents = true
        acceptsMouseMovedEvents = true
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
    }
}

private final class EventMonitorTokenBox: @unchecked Sendable {
    let token: Any
    init(_ token: Any) {
        self.token = token
    }
}

/// Thread-safe holder so `OverlayWindowController.deinit` (nonisolated in Swift 5.9)
/// can cleanly remove `NotificationCenter` observers and `NSEvent` monitors.
private final class OverlayCleanupBox: @unchecked Sendable {
    private let lock = NSLock()
    private var screenObserver: NSObjectProtocol?
    private var globalMonitor: EventMonitorTokenBox?
    private var localMonitor: EventMonitorTokenBox?

    func setScreenObserver(_ observer: NSObjectProtocol?) {
        lock.lock()
        let previous = screenObserver
        screenObserver = observer
        lock.unlock()
        if let previous {
            NotificationCenter.default.removeObserver(previous)
        }
    }

    func setMonitors(global: Any?, local: Any?) {
        lock.lock()
        let prevGlobal = globalMonitor
        let prevLocal = localMonitor
        globalMonitor = global.map(EventMonitorTokenBox.init)
        localMonitor = local.map(EventMonitorTokenBox.init)
        lock.unlock()
        Self.removeMonitorBoxes(global: prevGlobal, local: prevLocal)
    }

    func cleanup() {
        lock.lock()
        let observer = screenObserver
        let gMon = globalMonitor
        let lMon = localMonitor
        screenObserver = nil
        globalMonitor = nil
        localMonitor = nil
        lock.unlock()

        if let observer {
            NotificationCenter.default.removeObserver(observer)
        }
        Self.removeMonitorBoxes(global: gMon, local: lMon)
    }

    private static func removeMonitorBoxes(global: EventMonitorTokenBox?, local: EventMonitorTokenBox?) {
        guard global != nil || local != nil else { return }
        if Thread.isMainThread {
            if let global { NSEvent.removeMonitor(global.token) }
            if let local { NSEvent.removeMonitor(local.token) }
        } else {
            DispatchQueue.main.async {
                if let global { NSEvent.removeMonitor(global.token) }
                if let local { NSEvent.removeMonitor(local.token) }
            }
        }
    }

    deinit {
        cleanup()
    }
}

@MainActor
public final class OverlayWindowController {
    private struct ManagedOverlay {
        let displayId: CGDirectDisplayID
        let displayFrameCG: CGRect
        let panel: OverlayPanel
    }

    private let ipcClient: DaemonIPCClient
    private let viewModel = OverlayViewModel()
    private var overlays: [ManagedOverlay] = []
    private var cancellables: Set<AnyCancellable> = []
    nonisolated private let hasActiveAnnotationsFlag = OSAllocatedUnfairLock(initialState: false)
    nonisolated private let cleanupBox = OverlayCleanupBox()

    public init(ipcClient: DaemonIPCClient) {
        self.ipcClient = ipcClient
        bindIPCState()
        rebuildOverlays()

        let observer = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.rebuildOverlays()
            }
        }
        cleanupBox.setScreenObserver(observer)

        // Keep full-screen overlays 100% click-through except when hovering an interactive dismiss/checklist control.
        // Gate mouse-move Task creation on `hasActiveAnnotationsFlag` so idle screens incur zero Task churn.
        let activeFlag = hasActiveAnnotationsFlag
        let globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: .mouseMoved) { [weak self, activeFlag] _ in
            guard activeFlag.withLock({ $0 }) else { return }
            Task { @MainActor [weak self] in
                self?.updateMousePassthroughForHover()
            }
        }
        let localMonitor = NSEvent.addLocalMonitorForEvents(matching: .mouseMoved) { [weak self, activeFlag] event in
            if activeFlag.withLock({ $0 }) {
                Task { @MainActor [weak self] in
                    self?.updateMousePassthroughForHover()
                }
            }
            return event
        }
        cleanupBox.setMonitors(global: globalMonitor, local: localMonitor)
    }

    deinit {
        cleanupBox.cleanup()
    }

    public func teardown() {
        hasActiveAnnotationsFlag.withLock { $0 = false }
        cleanupBox.cleanup()
        cancellables.removeAll()
        closeAll()
    }

    public func closeAll() {
        for overlay in overlays {
            overlay.panel.orderOut(nil)
            overlay.panel.close()
        }
        overlays.removeAll()
    }

    private func bindIPCState() {
        ipcClient.$activeAnnotations
            .receive(on: DispatchQueue.main)
            .sink { [weak self] annotations in
                guard let self else { return }
                self.hasActiveAnnotationsFlag.withLock { $0 = !annotations.isEmpty }
                self.viewModel.annotations = annotations
                self.updateMousePassthroughForHover()
            }
            .store(in: &cancellables)

        ipcClient.$liveCursorPosition
            .receive(on: DispatchQueue.main)
            .sink { [weak self] point in
                self?.viewModel.updateCursor(point)
            }
            .store(in: &cancellables)

        ipcClient.$daemonState
            .receive(on: DispatchQueue.main)
            .sink { [weak self] state in
                guard let self else { return }
                let acting = (state == .acting)
                self.viewModel.isAgentActing = acting
                if !acting {
                    self.viewModel.updateCursor(nil)
                }
            }
            .store(in: &cancellables)
    }

    public func rebuildOverlays() {
        closeAll()

        let screens = NSScreen.screens
        guard !screens.isEmpty else { return }

        let primaryScreen = screens.first(where: { $0.frame.origin == .zero }) ?? screens[0]
        let primaryHeight = primaryScreen.frame.height

        for screen in screens {
            guard let screenNum = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
                continue
            }
            let displayId = CGDirectDisplayID(screenNum.uint32Value)
            let appKitFrame = screen.frame
            let cgFrame = CGRect(
                x: appKitFrame.origin.x,
                y: primaryHeight - (appKitFrame.origin.y + appKitFrame.height),
                width: appKitFrame.width,
                height: appKitFrame.height
            )

            let panel = OverlayPanel(contentRect: appKitFrame)
            let rootView = OverlayCanvasView(
                displayFrameCG: cgFrame,
                viewModel: viewModel,
                onDismissAnnotation: { [weak self] id in
                    self?.ipcClient.clearAnnotation(id: id)
                },
                onToggleChecklistItem: { [weak self] annotationId, itemId in
                    self?.ipcClient.toggleChecklistItem(annotationId: annotationId, itemId: itemId)
                }
            )
            let hosting = NSHostingView(rootView: rootView)
            hosting.frame = NSRect(origin: .zero, size: appKitFrame.size)
            hosting.autoresizingMask = [.width, .height]
            panel.contentView = hosting
            panel.setFrame(appKitFrame, display: true)
            panel.orderFrontRegardless()

            overlays.append(
                ManagedOverlay(displayId: displayId, displayFrameCG: cgFrame, panel: panel)
            )
        }
    }

    private func updateMousePassthroughForHover() {
        guard !viewModel.annotations.isEmpty else {
            if viewModel.hoveredAnnotationId != nil {
                viewModel.hoveredAnnotationId = nil
            }
            for overlay in overlays {
                overlay.panel.ignoresMouseEvents = true
            }
            return
        }

        let cursorCG = CGEvent(source: nil)?.location ?? .zero

        // Track hovered annotation (broad region) so hover-to-dismiss X buttons appear smoothly.
        let newHoveredId = viewModel.annotations.last(where: { annotation in
            hoverRevealRectCG(for: annotation).contains(cursorCG)
        })?.id
        if viewModel.hoveredAnnotationId != newHoveredId {
            viewModel.hoveredAnnotationId = newHoveredId
        }

        // Only flip `ignoresMouseEvents = false` over actual clickable badges/cards,
        // keeping the interior of box/circle teaching highlights click-through.
        let interactiveRects = viewModel.annotations.compactMap { interactiveHitRectCG(for: $0) }

        for overlay in overlays {
            let hoveringInteractive = interactiveRects.contains { rect in
                rect.intersects(overlay.displayFrameCG) && rect.contains(cursorCG)
            }
            overlay.panel.ignoresMouseEvents = !hoveringInteractive
        }
    }

    private func hoverRevealRectCG(for annotation: OverlayAnnotation) -> CGRect {
        switch annotation.kind {
        case .checklist:
            let width = annotation.width ?? 285
            let estimatedHeight = Double((annotation.items?.count ?? 1) * 30 + 74)
            return CGRect(x: annotation.x, y: annotation.y, width: width, height: estimatedHeight)
                .insetBy(dx: -8, dy: -8)
        case .label:
            let width = annotation.width ?? 280
            let height = annotation.height ?? 42
            return CGRect(x: annotation.x, y: annotation.y, width: width, height: height)
                .insetBy(dx: -8, dy: -8)
        case .box:
            let w = annotation.width ?? 120
            let h = annotation.height ?? 44
            return CGRect(x: annotation.x - 10, y: annotation.y - 32, width: w + 20, height: h + 42)
        case .circle:
            let w = annotation.width ?? 64
            let h = annotation.height ?? w
            let left = annotation.x - w / 2.0
            let top = annotation.y - h / 2.0
            return CGRect(x: left - 10, y: top - 32, width: w + 20, height: h + 42)
        case .arrow:
            let anchor = arrowBadgeAnchorCG(for: annotation)
            return CGRect(x: anchor.x - 90, y: anchor.y - 24, width: 180, height: 48)
        case .cursorPoint:
            return CGRect(x: annotation.x - 24, y: annotation.y - 24, width: 48, height: 48)
        }
    }

    private func interactiveHitRectCG(for annotation: OverlayAnnotation) -> CGRect? {
        guard annotation.dismissible || annotation.kind == .checklist else { return nil }
        switch annotation.kind {
        case .checklist:
            let width = annotation.width ?? 285
            let estimatedHeight = Double((annotation.items?.count ?? 1) * 30 + 74)
            return CGRect(x: annotation.x, y: annotation.y, width: width, height: estimatedHeight)
        case .label:
            let width = annotation.width ?? 280
            let height = annotation.height ?? 42
            return CGRect(x: annotation.x, y: annotation.y, width: width, height: height)
        case .box:
            let w = annotation.width ?? 120
            let badgeWidth = max(130.0, min(w + 24.0, 260.0))
            return CGRect(x: annotation.x - 4, y: annotation.y - 30, width: badgeWidth, height: 30)
        case .circle:
            let w = annotation.width ?? 64
            let h = annotation.height ?? w
            let left = annotation.x - w / 2.0
            let top = annotation.y - h / 2.0
            let badgeWidth = max(130.0, min(w + 24.0, 260.0))
            return CGRect(x: left - 4, y: top - 30, width: badgeWidth, height: 30)
        case .arrow:
            let anchor = arrowBadgeAnchorCG(for: annotation)
            return CGRect(x: anchor.x - 70, y: anchor.y - 16, width: 140, height: 32)
        case .cursorPoint:
            return nil
        }
    }

    private func arrowBadgeAnchorCG(for annotation: OverlayAnnotation) -> CGPoint {
        let start = CGPoint(x: annotation.x, y: annotation.y)
        let end = CGPoint(x: annotation.toX ?? (annotation.x + 80), y: annotation.toY ?? annotation.y)
        let control = OverlayCanvasGeometry.arrowControlPoint(from: start, to: end)
        return OverlayCanvasGeometry.quadraticPoint(t: 0.5, p0: start, p1: control, p2: end)
    }
}

// MARK: - Shared Curve Geometry

private enum OverlayCanvasGeometry {
    static func arrowControlPoint(from start: CGPoint, to end: CGPoint) -> CGPoint {
        let dx = end.x - start.x
        let dy = end.y - start.y
        let distance = hypot(dx, dy)
        guard distance > 8 else {
            return CGPoint(x: (start.x + end.x) * 0.5, y: (start.y + end.y) * 0.5)
        }
        let arcOffset = min(44.0, distance * 0.16)
        let perpX = -dy / distance
        let perpY = dx / distance
        return CGPoint(
            x: (start.x + end.x) * 0.5 + perpX * arcOffset,
            y: (start.y + end.y) * 0.5 + perpY * arcOffset
        )
    }

    static func quadraticPoint(t: CGFloat, p0: CGPoint, p1: CGPoint, p2: CGPoint) -> CGPoint {
        let u = 1.0 - t
        let x = u * u * p0.x + 2.0 * u * t * p1.x + t * t * p2.x
        let y = u * u * p0.y + 2.0 * u * t * p1.y + t * t * p2.y
        return CGPoint(x: x, y: y)
    }
}

// MARK: - SwiftUI Overlay Canvas

private struct OverlayCanvasView: View {
    let displayFrameCG: CGRect
    @ObservedObject var viewModel: OverlayViewModel
    let onDismissAnnotation: (String) -> Void
    let onToggleChecklistItem: (String, String) -> Void

    private var visibleAnnotations: [OverlayAnnotation] {
        if viewModel.isAgentActing {
            return viewModel.annotations
        }
        // Never leave transient cursor_point ripples lingering on screen once the agent is idle.
        return viewModel.annotations.filter { $0.kind != .cursorPoint }
    }

    private var shouldAnimateVectors: Bool {
        !visibleAnnotations.isEmpty || (viewModel.isAgentActing && viewModel.cursorPosition != nil)
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            // Animated vector layer (0% CPU when no annotations or agent cursor are active).
            TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: !shouldAnimateVectors)) { timeline in
                let elapsed = timeline.date.timeIntervalSinceReferenceDate
                Canvas { context, _ in
                    if viewModel.isAgentActing {
                        drawCursorTrail(in: &context)
                    }
                    for annotation in visibleAnnotations {
                        drawVectorAnnotation(annotation, elapsed: elapsed, in: &context)
                    }
                }
            }
            .allowsHitTesting(false)

            // Flying blue OpenSkydive agent cursor head (only while actively executing an action).
            if viewModel.isAgentActing,
               let cursor = viewModel.cursorPosition,
               displayFrameCG.contains(cursor)
            {
                let local = toLocal(cursor)
                FlyingCursorIndicator()
                    .position(x: local.x, y: local.y)
                    .allowsHitTesting(false)
            }

            // Interactive HUD annotations (labels, checklists, labeled badges with hover-to-dismiss X).
            ForEach(visibleAnnotations) { annotation in
                overlayCard(for: annotation)
            }
        }
        .frame(width: displayFrameCG.width, height: displayFrameCG.height, alignment: .topLeading)
        .background(Color.clear)
    }

    private func toLocal(_ cgPoint: CGPoint) -> CGPoint {
        CGPoint(
            x: cgPoint.x - displayFrameCG.origin.x,
            y: cgPoint.y - displayFrameCG.origin.y
        )
    }

    private func drawCursorTrail(in context: inout GraphicsContext) {
        let points = viewModel.cursorTrail.filter { displayFrameCG.contains($0) }.map(toLocal)
        guard points.count >= 2 else { return }

        for index in 1 ..< points.count {
            let progress = Double(index) / Double(points.count)
            var segment = Path()
            segment.move(to: points[index - 1])
            segment.addLine(to: points[index])
            context.stroke(
                segment,
                with: .color(Color(hex: "#3B82F6").opacity(progress * 0.7)),
                style: StrokeStyle(lineWidth: CGFloat(1.5 + progress * 3.2), lineCap: .round)
            )
        }
    }

    private func drawVectorAnnotation(
        _ annotation: OverlayAnnotation,
        elapsed: TimeInterval,
        in context: inout GraphicsContext
    ) {
        let accent = Color(hex: annotation.color)
        let origin = toLocal(CGPoint(x: annotation.x, y: annotation.y))

        // Periodic animation phases (0...1).
        let pulsePhase = (elapsed * 0.85).truncatingRemainder(dividingBy: 1.0)
        let breathe = 0.5 + 0.5 * sin(elapsed * 3.2)

        switch annotation.kind {
        case .cursorPoint:
            let rippleRadius = 14.0 + pulsePhase * 18.0
            let rippleRect = CGRect(
                x: origin.x - rippleRadius,
                y: origin.y - rippleRadius,
                width: rippleRadius * 2.0,
                height: rippleRadius * 2.0
            )
            context.stroke(
                Path(ellipseIn: rippleRect),
                with: .color(accent.opacity((1.0 - pulsePhase) * 0.7)),
                style: StrokeStyle(lineWidth: 2.0)
            )

            let outer = CGRect(x: origin.x - 16, y: origin.y - 16, width: 32, height: 32)
            let inner = CGRect(x: origin.x - 5, y: origin.y - 5, width: 10, height: 10)
            context.fill(Path(ellipseIn: outer), with: .color(accent.opacity(0.24)))
            context.stroke(Path(ellipseIn: outer), with: .color(accent), lineWidth: 2.2)
            context.fill(Path(ellipseIn: inner), with: .color(accent))

        case .circle:
            let w = annotation.width ?? 64
            let h = annotation.height ?? w
            let baseRect = CGRect(
                x: origin.x - w / 2.0,
                y: origin.y - h / 2.0,
                width: w,
                height: h
            )

            // Expanding pulsing radar ring.
            let expand = CGFloat(pulsePhase * 14.0)
            let pulseRect = baseRect.insetBy(dx: -expand, dy: -expand)
            context.stroke(
                Path(ellipseIn: pulseRect),
                with: .color(accent.opacity((1.0 - pulsePhase) * 0.65)),
                style: StrokeStyle(lineWidth: 2.2)
            )

            // Subtle breathing halo + crisp inner highlight.
            let haloRect = baseRect.insetBy(dx: -3.0, dy: -3.0)
            context.stroke(
                Path(ellipseIn: haloRect),
                with: .color(accent.opacity(0.25 + breathe * 0.25)),
                style: StrokeStyle(lineWidth: 5.0)
            )
            let basePath = Path(ellipseIn: baseRect)
            context.fill(basePath, with: .color(accent.opacity(0.10 + breathe * 0.08)))
            context.stroke(basePath, with: .color(accent), style: StrokeStyle(lineWidth: 2.6))

        case .box:
            let w = annotation.width ?? 120
            let h = annotation.height ?? 44
            let rect = CGRect(x: origin.x, y: origin.y, width: w, height: h)
            let rounded = Path(roundedRect: rect, cornerRadius: 9)

            // Soft animated glow halo + tinted interior + crisp outline.
            let halo = Path(roundedRect: rect.insetBy(dx: -2.5, dy: -2.5), cornerRadius: 11)
            context.stroke(
                halo,
                with: .color(accent.opacity(0.22 + breathe * 0.22)),
                style: StrokeStyle(lineWidth: 5.0)
            )
            context.fill(rounded, with: .color(accent.opacity(0.10 + breathe * 0.06)))
            context.stroke(rounded, with: .color(accent), style: StrokeStyle(lineWidth: 2.4))

            // Corner reticle brackets for crisp visual grounding.
            drawCornerBrackets(for: rect, color: Color.white.opacity(0.85), in: &context)

        case .arrow:
            let targetCG = CGPoint(
                x: annotation.toX ?? (annotation.x + 80),
                y: annotation.toY ?? annotation.y
            )
            let target = toLocal(targetCG)
            let control = OverlayCanvasGeometry.arrowControlPoint(from: origin, to: target)

            var curve = Path()
            curve.move(to: origin)
            curve.addQuadCurve(to: target, control: control)

            // Outer soft glow under-stroke.
            context.stroke(
                curve,
                with: .color(accent.opacity(0.32)),
                style: StrokeStyle(lineWidth: 7.0, lineCap: .round, lineJoin: .round)
            )
            // Primary smooth curve shaft.
            context.stroke(
                curve,
                with: .color(accent),
                style: StrokeStyle(lineWidth: 3.2, lineCap: .round, lineJoin: .round)
            )
            // Animated flowing highlight dashes along the curve direction.
            let dashPhase = CGFloat(-elapsed * 42.0)
            context.stroke(
                curve,
                with: .color(Color.white.opacity(0.65)),
                style: StrokeStyle(
                    lineWidth: 1.8,
                    lineCap: .round,
                    dash: [10, 14],
                    dashPhase: dashPhase
                )
            )

            // Origin dot.
            let startDot = CGRect(x: origin.x - 4, y: origin.y - 4, width: 8, height: 8)
            context.fill(Path(ellipseIn: startDot), with: .color(accent))

            // Tangent-aligned arrowhead at curve endpoint.
            let tangentX = target.x - control.x
            let tangentY = target.y - control.y
            let angle = atan2(tangentY, tangentX)
            let headLength: CGFloat = 15.5
            let spread: CGFloat = .pi / 6.2
            let p1 = CGPoint(
                x: target.x - headLength * cos(angle - spread),
                y: target.y - headLength * sin(angle - spread)
            )
            let p2 = CGPoint(
                x: target.x - headLength * cos(angle + spread),
                y: target.y - headLength * sin(angle + spread)
            )
            let notch = CGPoint(
                x: target.x - (headLength * 0.72) * cos(angle),
                y: target.y - (headLength * 0.72) * sin(angle)
            )
            var head = Path()
            head.move(to: target)
            head.addLine(to: p1)
            head.addLine(to: notch)
            head.addLine(to: p2)
            head.closeSubpath()
            context.fill(head, with: .color(accent))
            context.stroke(head, with: .color(Color.white.opacity(0.75)), lineWidth: 1.0)

        case .label, .checklist:
            break
        }
    }

    private func drawCornerBrackets(for rect: CGRect, color: Color, in context: inout GraphicsContext) {
        let len = min(12.0, min(rect.width, rect.height) * 0.28)
        guard len >= 4 else { return }
        let insetRect = rect.insetBy(dx: 2, dy: 2)
        var path = Path()

        // Top-left
        path.move(to: CGPoint(x: insetRect.minX, y: insetRect.minY + len))
        path.addLine(to: CGPoint(x: insetRect.minX, y: insetRect.minY))
        path.addLine(to: CGPoint(x: insetRect.minX + len, y: insetRect.minY))

        // Top-right
        path.move(to: CGPoint(x: insetRect.maxX - len, y: insetRect.minY))
        path.addLine(to: CGPoint(x: insetRect.maxX, y: insetRect.minY))
        path.addLine(to: CGPoint(x: insetRect.maxX, y: insetRect.minY + len))

        // Bottom-left
        path.move(to: CGPoint(x: insetRect.minX, y: insetRect.maxY - len))
        path.addLine(to: CGPoint(x: insetRect.minX, y: insetRect.maxY))
        path.addLine(to: CGPoint(x: insetRect.minX + len, y: insetRect.maxY))

        // Bottom-right
        path.move(to: CGPoint(x: insetRect.maxX - len, y: insetRect.maxY))
        path.addLine(to: CGPoint(x: insetRect.maxX, y: insetRect.maxY))
        path.addLine(to: CGPoint(x: insetRect.maxX, y: insetRect.maxY - len))

        context.stroke(path, with: .color(color), style: StrokeStyle(lineWidth: 1.8, lineCap: .round, lineJoin: .round))
    }

    @ViewBuilder
    private func overlayCard(for annotation: OverlayAnnotation) -> some View {
        let anchorCG = CGPoint(x: annotation.x, y: annotation.y)
        if displayFrameCG.contains(anchorCG) {
            let local = toLocal(anchorCG)
            let accent = Color(cssColor: annotation.color)
            let isHovered = (viewModel.hoveredAnnotationId == annotation.id)
            let customBg: Color = annotation.backgroundColor
                .map { bg in
                    let lowered = bg.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    let hasExplicitAlpha = lowered.hasPrefix("rgba(")
                        || (lowered.hasPrefix("#") && lowered.count == 9)
                    let parsed = Color(cssColor: bg)
                    return hasExplicitAlpha ? parsed : parsed.opacity(0.92)
                }
                ?? Color(red: 0.07, green: 0.08, blue: 0.12).opacity(0.88)

            switch annotation.kind {
            case .label:
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(accent)
                        .frame(width: 3.5, height: 16)

                    Text(annotation.text ?? "")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundColor(.white)
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)

                    if annotation.dismissible {
                        DismissAnnotationButton(
                            isHighlighted: isHovered,
                            action: { onDismissAnnotation(annotation.id) }
                        )
                    }
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 7)
                .frame(maxWidth: annotation.width ?? 280, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 10)
                        .fill(customBg)
                        .overlay(
                            RoundedRectangle(cornerRadius: 10)
                                .stroke(accent.opacity(isHovered ? 0.95 : 0.72), lineWidth: isHovered ? 1.5 : 1.0)
                        )
                        .shadow(color: Color.black.opacity(0.35), radius: 10, y: 4)
                )
                .offset(x: local.x, y: local.y)

            case .checklist:
                let items = annotation.items ?? []
                let checkedCount = items.filter(\.checked).count
                let progress = items.isEmpty ? 0.0 : Double(checkedCount) / Double(items.count)

                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        Image(systemName: "checklist")
                            .font(.system(size: 12, weight: .bold))
                            .foregroundColor(accent)

                        Text(annotation.text ?? "Checklist")
                            .font(.system(size: 12.5, weight: .bold))
                            .foregroundColor(.white)
                            .lineLimit(1)

                        Spacer()

                        if !items.isEmpty {
                            Text("\(checkedCount)/\(items.count)")
                                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                .foregroundColor(.white.opacity(0.8))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(Color.white.opacity(0.12)))
                        }

                        if annotation.dismissible {
                            DismissAnnotationButton(
                                isHighlighted: isHovered,
                                action: { onDismissAnnotation(annotation.id) }
                            )
                        }
                    }

                    if !items.isEmpty {
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Capsule()
                                    .fill(Color.white.opacity(0.12))
                                    .frame(height: 3)
                                Capsule()
                                    .fill(checkedCount == items.count ? Color(hex: "#22C55E") : accent)
                                    .frame(width: max(0, geo.size.width * progress), height: 3)
                                    .animation(.easeOut(duration: 0.2), value: progress)
                            }
                        }
                        .frame(height: 3)
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(items) { item in
                            Button {
                                onToggleChecklistItem(annotation.id, item.id)
                            } label: {
                                HStack(alignment: .top, spacing: 8) {
                                    Image(systemName: item.checked ? "checkmark.circle.fill" : "circle")
                                        .font(.system(size: 14, weight: .semibold))
                                        .foregroundColor(item.checked ? Color(hex: "#22C55E") : accent)
                                    Text(item.text)
                                        .font(.system(size: 12, weight: .medium))
                                        .foregroundColor(.white.opacity(item.checked ? 0.55 : 0.95))
                                        .strikethrough(item.checked)
                                        .multilineTextAlignment(.leading)
                                    Spacer(minLength: 0)
                                }
                                .padding(.vertical, 2)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(12)
                .frame(width: annotation.width ?? 285, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 12)
                        .fill(customBg)
                        .overlay(
                            RoundedRectangle(cornerRadius: 12)
                                .stroke(accent.opacity(isHovered ? 0.95 : 0.68), lineWidth: isHovered ? 1.5 : 1.2)
                        )
                        .shadow(color: Color.black.opacity(0.42), radius: 14, y: 6)
                )
                .offset(x: local.x, y: local.y)

            case .box, .circle:
                let hasLabel = !(annotation.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                if hasLabel || annotation.dismissible {
                    let badgeOrigin: CGPoint = {
                        if annotation.kind == .circle {
                            let w = annotation.width ?? 64
                            let h = annotation.height ?? w
                            return CGPoint(
                                x: max(2, local.x - w / 2.0),
                                y: max(2, local.y - h / 2.0 - 26)
                            )
                        } else {
                            return CGPoint(
                                x: local.x,
                                y: max(2, local.y - 26)
                            )
                        }
                    }()

                    HStack(spacing: 6) {
                        if let text = annotation.text, !text.isEmpty {
                            Text(text)
                                .font(.system(size: 11, weight: .bold))
                                .foregroundColor(.white)
                                .lineLimit(1)
                        }
                        if annotation.dismissible {
                            DismissAnnotationButton(
                                isHighlighted: isHovered,
                                action: { onDismissAnnotation(annotation.id) }
                            )
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3.5)
                    .background(
                        Capsule()
                            .fill(accent.opacity(0.94))
                            .shadow(color: Color.black.opacity(0.32), radius: 6, y: 2)
                    )
                    .opacity(hasLabel || isHovered ? 1.0 : 0.72)
                    .animation(.easeOut(duration: 0.15), value: isHovered)
                    .offset(x: badgeOrigin.x, y: badgeOrigin.y)
                }

            case .arrow:
                let hasLabel = !(annotation.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                if hasLabel || (annotation.dismissible && isHovered) {
                    let endLocal = toLocal(CGPoint(
                        x: annotation.toX ?? (annotation.x + 80),
                        y: annotation.toY ?? annotation.y
                    ))
                    let ctrl = OverlayCanvasGeometry.arrowControlPoint(from: local, to: endLocal)
                    let mid = OverlayCanvasGeometry.quadraticPoint(t: 0.5, p0: local, p1: ctrl, p2: endLocal)

                    HStack(spacing: 5) {
                        if let text = annotation.text, !text.isEmpty {
                            Text(text)
                                .font(.system(size: 11, weight: .bold))
                                .foregroundColor(.white)
                                .lineLimit(1)
                        }
                        if annotation.dismissible {
                            DismissAnnotationButton(
                                isHighlighted: isHovered,
                                action: { onDismissAnnotation(annotation.id) }
                            )
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(
                        Capsule()
                            .fill(customBg)
                            .overlay(Capsule().stroke(accent.opacity(0.85), lineWidth: 1.0))
                            .shadow(color: Color.black.opacity(0.32), radius: 6, y: 2)
                    )
                    .position(x: mid.x, y: mid.y)
                }

            case .cursorPoint:
                EmptyView()
            }
        }
    }
}

private struct DismissAnnotationButton: View {
    let isHighlighted: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.system(size: 8.5, weight: .black))
                .foregroundColor(.white)
                .frame(width: 16, height: 16)
                .background(
                    Circle()
                        .fill(isHighlighted ? Color.red.opacity(0.88) : Color.white.opacity(0.20))
                )
        }
        .buttonStyle(.plain)
        .help("Dismiss annotation")
        .scaleEffect(isHighlighted ? 1.08 : 0.96)
        .animation(.easeOut(duration: 0.14), value: isHighlighted)
    }
}

private struct FlyingCursorIndicator: View {
    @State private var pulse = false

    var body: some View {
        ZStack {
            Circle()
                .fill(Color(hex: "#3B82F6").opacity(0.28))
                .frame(width: 28, height: 28)
                .scaleEffect(pulse ? 1.18 : 0.92)
                .animation(.easeInOut(duration: 0.7).repeatForever(autoreverses: true), value: pulse)
            Circle()
                .stroke(Color.white, lineWidth: 2)
                .background(Circle().fill(Color(hex: "#2563EB")))
                .frame(width: 12, height: 12)
                .shadow(color: Color(hex: "#3B82F6").opacity(0.85), radius: 6)
        }
        .onAppear { pulse = true }
    }
}
