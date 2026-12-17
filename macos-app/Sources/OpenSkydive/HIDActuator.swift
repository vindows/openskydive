import AppKit
import ApplicationServices
import AVFoundation
import Carbon.HIToolbox
import CoreGraphics
import Foundation

public enum HIDActuatorError: LocalizedError {
    case abortedByHumanTakeover
    case accessibilityPermissionRequired
    case eventCreationFailed(String)
    case unsupportedHotkey(String)
    case invalidURL(String)
    case applicationNotFound(String)
    case shellExecutionFailed(Int32, String)
    case appleScriptFailed(String)

    public var errorDescription: String? {
        switch self {
        case .abortedByHumanTakeover:
            return "Action aborted immediately due to human takeover."
        case .accessibilityPermissionRequired:
            return "Accessibility permission is required to click or type. Enable OpenSkydive in System Settings → Privacy & Security → Accessibility."
        case let .eventCreationFailed(detail):
            return "Failed to synthesize CGEvent: \(detail)"
        case let .unsupportedHotkey(key):
            return "Unsupported virtual key in hotkey sequence: \(key)"
        case let .invalidURL(url):
            return "Invalid URL: \(url)"
        case let .applicationNotFound(name):
            return "Could not locate or activate application: \(name)"
        case let .shellExecutionFailed(code, output):
            return "Shell command exited with status \(code): \(output)"
        case let .appleScriptFailed(message):
            return "AppleScript error: \(message)"
        }
    }
}

private final class SyntheticMouseTracker: @unchecked Sendable {
    private struct Sample {
        let point: CGPoint
        let timestamp: CFAbsoluteTime
    }

    private let lock = NSLock()
    private var samples: [Sample] = []
    private let maxSamples = 48
    private let echoWindowSeconds: CFAbsoluteTime = 0.45

    func record(point: CGPoint) {
        let now = CFAbsoluteTimeGetCurrent()
        lock.lock()
        samples.append(Sample(point: point, timestamp: now))
        if samples.count > maxSamples {
            samples.removeFirst(samples.count - maxSamples)
        }
        lock.unlock()
    }

    func isLikelyEcho(at location: CGPoint, now: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()) -> Bool {
        lock.lock()
        samples.removeAll { (now - $0.timestamp) > echoWindowSeconds }
        let recent = samples
        lock.unlock()

        guard !recent.isEmpty else {
            return false
        }

        for sample in recent {
            if hypot(location.x - sample.point.x, location.y - sample.point.y) <= 44.0 {
                return true
            }
        }

        if recent.count >= 2 {
            for idx in 1 ..< recent.count {
                let a = recent[idx - 1].point
                let b = recent[idx].point
                let minX = min(a.x, b.x) - 28.0
                let maxX = max(a.x, b.x) + 28.0
                let minY = min(a.y, b.y) - 28.0
                let maxY = max(a.y, b.y) + 28.0
                if location.x >= minX && location.x <= maxX && location.y >= minY && location.y <= maxY {
                    return true
                }
            }
        }
        return false
    }
}

public final class HIDActuator: @unchecked Sendable {
    /// ASCII "SKYD" — stamped onto every synthetic CGEvent so `HumanTakeoverMonitor` ignores our own input.
    public static let syntheticEventTag: Int64 = 0x534B5944
    private static let syntheticMouseTracker = SyntheticMouseTracker()

    public static func isLikelySyntheticMouseEcho(at location: CGPoint) -> Bool {
        syntheticMouseTracker.isLikelyEcho(at: location)
    }

    private let abortLock = NSLock()
    private var aborted: Bool = false
    private let axNodesLock = NSLock()
    private var latestAXNodesById: [String: AXNode] = [:]
    private let speechSynthesizer = AVSpeechSynthesizer()

    public var onCursorMoved: (@Sendable (CGPoint) -> Void)?

    public init() {}

    public func updateAXNodes(_ nodes: [AXNode]) {
        var map: [String: AXNode] = [:]
        map.reserveCapacity(nodes.count)
        for node in nodes {
            map[node.id] = node
        }
        axNodesLock.lock()
        latestAXNodesById = map
        axNodesLock.unlock()
    }

    public func resetAbort() {
        abortLock.lock()
        aborted = false
        abortLock.unlock()
    }

    public func requestImmediateAbort() {
        abortLock.lock()
        aborted = true
        abortLock.unlock()
    }

    public var isAborted: Bool {
        abortLock.lock()
        defer { abortLock.unlock() }
        return aborted
    }

    private func ensureNotAborted() throws {
        if isAborted || Task.isCancelled {
            throw HIDActuatorError.abortedByHumanTakeover
        }
    }

    // MARK: - Unified Action Dispatcher

    public func execute(
        action: AgentAction,
        defaultSpeed: CursorSpeed = .balanced,
        axNodes: [AXNode]? = nil
    ) async throws {
        try ensureNotAborted()

        switch action {
        case let .click(x, y, button, clicks, _, _, speed):
            try await performClick(
                at: CGPoint(x: x, y: y),
                button: button,
                clicks: clicks,
                speed: speed ?? defaultSpeed
            )

        case let .move(x, y, speed):
            try await moveCursorSmoothly(
                to: CGPoint(x: x, y: y),
                speed: speed ?? defaultSpeed,
                isDragging: false
            )

        case let .drag(fromX, fromY, toX, toY, speed):
            try await performDrag(
                from: CGPoint(x: fromX, y: fromY),
                to: CGPoint(x: toX, y: toY),
                speed: speed ?? defaultSpeed
            )

        case let .scroll(x, y, deltaX, deltaY):
            try await performScroll(at: CGPoint(x: x, y: y), deltaX: deltaX, deltaY: deltaY)

        case let .type(text, submit, axNodeId):
            try await performType(
                text: text,
                submit: submit,
                axNodeId: axNodeId,
                defaultSpeed: defaultSpeed,
                axNodes: axNodes
            )

        case let .hotkey(keys):
            try performHotkey(keys: keys)

        case let .focusApp(appName, bundleId):
            try await performFocusApp(appName: appName, bundleId: bundleId)

        case let .openUrl(url):
            try await performOpenURL(urlString: url)

        case let .wait(ms):
            let clampedMs = max(10, min(ms, 10_000))
            let stepMs = 20
            var remaining = clampedMs
            while remaining > 0 {
                try ensureNotAborted()
                let chunk = min(stepMs, remaining)
                try await Task.sleep(nanoseconds: UInt64(chunk) * 1_000_000)
                remaining -= chunk
            }

        case let .applescript(script):
            try await performAppleScript(script)

        case let .shell(command, cwd):
            try await performShell(command: command, cwd: cwd)

        case let .speak(text):
            await performSpeak(text)

        case .annotate, .done:
            break
        }
    }

    // MARK: - Cursor & Mouse Events

    public func currentCursorLocation() -> CGPoint {
        CGEvent(source: nil)?.location ?? .zero
    }

    public func moveCursorSmoothly(
        to target: CGPoint,
        speed: CursorSpeed,
        isDragging: Bool = false
    ) async throws {
        try ensureNotAborted()
        let start = currentCursorLocation()
        Self.syntheticMouseTracker.record(point: start)
        let eventType: CGEventType = isDragging ? .leftMouseDragged : .mouseMoved

        if speed == .instant {
            try postMouseEvent(type: eventType, at: target, button: .left, clickState: 0)
            onCursorMoved?(target)
            return
        }

        let (durationSec, steps): (Double, Int) = {
            switch speed {
            case .deliberate: return (0.42, 36)
            case .balanced: return (0.22, 22)
            case .fast: return (0.10, 12)
            case .instant: return (0.0, 1)
            }
        }()

        let dx = target.x - start.x
        let dy = target.y - start.y
        let distance = hypot(dx, dy)

        if distance < 2.0 {
            try postMouseEvent(type: eventType, at: target, button: .left, clickState: 0)
            onCursorMoved?(target)
            return
        }

        // Subtle perpendicular cubic Bézier arc for natural human-readable trajectory.
        let arcMagnitude = min(48.0, distance * 0.14)
        let perpX = -dy / distance
        let perpY = dx / distance

        let p1 = CGPoint(
            x: start.x + dx * 0.30 + perpX * arcMagnitude,
            y: start.y + dy * 0.30 + perpY * arcMagnitude
        )
        let p2 = CGPoint(
            x: start.x + dx * 0.72 + perpX * (arcMagnitude * 0.45),
            y: start.y + dy * 0.72 + perpY * (arcMagnitude * 0.45)
        )

        let stepDelayNs = UInt64((durationSec / Double(steps)) * 1_000_000_000)

        for step in 1 ... steps {
            try ensureNotAborted()
            let linearT = Double(step) / Double(steps)
            // Smoothstep ease-in-out
            let t = linearT * linearT * (3.0 - 2.0 * linearT)
            let point = cubicBezier(t: t, p0: start, p1: p1, p2: p2, p3: target)

            try postMouseEvent(type: eventType, at: point, button: .left, clickState: 0)
            onCursorMoved?(point)

            if step < steps && stepDelayNs > 0 {
                try await Task.sleep(nanoseconds: stepDelayNs)
            }
        }
    }

    private func performClick(
        at target: CGPoint,
        button: MouseButton,
        clicks: Int,
        speed: CursorSpeed
    ) async throws {
        try await moveCursorSmoothly(to: target, speed: speed, isDragging: false)
        try ensureNotAborted()

        let (downType, upType, cgButton): (CGEventType, CGEventType, CGMouseButton) = {
            switch button {
            case .left: return (.leftMouseDown, .leftMouseUp, .left)
            case .right: return (.rightMouseDown, .rightMouseUp, .right)
            case .middle: return (.otherMouseDown, .otherMouseUp, .center)
            }
        }()

        let clampedClicks = max(1, min(clicks, 3))
        for clickIndex in 1 ... clampedClicks {
            try ensureNotAborted()
            try postMouseEvent(type: downType, at: target, button: cgButton, clickState: Int64(clickIndex))
            try await Task.sleep(nanoseconds: 18_000_000)
            try postMouseEvent(type: upType, at: target, button: cgButton, clickState: Int64(clickIndex))
            if clickIndex < clampedClicks {
                try await Task.sleep(nanoseconds: 45_000_000)
            }
        }
    }

    private func performDrag(from start: CGPoint, to end: CGPoint, speed: CursorSpeed) async throws {
        try await moveCursorSmoothly(to: start, speed: speed, isDragging: false)
        try ensureNotAborted()
        try postMouseEvent(type: .leftMouseDown, at: start, button: .left, clickState: 1)
        try await Task.sleep(nanoseconds: 35_000_000)
        try await moveCursorSmoothly(to: end, speed: speed, isDragging: true)
        try ensureNotAborted()
        try postMouseEvent(type: .leftMouseUp, at: end, button: .left, clickState: 1)
    }

    private func performScroll(at point: CGPoint, deltaX: Double, deltaY: Double) async throws {
        try ensureAccessibilityPermission()
        try await moveCursorSmoothly(to: point, speed: .fast, isDragging: false)
        try ensureNotAborted()

        // Protocol semantics: positive deltaY scrolls down and positive deltaX scrolls right.
        // CoreGraphics scrollWheelEvent2 uses inverted signs: positive wheel1 scrolls up, positive wheel2 scrolls left.
        let clampedY = deltaY.isFinite ? max(-10_000.0, min(10_000.0, -deltaY)) : 0.0
        let clampedX = deltaX.isFinite ? max(-10_000.0, min(10_000.0, -deltaX)) : 0.0
        let wheel1 = Int32(clampedY.rounded())
        let wheel2 = Int32(clampedX.rounded())

        let source = CGEventSource(stateID: .hidSystemState)
        guard let event = CGEvent(
            scrollWheelEvent2Source: source,
            units: .pixel,
            wheelCount: 2,
            wheel1: wheel1,
            wheel2: wheel2,
            wheel3: 0
        ) else {
            throw HIDActuatorError.eventCreationFailed("scrollWheelEvent2Source")
        }

        tagAndPost(event)
    }

    // MARK: - Keyboard: Unicode Typing & Hotkeys

    private func resolveAXNodeCenter(for axNodeId: String, from overrideNodes: [AXNode]?) async -> CGPoint? {
        if let overrideNodes, let node = overrideNodes.first(where: { $0.id == axNodeId }) {
            return node.bounds.center.cgPoint
        }

        let cached = axNodesLock.withLock { latestAXNodesById[axNodeId] }
        if let cached {
            return cached.bounds.center.cgPoint
        }

        // Live fallback against the active non-self application if no cached snapshot contains this node ID.
        let liveTarget: (pid: pid_t, bundleId: String)? = await MainActor.run {
            guard let front = ActiveTargetAppTracker.shared.resolveTargetApplication(),
                  let bundleId = front.bundleIdentifier
            else {
                return nil
            }
            return (front.processIdentifier, bundleId)
        }
        guard let liveTarget else { return nil }
        let context = AXTreeCollector().collect(pid: liveTarget.pid, bundleId: liveTarget.bundleId)
        if !context.nodes.isEmpty {
            updateAXNodes(context.nodes)
        }
        return context.nodes.first(where: { $0.id == axNodeId })?.bounds.center.cgPoint
    }

    private func performType(
        text: String,
        submit: Bool,
        axNodeId: String?,
        defaultSpeed: CursorSpeed,
        axNodes: [AXNode]?
    ) async throws {
        try ensureAccessibilityPermission()
        if let axNodeId, !axNodeId.isEmpty,
           let targetCenter = await resolveAXNodeCenter(for: axNodeId, from: axNodes)
        {
            try await performClick(at: targetCenter, button: .left, clicks: 1, speed: defaultSpeed)
            try ensureNotAborted()
            try await Task.sleep(nanoseconds: 40_000_000)
        }

        let source = CGEventSource(stateID: .hidSystemState)

        for character in text {
            try ensureNotAborted()

            if character == "\n" || character == "\r" {
                try postKey(keyCode: CGKeyCode(kVK_Return), flags: [], source: source)
                try await Task.sleep(nanoseconds: 12_000_000)
                continue
            }

            if character == "\t" {
                try postKey(keyCode: CGKeyCode(kVK_Tab), flags: [], source: source)
                try await Task.sleep(nanoseconds: 12_000_000)
                continue
            }

            let utf16Units = Array(String(character).utf16)
            guard let downEvent = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                  let upEvent = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
            else {
                throw HIDActuatorError.eventCreationFailed("keyboardEventSource unicode")
            }

            utf16Units.withUnsafeBufferPointer { buffer in
                downEvent.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
                upEvent.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
            }

            tagAndPost(downEvent)
            tagAndPost(upEvent)
            try await Task.sleep(nanoseconds: 8_000_000)
        }

        if submit {
            try ensureNotAborted()
            try await Task.sleep(nanoseconds: 25_000_000)
            try postKey(keyCode: CGKeyCode(kVK_Return), flags: [], source: source)
        }
    }

    private func performHotkey(keys: [String]) throws {
        try ensureNotAborted()
        let source = CGEventSource(stateID: .hidSystemState)

        var modifierFlags: CGEventFlags = []
        var primaryKeyToken: String?

        for rawKey in keys {
            let normalized = rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            switch normalized {
            case "cmd", "command", "meta", "super", "⌘":
                modifierFlags.insert(.maskCommand)
            case "ctrl", "control", "⌃":
                modifierFlags.insert(.maskControl)
            case "alt", "option", "opt", "⌥":
                modifierFlags.insert(.maskAlternate)
            case "shift", "⇧":
                modifierFlags.insert(.maskShift)
            case "fn":
                modifierFlags.insert(.maskSecondaryFn)
            default:
                primaryKeyToken = normalized
            }
        }

        guard let token = primaryKeyToken, let keyCode = Self.virtualKeyCode(for: token) else {
            throw HIDActuatorError.unsupportedHotkey(keys.joined(separator: "+"))
        }

        try postKey(keyCode: keyCode, flags: modifierFlags, source: source)
    }

    // MARK: - App Focus, URL, AppleScript, Shell & Speech

    @MainActor
    private func performFocusApp(appName: String, bundleId: String?) async throws {
        if let bundleId, !bundleId.isEmpty {
            let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
            if let app = running.first {
                app.activate()
                return
            }
            if let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) {
                let config = NSWorkspace.OpenConfiguration()
                config.activates = true
                NSWorkspace.shared.openApplication(at: appURL, configuration: config, completionHandler: nil)
                return
            }
        }

        let trimmedName = appName.trimmingCharacters(in: .whitespacesAndNewlines)
        var candidateNames: [String] = [trimmedName]
        let lowerTrimmed = trimmedName.lowercased()
        if lowerTrimmed.hasPrefix("apple ") {
            candidateNames.append(String(trimmedName.dropFirst(6)).trimmingCharacters(in: .whitespaces))
        }
        if lowerTrimmed.hasPrefix("the ") {
            candidateNames.append(String(trimmedName.dropFirst(4)).trimmingCharacters(in: .whitespaces))
        }
        if lowerTrimmed.hasSuffix(" app") {
            candidateNames.append(String(trimmedName.dropLast(4)).trimmingCharacters(in: .whitespaces))
        }
        let normalizedCandidates = candidateNames
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let loweredSet = Set(normalizedCandidates.map { $0.lowercased() })

        // 1. Check already-running applications (exact then substring match).
        let runningApps = NSWorkspace.shared.runningApplications
        if let exactRunning = runningApps.first(where: { app in
            if let name = app.localizedName?.lowercased(), loweredSet.contains(name) { return true }
            if let bid = app.bundleIdentifier?.lowercased(), loweredSet.contains(bid) { return true }
            return false
        }) {
            exactRunning.activate()
            return
        }

        // 2. Search all standard macOS application directories (/Applications, /System/Applications, Utilities, ~/Applications).
        let fm = FileManager.default
        let searchDirectories: [URL] = [
            URL(fileURLWithPath: "/Applications"),
            URL(fileURLWithPath: "/System/Applications"),
            URL(fileURLWithPath: "/System/Applications/Utilities"),
            fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications")
        ]

        for candidate in normalizedCandidates {
            for dir in searchDirectories {
                let exactURL = dir.appendingPathComponent("\(candidate).app")
                if fm.fileExists(atPath: exactURL.path) {
                    let config = NSWorkspace.OpenConfiguration()
                    config.activates = true
                    NSWorkspace.shared.openApplication(at: exactURL, configuration: config, completionHandler: nil)
                    return
                }
            }
        }

        // Case-insensitive directory scan for apps like "reminders" -> "Reminders.app".
        for dir in searchDirectories {
            guard let items = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else {
                continue
            }
            if let matchedURL = items.first(where: { url in
                guard url.pathExtension.lowercased() == "app" else { return false }
                let stem = url.deletingPathExtension().lastPathComponent.lowercased()
                return loweredSet.contains(stem)
            }) {
                let config = NSWorkspace.OpenConfiguration()
                config.activates = true
                NSWorkspace.shared.openApplication(at: matchedURL, configuration: config, completionHandler: nil)
                return
            }
        }

        // 3. Fallback to macOS LaunchServices `/usr/bin/open -a <name>` (resolves Spotlight / nested apps).
        for candidate in normalizedCandidates.reversed() {
            let launched = await Task.detached(priority: .userInitiated) { () -> Bool in
                let process = Process()
                process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
                process.arguments = ["-a", candidate]
                process.standardOutput = Pipe()
                process.standardError = Pipe()
                do {
                    try process.run()
                    process.waitUntilExit()
                    return process.terminationStatus == 0
                } catch {
                    return false
                }
            }.value
            if launched {
                return
            }
        }

        throw HIDActuatorError.applicationNotFound(bundleId ?? appName)
    }

    @MainActor
    private func performOpenURL(urlString: String) throws {
        guard let url = URL(string: urlString) else {
            throw HIDActuatorError.invalidURL(urlString)
        }
        // Prefer opening URLs in whichever browser the user currently has in front of them
        // instead of hijacking focus to the system default browser.
        if let activeApp = ActiveTargetAppTracker.shared.resolveTargetApplication(),
           ActiveTargetAppTracker.isBrowserApplication(activeApp),
           let browserURL = activeApp.bundleURL
        {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            NSWorkspace.shared.open([url], withApplicationAt: browserURL, configuration: config, completionHandler: nil)
            return
        }
        NSWorkspace.shared.open(url)
    }

    private func performAppleScript(_ script: String) async throws {
        try await Task.detached(priority: .userInitiated) {
            var errorDict: NSDictionary?
            guard let appleScript = NSAppleScript(source: script) else {
                throw HIDActuatorError.appleScriptFailed("Could not compile AppleScript.")
            }
            _ = appleScript.executeAndReturnError(&errorDict)
            if let errorDict {
                let message = (errorDict[NSAppleScript.errorMessage] as? String)
                    ?? errorDict.description
                throw HIDActuatorError.appleScriptFailed(message)
            }
        }.value
    }

    private func performShell(command: String, cwd: String?) async throws {
        try await Task.detached(priority: .userInitiated) {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/zsh")
            process.arguments = ["-lc", command]
            if let cwd, !cwd.isEmpty {
                process.currentDirectoryURL = URL(fileURLWithPath: cwd)
            }

            let pipe = Pipe()
            process.standardOutput = pipe
            process.standardError = pipe

            try process.run()
            // Drain combined stdout/stderr before waitUntilExit() so >64 KB output cannot fill the pipe buffer and deadlock.
            let outputData = (try? pipe.fileHandleForReading.readToEnd()) ?? Data()
            try? pipe.fileHandleForReading.close()
            process.waitUntilExit()

            if process.terminationStatus != 0 {
                let output = String(data: outputData, encoding: .utf8) ?? ""
                throw HIDActuatorError.shellExecutionFailed(process.terminationStatus, output)
            }
        }.value
    }

    @MainActor
    private func performSpeak(_ text: String) {
        let utterance = AVSpeechUtterance(string: text)
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        speechSynthesizer.speak(utterance)
    }

    @MainActor
    public func stopSpeaking() {
        if speechSynthesizer.isSpeaking {
            speechSynthesizer.stopSpeaking(at: .immediate)
        }
    }

    @MainActor
    public var isSpeaking: Bool {
        speechSynthesizer.isSpeaking
    }

    // MARK: - Event Tagging & Keycode Mapping

    private func ensureAccessibilityPermission() throws {
        guard AXIsProcessTrusted() else {
            throw HIDActuatorError.accessibilityPermissionRequired
        }
    }

    private func postMouseEvent(
        type: CGEventType,
        at point: CGPoint,
        button: CGMouseButton,
        clickState: Int64
    ) throws {
        try ensureAccessibilityPermission()
        Self.syntheticMouseTracker.record(point: point)
        let source = CGEventSource(stateID: .privateState) ?? CGEventSource(stateID: .hidSystemState)
        guard let event = CGEvent(
            mouseEventSource: source,
            mouseType: type,
            mouseCursorPosition: point,
            mouseButton: button
        ) else {
            throw HIDActuatorError.eventCreationFailed("mouseEventSource \(type.rawValue)")
        }
        if clickState > 0 {
            event.setIntegerValueField(.mouseEventClickState, value: clickState)
        }
        tagAndPost(event)
    }

    private func postKey(keyCode: CGKeyCode, flags: CGEventFlags, source: CGEventSource?) throws {
        try ensureAccessibilityPermission()
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false)
        else {
            throw HIDActuatorError.eventCreationFailed("keyboardEventSource keyCode=\(keyCode)")
        }
        down.flags = flags
        up.flags = flags
        tagAndPost(down)
        tagAndPost(up)
    }

    private func tagAndPost(_ event: CGEvent) {
        event.setIntegerValueField(.eventSourceUserData, value: Self.syntheticEventTag)
        event.post(tap: .cghidEventTap)
    }

    private func cubicBezier(
        t: Double,
        p0: CGPoint,
        p1: CGPoint,
        p2: CGPoint,
        p3: CGPoint
    ) -> CGPoint {
        let u = 1.0 - t
        let tt = t * t
        let uu = u * u
        let uuu = uu * u
        let ttt = tt * t

        let x = uuu * Double(p0.x)
            + 3.0 * uu * t * Double(p1.x)
            + 3.0 * u * tt * Double(p2.x)
            + ttt * Double(p3.x)
        let y = uuu * Double(p0.y)
            + 3.0 * uu * t * Double(p1.y)
            + 3.0 * u * tt * Double(p2.y)
            + ttt * Double(p3.y)
        return CGPoint(x: x, y: y)
    }

    public static func virtualKeyCode(for key: String) -> CGKeyCode? {
        switch key.lowercased() {
        // Letters
        case "a": return CGKeyCode(kVK_ANSI_A)
        case "b": return CGKeyCode(kVK_ANSI_B)
        case "c": return CGKeyCode(kVK_ANSI_C)
        case "d": return CGKeyCode(kVK_ANSI_D)
        case "e": return CGKeyCode(kVK_ANSI_E)
        case "f": return CGKeyCode(kVK_ANSI_F)
        case "g": return CGKeyCode(kVK_ANSI_G)
        case "h": return CGKeyCode(kVK_ANSI_H)
        case "i": return CGKeyCode(kVK_ANSI_I)
        case "j": return CGKeyCode(kVK_ANSI_J)
        case "k": return CGKeyCode(kVK_ANSI_K)
        case "l": return CGKeyCode(kVK_ANSI_L)
        case "m": return CGKeyCode(kVK_ANSI_M)
        case "n": return CGKeyCode(kVK_ANSI_N)
        case "o": return CGKeyCode(kVK_ANSI_O)
        case "p": return CGKeyCode(kVK_ANSI_P)
        case "q": return CGKeyCode(kVK_ANSI_Q)
        case "r": return CGKeyCode(kVK_ANSI_R)
        case "s": return CGKeyCode(kVK_ANSI_S)
        case "t": return CGKeyCode(kVK_ANSI_T)
        case "u": return CGKeyCode(kVK_ANSI_U)
        case "v": return CGKeyCode(kVK_ANSI_V)
        case "w": return CGKeyCode(kVK_ANSI_W)
        case "x": return CGKeyCode(kVK_ANSI_X)
        case "y": return CGKeyCode(kVK_ANSI_Y)
        case "z": return CGKeyCode(kVK_ANSI_Z)

        // Digits
        case "0": return CGKeyCode(kVK_ANSI_0)
        case "1": return CGKeyCode(kVK_ANSI_1)
        case "2": return CGKeyCode(kVK_ANSI_2)
        case "3": return CGKeyCode(kVK_ANSI_3)
        case "4": return CGKeyCode(kVK_ANSI_4)
        case "5": return CGKeyCode(kVK_ANSI_5)
        case "6": return CGKeyCode(kVK_ANSI_6)
        case "7": return CGKeyCode(kVK_ANSI_7)
        case "8": return CGKeyCode(kVK_ANSI_8)
        case "9": return CGKeyCode(kVK_ANSI_9)

        // Control & Navigation
        case "enter", "return", "↩": return CGKeyCode(kVK_Return)
        case "esc", "escape", "⎋": return CGKeyCode(kVK_Escape)
        case "tab", "⇥": return CGKeyCode(kVK_Tab)
        case "space", " ": return CGKeyCode(kVK_Space)
        case "backspace", "delete", "⌫": return CGKeyCode(kVK_Delete)
        case "forwarddelete", "del", "⌦": return CGKeyCode(kVK_ForwardDelete)
        case "up", "arrowup", "↑": return CGKeyCode(kVK_UpArrow)
        case "down", "arrowdown", "↓": return CGKeyCode(kVK_DownArrow)
        case "left", "arrowleft", "←": return CGKeyCode(kVK_LeftArrow)
        case "right", "arrowright", "→": return CGKeyCode(kVK_RightArrow)
        case "home": return CGKeyCode(kVK_Home)
        case "end": return CGKeyCode(kVK_End)
        case "pageup": return CGKeyCode(kVK_PageUp)
        case "pagedown": return CGKeyCode(kVK_PageDown)

        // Punctuation
        case "-", "minus": return CGKeyCode(kVK_ANSI_Minus)
        case "=", "equal", "plus": return CGKeyCode(kVK_ANSI_Equal)
        case "[": return CGKeyCode(kVK_ANSI_LeftBracket)
        case "]": return CGKeyCode(kVK_ANSI_RightBracket)
        case "\\": return CGKeyCode(kVK_ANSI_Backslash)
        case ";": return CGKeyCode(kVK_ANSI_Semicolon)
        case "'": return CGKeyCode(kVK_ANSI_Quote)
        case ",": return CGKeyCode(kVK_ANSI_Comma)
        case ".": return CGKeyCode(kVK_ANSI_Period)
        case "/": return CGKeyCode(kVK_ANSI_Slash)
        case "`": return CGKeyCode(kVK_ANSI_Grave)

        // Function Keys
        case "f1": return CGKeyCode(kVK_F1)
        case "f2": return CGKeyCode(kVK_F2)
        case "f3": return CGKeyCode(kVK_F3)
        case "f4": return CGKeyCode(kVK_F4)
        case "f5": return CGKeyCode(kVK_F5)
        case "f6": return CGKeyCode(kVK_F6)
        case "f7": return CGKeyCode(kVK_F7)
        case "f8": return CGKeyCode(kVK_F8)
        case "f9": return CGKeyCode(kVK_F9)
        case "f10": return CGKeyCode(kVK_F10)
        case "f11": return CGKeyCode(kVK_F11)
        case "f12": return CGKeyCode(kVK_F12)
        default: return nil
        }
    }
}
