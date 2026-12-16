import CoreGraphics
import Foundation

// MARK: - Geometry & Display Primitives

public struct Rect: Codable, Equatable, Hashable, Sendable {
    public var x: Double
    public var y: Double
    public var width: Double
    public var height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public var cgRect: CGRect {
        CGRect(x: x, y: y, width: width, height: height)
    }

    public var center: Point {
        Point(x: x + width / 2.0, y: y + height / 2.0)
    }
}

public struct Point: Codable, Equatable, Hashable, Sendable {
    public var x: Double
    public var y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }

    public var cgPoint: CGPoint {
        CGPoint(x: x, y: y)
    }
}

public struct DisplayInfo: Codable, Equatable, Hashable, Identifiable, Sendable {
    public var id: String
    public var widthPoints: Double
    public var heightPoints: Double
    public var scaleFactor: Double
    public var frame: Rect
    public var isCursorScreen: Bool

    public init(
        id: String,
        widthPoints: Double,
        heightPoints: Double,
        scaleFactor: Double = 1.0,
        frame: Rect,
        isCursorScreen: Bool = false
    ) {
        self.id = id
        self.widthPoints = widthPoints
        self.heightPoints = heightPoints
        self.scaleFactor = scaleFactor
        self.frame = frame
        self.isCursorScreen = isCursorScreen
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case widthPoints
        case heightPoints
        case scaleFactor
        case frame
        case isCursorScreen
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        widthPoints = try container.decode(Double.self, forKey: .widthPoints)
        heightPoints = try container.decode(Double.self, forKey: .heightPoints)
        scaleFactor = try container.decodeIfPresent(Double.self, forKey: .scaleFactor) ?? 1.0
        frame = try container.decode(Rect.self, forKey: .frame)
        isCursorScreen = try container.decodeIfPresent(Bool.self, forKey: .isCursorScreen) ?? false
    }
}

// MARK: - Accessibility & Screen Snapshots

public enum AXNodeSource: String, Codable, Equatable, Hashable, Sendable {
    case ax
    case ocr
    case cdp
}

public struct AXNode: Codable, Equatable, Hashable, Identifiable, Sendable {
    public var id: String
    public var role: String
    public var title: String
    public var value: String?
    public var description: String?
    public var enabled: Bool
    public var focused: Bool
    public var bounds: Rect
    public var actions: [String]
    public var source: AXNodeSource

    public init(
        id: String,
        role: String,
        title: String = "",
        value: String? = nil,
        description: String? = nil,
        enabled: Bool = true,
        focused: Bool = false,
        bounds: Rect,
        actions: [String] = [],
        source: AXNodeSource = .ax
    ) {
        self.id = id
        self.role = role
        self.title = title
        self.value = value
        self.description = description
        self.enabled = enabled
        self.focused = focused
        self.bounds = bounds
        self.actions = actions
        self.source = source
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case role
        case title
        case value
        case description
        case enabled
        case focused
        case bounds
        case actions
        case source
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        role = try container.decode(String.self, forKey: .role)
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        value = try container.decodeIfPresent(String.self, forKey: .value)
        description = try container.decodeIfPresent(String.self, forKey: .description)
        enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        focused = try container.decodeIfPresent(Bool.self, forKey: .focused) ?? false
        bounds = try container.decode(Rect.self, forKey: .bounds)
        actions = try container.decodeIfPresent([String].self, forKey: .actions) ?? []
        source = try container.decodeIfPresent(AXNodeSource.self, forKey: .source) ?? .ax
    }
}

public enum ImageMimeType: String, Codable, Equatable, Hashable, Sendable {
    case jpeg = "image/jpeg"
    case png = "image/png"
}

public struct ScreenSnapshot: Codable, Equatable, Sendable {
    public var frameId: String
    public var timestampMs: Double
    public var display: DisplayInfo
    public var activeAppBundleId: String
    public var activeAppName: String
    public var activeWindowTitle: String
    public var activeUrl: String?
    public var imageBase64: String?
    public var imageMimeType: ImageMimeType
    public var imageWidthPx: Int?
    public var imageHeightPx: Int?
    public var redactedBundles: [String]
    public var axNodes: [AXNode]
    public var changedTileRatio: Double?
    public var settled: Bool

    public init(
        frameId: String,
        timestampMs: Double,
        display: DisplayInfo,
        activeAppBundleId: String,
        activeAppName: String,
        activeWindowTitle: String = "",
        activeUrl: String? = nil,
        imageBase64: String? = nil,
        imageMimeType: ImageMimeType = .jpeg,
        imageWidthPx: Int? = nil,
        imageHeightPx: Int? = nil,
        redactedBundles: [String] = [],
        axNodes: [AXNode] = [],
        changedTileRatio: Double? = nil,
        settled: Bool = true
    ) {
        self.frameId = frameId
        self.timestampMs = timestampMs
        self.display = display
        self.activeAppBundleId = activeAppBundleId
        self.activeAppName = activeAppName
        self.activeWindowTitle = activeWindowTitle
        self.activeUrl = activeUrl
        self.imageBase64 = imageBase64
        self.imageMimeType = imageMimeType
        self.imageWidthPx = imageWidthPx
        self.imageHeightPx = imageHeightPx
        self.redactedBundles = redactedBundles
        self.axNodes = axNodes
        self.changedTileRatio = changedTileRatio
        self.settled = settled
    }

    private enum CodingKeys: String, CodingKey {
        case frameId
        case timestampMs
        case display
        case activeAppBundleId
        case activeAppName
        case activeWindowTitle
        case activeUrl
        case imageBase64
        case imageMimeType
        case imageWidthPx
        case imageHeightPx
        case redactedBundles
        case axNodes
        case changedTileRatio
        case settled
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        frameId = try container.decode(String.self, forKey: .frameId)
        timestampMs = try container.decode(Double.self, forKey: .timestampMs)
        display = try container.decode(DisplayInfo.self, forKey: .display)
        activeAppBundleId = try container.decode(String.self, forKey: .activeAppBundleId)
        activeAppName = try container.decode(String.self, forKey: .activeAppName)
        activeWindowTitle = try container.decodeIfPresent(String.self, forKey: .activeWindowTitle) ?? ""
        activeUrl = try container.decodeIfPresent(String.self, forKey: .activeUrl)
        imageBase64 = try container.decodeIfPresent(String.self, forKey: .imageBase64)
        imageMimeType = try container.decodeIfPresent(ImageMimeType.self, forKey: .imageMimeType) ?? .jpeg
        imageWidthPx = try container.decodeIfPresent(Int.self, forKey: .imageWidthPx)
        imageHeightPx = try container.decodeIfPresent(Int.self, forKey: .imageHeightPx)
        redactedBundles = try container.decodeIfPresent([String].self, forKey: .redactedBundles) ?? []
        axNodes = try container.decodeIfPresent([AXNode].self, forKey: .axNodes) ?? []
        changedTileRatio = try container.decodeIfPresent(Double.self, forKey: .changedTileRatio)
        settled = try container.decodeIfPresent(Bool.self, forKey: .settled) ?? true
    }
}

// MARK: - Cursor Speed, Buttons & Annotations

public enum CursorSpeed: String, Codable, CaseIterable, Identifiable, Sendable {
    case deliberate
    case balanced
    case fast
    case instant

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .deliberate: return "Deliberate"
        case .balanced: return "Balanced"
        case .fast: return "Fast"
        case .instant: return "Instant"
        }
    }
}

public enum MouseButton: String, Codable, Equatable, Hashable, Sendable {
    case left
    case right
    case middle
}

public enum OverlayAnnotationKind: String, Codable, Equatable, Hashable, Sendable {
    case cursorPoint = "cursor_point"
    case circle
    case box
    case arrow
    case label
    case checklist
}

public struct ChecklistItem: Codable, Equatable, Hashable, Identifiable, Sendable {
    public var id: String
    public var text: String
    public var checked: Bool

    public init(id: String, text: String, checked: Bool) {
        self.id = id
        self.text = text
        self.checked = checked
    }
}

public struct OverlayAnnotation: Codable, Equatable, Hashable, Identifiable, Sendable {
    public var id: String
    public var kind: OverlayAnnotationKind
    public var x: Double
    public var y: Double
    public var width: Double?
    public var height: Double?
    public var toX: Double?
    public var toY: Double?
    public var text: String?
    public var items: [ChecklistItem]?
    public var color: String
    public var backgroundColor: String?
    public var ttlMs: Double?
    public var dismissible: Bool

    public init(
        id: String,
        kind: OverlayAnnotationKind,
        x: Double,
        y: Double,
        width: Double? = nil,
        height: Double? = nil,
        toX: Double? = nil,
        toY: Double? = nil,
        text: String? = nil,
        items: [ChecklistItem]? = nil,
        color: String = "#3B82F6",
        backgroundColor: String? = nil,
        ttlMs: Double? = nil,
        dismissible: Bool = true
    ) {
        self.id = id
        self.kind = kind
        self.x = x
        self.y = y
        self.width = width
        self.height = height
        self.toX = toX
        self.toY = toY
        self.text = text
        self.items = items
        self.color = color
        self.backgroundColor = backgroundColor
        self.ttlMs = ttlMs
        self.dismissible = dismissible
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case kind
        case x
        case y
        case width
        case height
        case toX
        case toY
        case text
        case items
        case color
        case backgroundColor
        case ttlMs
        case dismissible
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        kind = try container.decode(OverlayAnnotationKind.self, forKey: .kind)
        x = try container.decode(Double.self, forKey: .x)
        y = try container.decode(Double.self, forKey: .y)
        width = try container.decodeIfPresent(Double.self, forKey: .width)
        height = try container.decodeIfPresent(Double.self, forKey: .height)
        toX = try container.decodeIfPresent(Double.self, forKey: .toX)
        toY = try container.decodeIfPresent(Double.self, forKey: .toY)
        text = try container.decodeIfPresent(String.self, forKey: .text)
        items = try container.decodeIfPresent([ChecklistItem].self, forKey: .items)
        color = try container.decodeIfPresent(String.self, forKey: .color) ?? "#3B82F6"
        backgroundColor = try container.decodeIfPresent(String.self, forKey: .backgroundColor)
        ttlMs = try container.decodeIfPresent(Double.self, forKey: .ttlMs)
        dismissible = try container.decodeIfPresent(Bool.self, forKey: .dismissible) ?? true
    }
}

// MARK: - AgentAction Discriminated Union

public enum AgentAction: Codable, Equatable, Sendable {
    case click(
        x: Double,
        y: Double,
        button: MouseButton = .left,
        clicks: Int = 1,
        axNodeId: String? = nil,
        label: String? = nil,
        speed: CursorSpeed? = nil
    )
    case move(x: Double, y: Double, speed: CursorSpeed? = nil)
    case drag(fromX: Double, fromY: Double, toX: Double, toY: Double, speed: CursorSpeed? = nil)
    case scroll(x: Double, y: Double, deltaX: Double = 0, deltaY: Double)
    case type(text: String, submit: Bool = false, axNodeId: String? = nil)
    case hotkey(keys: [String])
    case focusApp(appName: String, bundleId: String? = nil)
    case openUrl(url: String)
    case shell(command: String, cwd: String? = nil)
    case applescript(script: String)
    case wait(ms: Int)
    case annotate(annotation: OverlayAnnotation)
    case speak(text: String)
    case done(summary: String)

    private enum CodingKeys: String, CodingKey {
        case type
        case x, y, button, clicks, axNodeId, label, speed
        case fromX, fromY, toX, toY
        case deltaX, deltaY
        case text, submit
        case keys
        case appName, bundleId
        case url
        case command, cwd
        case script
        case ms
        case annotation
        case summary
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "click":
            self = .click(
                x: try container.decode(Double.self, forKey: .x),
                y: try container.decode(Double.self, forKey: .y),
                button: try container.decodeIfPresent(MouseButton.self, forKey: .button) ?? .left,
                clicks: try container.decodeIfPresent(Int.self, forKey: .clicks) ?? 1,
                axNodeId: try container.decodeIfPresent(String.self, forKey: .axNodeId),
                label: try container.decodeIfPresent(String.self, forKey: .label),
                speed: try container.decodeIfPresent(CursorSpeed.self, forKey: .speed)
            )
        case "move":
            self = .move(
                x: try container.decode(Double.self, forKey: .x),
                y: try container.decode(Double.self, forKey: .y),
                speed: try container.decodeIfPresent(CursorSpeed.self, forKey: .speed)
            )
        case "drag":
            self = .drag(
                fromX: try container.decode(Double.self, forKey: .fromX),
                fromY: try container.decode(Double.self, forKey: .fromY),
                toX: try container.decode(Double.self, forKey: .toX),
                toY: try container.decode(Double.self, forKey: .toY),
                speed: try container.decodeIfPresent(CursorSpeed.self, forKey: .speed)
            )
        case "scroll":
            self = .scroll(
                x: try container.decode(Double.self, forKey: .x),
                y: try container.decode(Double.self, forKey: .y),
                deltaX: try container.decodeIfPresent(Double.self, forKey: .deltaX) ?? 0,
                deltaY: try container.decode(Double.self, forKey: .deltaY)
            )
        case "type":
            self = .type(
                text: try container.decode(String.self, forKey: .text),
                submit: try container.decodeIfPresent(Bool.self, forKey: .submit) ?? false,
                axNodeId: try container.decodeIfPresent(String.self, forKey: .axNodeId)
            )
        case "hotkey":
            self = .hotkey(keys: try container.decode([String].self, forKey: .keys))
        case "focus_app":
            self = .focusApp(
                appName: try container.decode(String.self, forKey: .appName),
                bundleId: try container.decodeIfPresent(String.self, forKey: .bundleId)
            )
        case "open_url":
            self = .openUrl(url: try container.decode(String.self, forKey: .url))
        case "shell":
            self = .shell(
                command: try container.decode(String.self, forKey: .command),
                cwd: try container.decodeIfPresent(String.self, forKey: .cwd)
            )
        case "applescript":
            self = .applescript(script: try container.decode(String.self, forKey: .script))
        case "wait":
            self = .wait(ms: try container.decode(Int.self, forKey: .ms))
        case "annotate":
            self = .annotate(annotation: try container.decode(OverlayAnnotation.self, forKey: .annotation))
        case "speak":
            self = .speak(text: try container.decode(String.self, forKey: .text))
        case "done":
            self = .done(summary: try container.decode(String.self, forKey: .summary))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unknown AgentAction type: \(type)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .click(x, y, button, clicks, axNodeId, label, speed):
            try container.encode("click", forKey: .type)
            try container.encode(x, forKey: .x)
            try container.encode(y, forKey: .y)
            try container.encode(button, forKey: .button)
            try container.encode(clicks, forKey: .clicks)
            try container.encodeIfPresent(axNodeId, forKey: .axNodeId)
            try container.encodeIfPresent(label, forKey: .label)
            try container.encodeIfPresent(speed, forKey: .speed)
        case let .move(x, y, speed):
            try container.encode("move", forKey: .type)
            try container.encode(x, forKey: .x)
            try container.encode(y, forKey: .y)
            try container.encodeIfPresent(speed, forKey: .speed)
        case let .drag(fromX, fromY, toX, toY, speed):
            try container.encode("drag", forKey: .type)
            try container.encode(fromX, forKey: .fromX)
            try container.encode(fromY, forKey: .fromY)
            try container.encode(toX, forKey: .toX)
            try container.encode(toY, forKey: .toY)
            try container.encodeIfPresent(speed, forKey: .speed)
        case let .scroll(x, y, deltaX, deltaY):
            try container.encode("scroll", forKey: .type)
            try container.encode(x, forKey: .x)
            try container.encode(y, forKey: .y)
            try container.encode(deltaX, forKey: .deltaX)
            try container.encode(deltaY, forKey: .deltaY)
        case let .type(text, submit, axNodeId):
            try container.encode("type", forKey: .type)
            try container.encode(text, forKey: .text)
            try container.encode(submit, forKey: .submit)
            try container.encodeIfPresent(axNodeId, forKey: .axNodeId)
        case let .hotkey(keys):
            try container.encode("hotkey", forKey: .type)
            try container.encode(keys, forKey: .keys)
        case let .focusApp(appName, bundleId):
            try container.encode("focus_app", forKey: .type)
            try container.encode(appName, forKey: .appName)
            try container.encodeIfPresent(bundleId, forKey: .bundleId)
        case let .openUrl(url):
            try container.encode("open_url", forKey: .type)
            try container.encode(url, forKey: .url)
        case let .shell(command, cwd):
            try container.encode("shell", forKey: .type)
            try container.encode(command, forKey: .command)
            try container.encodeIfPresent(cwd, forKey: .cwd)
        case let .applescript(script):
            try container.encode("applescript", forKey: .type)
            try container.encode(script, forKey: .script)
        case let .wait(ms):
            try container.encode("wait", forKey: .type)
            try container.encode(ms, forKey: .ms)
        case let .annotate(annotation):
            try container.encode("annotate", forKey: .type)
            try container.encode(annotation, forKey: .annotation)
        case let .speak(text):
            try container.encode("speak", forKey: .type)
            try container.encode(text, forKey: .text)
        case let .done(summary):
            try container.encode("done", forKey: .type)
            try container.encode(summary, forKey: .summary)
        }
    }

    public var humanSummary: String {
        switch self {
        case let .click(x, y, button, clicks, _, label, _):
            let clickPrefix = clicks == 2 ? "Double-click" : (clicks == 3 ? "Triple-click" : "Click")
            let target = label.map { "\"\($0)\"" } ?? "(\(Int(x)), \(Int(y)))"
            return "\(clickPrefix) (\(button.rawValue)) \(target)"
        case let .move(x, y, _):
            return "Move cursor to (\(Int(x)), \(Int(y)))"
        case let .drag(fromX, fromY, toX, toY, _):
            return "Drag (\(Int(fromX)), \(Int(fromY))) -> (\(Int(toX)), \(Int(toY)))"
        case let .scroll(_, _, deltaX, deltaY):
            return "Scroll (dx: \(Int(deltaX)), dy: \(Int(deltaY)))"
        case let .type(text, submit, _):
            let preview = text.count > 48 ? String(text.prefix(48)) + "..." : text
            return submit ? "Type \"\(preview)\" + Return" : "Type \"\(preview)\""
        case let .hotkey(keys):
            return "Hotkey \(keys.joined(separator: "+"))"
        case let .focusApp(appName, _):
            return "Focus \(appName)"
        case let .openUrl(url):
            return "Open URL \(url)"
        case let .shell(command, _):
            let preview = command.count > 64 ? String(command.prefix(64)) + "..." : command
            return "Run shell: \(preview)"
        case let .applescript(script):
            let preview = script.count > 64 ? String(script.prefix(64)) + "..." : script
            return "Run AppleScript: \(preview)"
        case let .wait(ms):
            return "Wait \(ms) ms"
        case let .annotate(annotation):
            return "Annotate (\(annotation.kind.rawValue))"
        case let .speak(text):
            return "Speak: \(text)"
        case let .done(summary):
            return "Done: \(summary)"
        }
    }
}

// MARK: - Execution Tiers, Safety, Confirmation & Telemetry

public enum ExecutionTier: String, Codable, Equatable, Hashable, Sendable {
    case tier0Deterministic = "tier0_deterministic"
    case tier1System1Decision = "tier1_system1_decision"
    case tier1LocalMlx = "tier1_local_mlx"
    case tier2FastCloud = "tier2_fast_cloud"
    case tier2LocalCua = "tier2_local_cua"
    case tier3Frontier = "tier3_frontier"
    case tier3ClaudeCli = "tier3_claude_cli"
    case macroCompiled = "macro_compiled"

    public var shortBadge: String {
        switch self {
        case .tier0Deterministic: return "T0"
        case .tier1System1Decision: return "T1·Jev"
        case .tier1LocalMlx: return "T1·MLX"
        case .tier2FastCloud: return "T2·Cloud"
        case .tier2LocalCua: return "T2·CUA"
        case .tier3Frontier: return "T3"
        case .tier3ClaudeCli: return "T3·CLI"
        case .macroCompiled: return "Macro"
        }
    }
}

public enum RiskLevel: String, Codable, Equatable, Hashable, Sendable {
    case safe
    case moderate
    case high
    case blocked
}

public enum SafetyCategory: String, Codable, Equatable, Hashable, Sendable {
    case none
    case externalComm = "external_comm"
    case destructiveDelete = "destructive_delete"
    case financialPayment = "financial_payment"
    case credentialAccess = "credential_access"
    case shellDanger = "shell_danger"
    case promptInjection = "prompt_injection"
    case domainBlocked = "domain_blocked"

    public var displayName: String {
        switch self {
        case .none: return "General"
        case .externalComm: return "External Communication"
        case .destructiveDelete: return "Destructive Action"
        case .financialPayment: return "Financial / Payment"
        case .credentialAccess: return "Credential Access"
        case .shellDanger: return "Shell Execution"
        case .promptInjection: return "Prompt Injection Guard"
        case .domainBlocked: return "Blocked Domain"
        }
    }
}

public struct SafetyDecision: Codable, Equatable, Sendable {
    public var risk: RiskLevel
    public var requiresConfirmation: Bool
    public var reason: String
    public var category: SafetyCategory
    public var targetFingerprint: String

    public init(
        risk: RiskLevel,
        requiresConfirmation: Bool,
        reason: String,
        category: SafetyCategory,
        targetFingerprint: String
    ) {
        self.risk = risk
        self.requiresConfirmation = requiresConfirmation
        self.reason = reason
        self.category = category
        self.targetFingerprint = targetFingerprint
    }
}

public struct ConfirmationRequest: Codable, Equatable, Identifiable, Sendable {
    public var confirmationId: String
    public var turnId: Int
    public var action: AgentAction
    public var safety: SafetyDecision
    public var targetPoint: Point?
    public var activeAppBundleId: String
    public var activeWindowTitle: String
    public var createdAtMs: Double

    public var id: String { confirmationId }

    public init(
        confirmationId: String,
        turnId: Int,
        action: AgentAction,
        safety: SafetyDecision,
        targetPoint: Point? = nil,
        activeAppBundleId: String,
        activeWindowTitle: String,
        createdAtMs: Double
    ) {
        self.confirmationId = confirmationId
        self.turnId = turnId
        self.action = action
        self.safety = safety
        self.targetPoint = targetPoint
        self.activeAppBundleId = activeAppBundleId
        self.activeWindowTitle = activeWindowTitle
        self.createdAtMs = createdAtMs
    }
}

public enum TelemetryStepStatus: String, Codable, Equatable, Hashable, Sendable {
    case executed
    case confirmed
    case denied
    case aborted
    case failed
    case skipped
}

public struct TelemetryStep: Codable, Equatable, Identifiable, Sendable {
    public var turnId: Int
    public var stepIndex: Int
    public var tier: ExecutionTier
    public var provider: String
    public var model: String
    public var latencyMs: Double
    public var costUsdEstimate: Double
    public var action: AgentAction
    public var status: TelemetryStepStatus
    public var timestampMs: Double
    public var error: String?

    public var id: String { "\(turnId)-\(stepIndex)-\(Int64(timestampMs))" }

    public init(
        turnId: Int,
        stepIndex: Int,
        tier: ExecutionTier,
        provider: String,
        model: String,
        latencyMs: Double,
        costUsdEstimate: Double = 0,
        action: AgentAction,
        status: TelemetryStepStatus,
        timestampMs: Double,
        error: String? = nil
    ) {
        self.turnId = turnId
        self.stepIndex = stepIndex
        self.tier = tier
        self.provider = provider
        self.model = model
        self.latencyMs = latencyMs
        self.costUsdEstimate = costUsdEstimate
        self.action = action
        self.status = status
        self.timestampMs = timestampMs
        self.error = error
    }

    private enum CodingKeys: String, CodingKey {
        case turnId
        case stepIndex
        case tier
        case provider
        case model
        case latencyMs
        case costUsdEstimate
        case action
        case status
        case timestampMs
        case error
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        turnId = try container.decode(Int.self, forKey: .turnId)
        stepIndex = try container.decode(Int.self, forKey: .stepIndex)
        tier = try container.decode(ExecutionTier.self, forKey: .tier)
        provider = try container.decode(String.self, forKey: .provider)
        model = try container.decode(String.self, forKey: .model)
        latencyMs = try container.decode(Double.self, forKey: .latencyMs)
        costUsdEstimate = try container.decodeIfPresent(Double.self, forKey: .costUsdEstimate) ?? 0
        action = try container.decode(AgentAction.self, forKey: .action)
        status = try container.decode(TelemetryStepStatus.self, forKey: .status)
        timestampMs = try container.decode(Double.self, forKey: .timestampMs)
        error = try container.decodeIfPresent(String.self, forKey: .error)
    }
}

public enum MemoryPressureLevel: String, Codable, Equatable, Hashable, Sendable {
    case normal
    case warning
    case critical
}

// MARK: - WebSocket Protocol Messages

public enum InstructionSource: String, Codable, Equatable, Hashable, Sendable {
    case voice
    case text
    case partialVoice = "partial_voice"
}

public enum TakeoverReason: String, Codable, Equatable, Hashable, Sendable {
    case physicalMouse = "physical_mouse"
    case physicalKeyboard = "physical_keyboard"
    case doubleEsc = "double_esc"
    case stopButton = "stop_button"
}

public enum ClientToDaemonMessage: Codable, Equatable, Sendable {
    case register(role: String, clientName: String? = nil)
    case submitInstruction(
        text: String,
        source: InstructionSource = .text,
        snapshot: ScreenSnapshot? = nil,
        maxSteps: Int = 12
    )
    case frameUpdate(snapshot: ScreenSnapshot)
    case audioChunk(
        pcm16Base64: String,
        sampleRateHz: Double = 16000,
        transcriptPartial: String? = nil,
        isFinal: Bool = false,
        rmsLevel: Double = 0
    )
    case humanTakeover(reason: TakeoverReason, timestampMs: Double)
    case confirmationResponse(
        confirmationId: String,
        approved: Bool,
        currentActiveAppBundleId: String? = nil,
        currentActiveWindowTitle: String? = nil
    )
    case actionResult(
        turnId: Int,
        actionIndex: Int,
        ok: Bool,
        error: String? = nil,
        snapshotAfter: ScreenSnapshot? = nil
    )
    case memoryPressure(level: MemoryPressureLevel, freeRamMb: Double? = nil)
    case clearAnnotation(annotationId: String? = nil)

    private enum CodingKeys: String, CodingKey {
        case type
        case role, clientName
        case text, source, snapshot, maxSteps
        case pcm16Base64, sampleRateHz, transcriptPartial, isFinal, rmsLevel
        case reason, timestampMs
        case confirmationId, approved, currentActiveAppBundleId, currentActiveWindowTitle
        case turnId, actionIndex, ok, error, snapshotAfter
        case level, freeRamMb
        case annotationId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "register":
            self = .register(
                role: try container.decode(String.self, forKey: .role),
                clientName: try container.decodeIfPresent(String.self, forKey: .clientName)
            )
        case "submit_instruction":
            self = .submitInstruction(
                text: try container.decode(String.self, forKey: .text),
                source: try container.decodeIfPresent(InstructionSource.self, forKey: .source) ?? .text,
                snapshot: try container.decodeIfPresent(ScreenSnapshot.self, forKey: .snapshot),
                maxSteps: try container.decodeIfPresent(Int.self, forKey: .maxSteps) ?? 12
            )
        case "frame_update":
            self = .frameUpdate(snapshot: try container.decode(ScreenSnapshot.self, forKey: .snapshot))
        case "audio_chunk":
            self = .audioChunk(
                pcm16Base64: try container.decode(String.self, forKey: .pcm16Base64),
                sampleRateHz: try container.decodeIfPresent(Double.self, forKey: .sampleRateHz) ?? 16000,
                transcriptPartial: try container.decodeIfPresent(String.self, forKey: .transcriptPartial),
                isFinal: try container.decodeIfPresent(Bool.self, forKey: .isFinal) ?? false,
                rmsLevel: try container.decodeIfPresent(Double.self, forKey: .rmsLevel) ?? 0
            )
        case "human_takeover":
            self = .humanTakeover(
                reason: try container.decode(TakeoverReason.self, forKey: .reason),
                timestampMs: try container.decode(Double.self, forKey: .timestampMs)
            )
        case "confirmation_response":
            self = .confirmationResponse(
                confirmationId: try container.decode(String.self, forKey: .confirmationId),
                approved: try container.decode(Bool.self, forKey: .approved),
                currentActiveAppBundleId: try container.decodeIfPresent(String.self, forKey: .currentActiveAppBundleId),
                currentActiveWindowTitle: try container.decodeIfPresent(String.self, forKey: .currentActiveWindowTitle)
            )
        case "action_result":
            self = .actionResult(
                turnId: try container.decode(Int.self, forKey: .turnId),
                actionIndex: try container.decode(Int.self, forKey: .actionIndex),
                ok: try container.decode(Bool.self, forKey: .ok),
                error: try container.decodeIfPresent(String.self, forKey: .error),
                snapshotAfter: try container.decodeIfPresent(ScreenSnapshot.self, forKey: .snapshotAfter)
            )
        case "memory_pressure":
            self = .memoryPressure(
                level: try container.decode(MemoryPressureLevel.self, forKey: .level),
                freeRamMb: try container.decodeIfPresent(Double.self, forKey: .freeRamMb)
            )
        case "clear_annotation":
            self = .clearAnnotation(annotationId: try container.decodeIfPresent(String.self, forKey: .annotationId))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unknown ClientToDaemonMessage type: \(type)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .register(role, clientName):
            try container.encode("register", forKey: .type)
            try container.encode(role, forKey: .role)
            try container.encodeIfPresent(clientName, forKey: .clientName)
        case let .submitInstruction(text, source, snapshot, maxSteps):
            try container.encode("submit_instruction", forKey: .type)
            try container.encode(text, forKey: .text)
            try container.encode(source, forKey: .source)
            try container.encodeIfPresent(snapshot, forKey: .snapshot)
            try container.encode(maxSteps, forKey: .maxSteps)
        case let .frameUpdate(snapshot):
            try container.encode("frame_update", forKey: .type)
            try container.encode(snapshot, forKey: .snapshot)
        case let .audioChunk(pcm16Base64, sampleRateHz, transcriptPartial, isFinal, rmsLevel):
            try container.encode("audio_chunk", forKey: .type)
            try container.encode(pcm16Base64, forKey: .pcm16Base64)
            try container.encode(sampleRateHz, forKey: .sampleRateHz)
            try container.encodeIfPresent(transcriptPartial, forKey: .transcriptPartial)
            try container.encode(isFinal, forKey: .isFinal)
            try container.encode(rmsLevel, forKey: .rmsLevel)
        case let .humanTakeover(reason, timestampMs):
            try container.encode("human_takeover", forKey: .type)
            try container.encode(reason, forKey: .reason)
            try container.encode(timestampMs, forKey: .timestampMs)
        case let .confirmationResponse(confirmationId, approved, currentActiveAppBundleId, currentActiveWindowTitle):
            try container.encode("confirmation_response", forKey: .type)
            try container.encode(confirmationId, forKey: .confirmationId)
            try container.encode(approved, forKey: .approved)
            try container.encodeIfPresent(currentActiveAppBundleId, forKey: .currentActiveAppBundleId)
            try container.encodeIfPresent(currentActiveWindowTitle, forKey: .currentActiveWindowTitle)
        case let .actionResult(turnId, actionIndex, ok, error, snapshotAfter):
            try container.encode("action_result", forKey: .type)
            try container.encode(turnId, forKey: .turnId)
            try container.encode(actionIndex, forKey: .actionIndex)
            try container.encode(ok, forKey: .ok)
            try container.encodeIfPresent(error, forKey: .error)
            try container.encodeIfPresent(snapshotAfter, forKey: .snapshotAfter)
        case let .memoryPressure(level, freeRamMb):
            try container.encode("memory_pressure", forKey: .type)
            try container.encode(level, forKey: .level)
            try container.encodeIfPresent(freeRamMb, forKey: .freeRamMb)
        case let .clearAnnotation(annotationId):
            try container.encode("clear_annotation", forKey: .type)
            try container.encodeIfPresent(annotationId, forKey: .annotationId)
        }
    }
}

public enum DaemonStatusState: String, Codable, Equatable, Hashable, Sendable {
    case idle
    case listening
    case thinking
    case acting
    case awaitingConfirmation = "awaiting_confirmation"
    case pausedTakeover = "paused_takeover"
    case error

    public var label: String {
        switch self {
        case .idle: return "Ready"
        case .listening: return "Listening"
        case .thinking: return "Thinking"
        case .acting: return "Acting"
        case .awaitingConfirmation: return "Approve Action"
        case .pausedTakeover: return "Human Takeover"
        case .error: return "Error"
        }
    }
}

public enum TurnCompletionStatus: String, Codable, Equatable, Hashable, Sendable {
    case completed
    case aborted
    case failed
}

public enum DaemonToClientMessage: Codable, Equatable, Sendable {
    case turnStarted(turnId: Int, instruction: String)
    case executeActions(turnId: Int, tier: ExecutionTier, actions: [AgentAction])
    case requestConfirmation(confirmation: ConfirmationRequest)
    case overlayUpdate(annotations: [OverlayAnnotation])
    case frameUpdate(snapshot: ScreenSnapshot)
    case telemetry(step: TelemetryStep)
    case status(state: DaemonStatusState, turnId: Int? = nil, message: String? = nil, localModelsEnabled: Bool? = nil)
    case turnCompleted(
        turnId: Int,
        status: TurnCompletionStatus,
        summary: String,
        totalLatencyMs: Double,
        stepsExecuted: Int
    )

    private enum CodingKeys: String, CodingKey {
        case type
        case turnId, instruction
        case tier, actions
        case confirmation
        case annotations
        case snapshot
        case step
        case state, message, localModelsEnabled
        case status, summary, totalLatencyMs, stepsExecuted
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "turn_started":
            self = .turnStarted(
                turnId: try container.decode(Int.self, forKey: .turnId),
                instruction: try container.decode(String.self, forKey: .instruction)
            )
        case "execute_actions":
            self = .executeActions(
                turnId: try container.decode(Int.self, forKey: .turnId),
                tier: try container.decode(ExecutionTier.self, forKey: .tier),
                actions: try container.decode([AgentAction].self, forKey: .actions)
            )
        case "request_confirmation":
            self = .requestConfirmation(
                confirmation: try container.decode(ConfirmationRequest.self, forKey: .confirmation)
            )
        case "overlay_update":
            self = .overlayUpdate(
                annotations: try container.decode([OverlayAnnotation].self, forKey: .annotations)
            )
        case "frame_update":
            self = .frameUpdate(
                snapshot: try container.decode(ScreenSnapshot.self, forKey: .snapshot)
            )
        case "telemetry":
            self = .telemetry(step: try container.decode(TelemetryStep.self, forKey: .step))
        case "status":
            self = .status(
                state: try container.decode(DaemonStatusState.self, forKey: .state),
                turnId: try container.decodeIfPresent(Int.self, forKey: .turnId),
                message: try container.decodeIfPresent(String.self, forKey: .message),
                localModelsEnabled: try container.decodeIfPresent(Bool.self, forKey: .localModelsEnabled)
            )
        case "turn_completed":
            self = .turnCompleted(
                turnId: try container.decode(Int.self, forKey: .turnId),
                status: try container.decode(TurnCompletionStatus.self, forKey: .status),
                summary: try container.decode(String.self, forKey: .summary),
                totalLatencyMs: try container.decode(Double.self, forKey: .totalLatencyMs),
                stepsExecuted: try container.decode(Int.self, forKey: .stepsExecuted)
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unknown DaemonToClientMessage type: \(type)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .turnStarted(turnId, instruction):
            try container.encode("turn_started", forKey: .type)
            try container.encode(turnId, forKey: .turnId)
            try container.encode(instruction, forKey: .instruction)
        case let .executeActions(turnId, tier, actions):
            try container.encode("execute_actions", forKey: .type)
            try container.encode(turnId, forKey: .turnId)
            try container.encode(tier, forKey: .tier)
            try container.encode(actions, forKey: .actions)
        case let .requestConfirmation(confirmation):
            try container.encode("request_confirmation", forKey: .type)
            try container.encode(confirmation, forKey: .confirmation)
        case let .overlayUpdate(annotations):
            try container.encode("overlay_update", forKey: .type)
            try container.encode(annotations, forKey: .annotations)
        case let .frameUpdate(snapshot):
            try container.encode("frame_update", forKey: .type)
            try container.encode(snapshot, forKey: .snapshot)
        case let .telemetry(step):
            try container.encode("telemetry", forKey: .type)
            try container.encode(step, forKey: .step)
        case let .status(state, turnId, message, localModelsEnabled):
            try container.encode("status", forKey: .type)
            try container.encode(state, forKey: .state)
            try container.encodeIfPresent(turnId, forKey: .turnId)
            try container.encodeIfPresent(message, forKey: .message)
            try container.encodeIfPresent(localModelsEnabled, forKey: .localModelsEnabled)
        case let .turnCompleted(turnId, status, summary, totalLatencyMs, stepsExecuted):
            try container.encode("turn_completed", forKey: .type)
            try container.encode(turnId, forKey: .turnId)
            try container.encode(status, forKey: .status)
            try container.encode(summary, forKey: .summary)
            try container.encode(totalLatencyMs, forKey: .totalLatencyMs)
            try container.encode(stepsExecuted, forKey: .stepsExecuted)
        }
    }
}
