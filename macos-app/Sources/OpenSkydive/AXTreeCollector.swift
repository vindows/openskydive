import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

public struct AXWindowContext: Sendable {
    public let nodes: [AXNode]
    public let windowTitle: String?
    public let documentUrl: String?
    public let elapsedMs: Double
}

public final class AXTreeCollector: Sendable {
    public static let electronAndChromiumBundleIds: Set<String> = [
        "com.google.Chrome",
        "company.thebrowser.Browser",
        "company.thebrowser.dia",
        "ai.perplexity.comet",
        "com.microsoft.VSCode",
        "com.todesktop.230313mzl4w4u92",
        "com.tinyspeck.slackmacgap",
        "com.brave.Browser",
        "com.microsoft.edgemac",
        "org.chromium.Chromium",
        "com.operasoftware.Opera",
        "com.vivaldi.Vivaldi",
        "app.zen-browser.zen",
        "com.figma.Desktop",
        "notion.id",
        "com.linear"
    ]

    public static let defaultTimeBudgetMs: UInt64 = 110
    public static let defaultMaxNodes: Int = 240
    private static let maxTraversalDepth: Int = 22

    private static let interactiveRoles: Set<String> = [
        "AXButton",
        "AXLink",
        "AXTextField",
        "AXTextArea",
        "AXSearchField",
        "AXCheckBox",
        "AXRadioButton",
        "AXPopUpButton",
        "AXComboBox",
        "AXMenuItem",
        "AXMenuButton",
        "AXMenuBarItem",
        "AXTab",
        "AXTabGroup",
        "AXSlider",
        "AXIncrementor",
        "AXDisclosureTriangle",
        "AXSegmentedControl",
        "AXSwitch",
        "AXRow",
        "AXCell",
        "AXOutlineRow",
        "AXToolbarButton",
        "AXStaticText"
    ]

    public init() {}

    public static func isAccessibilityTrusted(prompt: Bool = false) -> Bool {
        let options: NSDictionary = [
            kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: prompt
        ]
        return AXIsProcessTrustedWithOptions(options)
    }

    /// Collects interactive AX nodes from the target application within a hard 30 ms budget and 150 node cap.
    public func collect(
        pid: pid_t,
        bundleId: String,
        displayBounds: Rect? = nil,
        timeBudgetMs: UInt64 = AXTreeCollector.defaultTimeBudgetMs,
        maxNodes: Int = AXTreeCollector.defaultMaxNodes
    ) -> AXWindowContext {
        let startNs = DispatchTime.now().uptimeNanoseconds
        let deadlineNs = startNs &+ (timeBudgetMs * 1_000_000)

        guard Self.isAccessibilityTrusted(prompt: false) else {
            return AXWindowContext(nodes: [], windowTitle: nil, documentUrl: nil, elapsedMs: 0)
        }

        let appElement = AXUIElementCreateApplication(pid)

        // Enable manual/enhanced accessibility tree exposure on Chromium, Electron, and third-party web browsers.
        if Self.electronAndChromiumBundleIds.contains(bundleId) || !bundleId.hasPrefix("com.apple.") {
            _ = AXUIElementSetAttributeValue(
                appElement,
                "AXManualAccessibility" as CFString,
                kCFBooleanTrue
            )
            _ = AXUIElementSetAttributeValue(
                appElement,
                "AXEnhancedUserInterface" as CFString,
                kCFBooleanTrue
            )
        }

        let rootWindow = copyElementAttribute(appElement, attribute: kAXFocusedWindowAttribute)
            ?? copyElementAttribute(appElement, attribute: kAXMainWindowAttribute)
            ?? firstWindow(of: appElement)

        let windowTitle = rootWindow.flatMap { copyStringAttribute($0, attribute: kAXTitleAttribute) }
        let documentUrl = rootWindow.flatMap { extractDocumentURL(from: $0) }

        guard let root = rootWindow else {
            let elapsedMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
            return AXWindowContext(nodes: [], windowTitle: nil, documentUrl: nil, elapsedMs: elapsedMs)
        }

        var collected: [AXNode] = []
        collected.reserveCapacity(min(maxNodes, 150))

        var queue: [(element: AXUIElement, depth: Int)] = [(root, 0)]
        var head = 0
        var nodeCounter = 0

        while head < queue.count {
            if DispatchTime.now().uptimeNanoseconds >= deadlineNs {
                break
            }
            if collected.count >= maxNodes {
                break
            }

            let current = queue[head]
            head += 1

            let role = copyStringAttribute(current.element, attribute: kAXRoleAttribute) ?? "AXUnknown"
            let title = copyStringAttribute(current.element, attribute: kAXTitleAttribute) ?? ""
            let description = copyStringAttribute(current.element, attribute: kAXDescriptionAttribute)
                ?? copyStringAttribute(current.element, attribute: kAXHelpAttribute)
            let value = copyValueString(current.element)
            let enabled = copyBoolAttribute(current.element, attribute: kAXEnabledAttribute) ?? true
            let focused = copyBoolAttribute(current.element, attribute: kAXFocusedAttribute) ?? false
            let actions = copyActionNames(current.element)

            if let bounds = copyFrame(current.element),
               bounds.width >= 2,
               bounds.height >= 2,
               isWithinDisplay(bounds, displayBounds: displayBounds)
            {
                let hasAction = actions.contains("AXPress")
                    || actions.contains("AXConfirm")
                    || actions.contains("AXShowMenu")
                    || actions.contains("AXOpen")
                let isInteractiveRole = Self.interactiveRoles.contains(role)
                let hasTextContent = !title.isEmpty
                    || !(value?.isEmpty ?? true)
                    || !(description?.isEmpty ?? true)

                let shouldInclude: Bool
                if role == "AXStaticText" {
                    shouldInclude = hasTextContent && (title.count <= 160)
                } else {
                    shouldInclude = isInteractiveRole || (hasAction && hasTextContent)
                }

                if shouldInclude {
                    nodeCounter += 1
                    let resolvedTitle = !title.isEmpty ? title : (description ?? "")
                    collected.append(
                        AXNode(
                            id: "ax_\(nodeCounter)",
                            role: role,
                            title: resolvedTitle,
                            value: value,
                            description: description,
                            enabled: enabled,
                            focused: focused,
                            bounds: bounds,
                            actions: actions,
                            source: .ax
                        )
                    )
                }
            }

            if current.depth < Self.maxTraversalDepth,
               DispatchTime.now().uptimeNanoseconds < deadlineNs,
               collected.count < maxNodes
            {
                let children = copyChildren(current.element)
                for child in children {
                    queue.append((child, current.depth + 1))
                }
            }
        }

        let elapsedMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
        return AXWindowContext(
            nodes: collected,
            windowTitle: windowTitle,
            documentUrl: documentUrl,
            elapsedMs: elapsedMs
        )
    }

    public func focusedWindowTitle(for pid: pid_t) -> String? {
        guard Self.isAccessibilityTrusted(prompt: false) else { return nil }
        let appElement = AXUIElementCreateApplication(pid)
        guard let window = copyElementAttribute(appElement, attribute: kAXFocusedWindowAttribute)
            ?? copyElementAttribute(appElement, attribute: kAXMainWindowAttribute)
            ?? firstWindow(of: appElement)
        else {
            return nil
        }
        return copyStringAttribute(window, attribute: kAXTitleAttribute)
    }

    // MARK: - AX Attribute Helpers

    private func firstWindow(of appElement: AXUIElement) -> AXUIElement? {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &value)
        guard result == .success, let windows = value as? [AXUIElement] else {
            return nil
        }
        return windows.first
    }

    private func copyElementAttribute(_ element: AXUIElement, attribute: String) -> AXUIElement? {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard result == .success, let raw = value else { return nil }
        guard CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        return unsafeBitCast(raw, to: AXUIElement.self)
    }

    private func copyStringAttribute(_ element: AXUIElement, attribute: String) -> String? {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard result == .success else { return nil }
        if let str = value as? String {
            return str
        }
        if let url = value as? URL {
            return url.absoluteString
        }
        return nil
    }

    private func copyValueString(_ element: AXUIElement) -> String? {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &value)
        guard result == .success, let raw = value else { return nil }

        let stringValue: String?
        if let str = raw as? String {
            stringValue = str
        } else if let num = raw as? NSNumber {
            stringValue = num.stringValue
        } else {
            stringValue = nil
        }

        guard let text = stringValue, !text.isEmpty else { return nil }
        if text.count > 200 {
            return String(text.prefix(200))
        }
        return text
    }

    private func copyBoolAttribute(_ element: AXUIElement, attribute: String) -> Bool? {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard result == .success else { return nil }
        return (value as? NSNumber)?.boolValue
    }

    private func copyActionNames(_ element: AXUIElement) -> [String] {
        var namesRef: CFArray?
        let result = AXUIElementCopyActionNames(element, &namesRef)
        guard result == .success, let names = namesRef as? [String] else {
            return []
        }
        return names
    }

    private func copyChildren(_ element: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXVisibleChildrenAttribute as CFString, &value) == .success,
           let visible = value as? [AXUIElement],
           !visible.isEmpty
        {
            return visible
        }
        value = nil
        if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value) == .success,
           let children = value as? [AXUIElement]
        {
            return children
        }
        return []
    }

    private func copyFrame(_ element: AXUIElement) -> Rect? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let posRaw = posRef,
              let sizeRaw = sizeRef,
              CFGetTypeID(posRaw) == AXValueGetTypeID(),
              CFGetTypeID(sizeRaw) == AXValueGetTypeID()
        else {
            return nil
        }

        let posAX = unsafeBitCast(posRaw, to: AXValue.self)
        let sizeAX = unsafeBitCast(sizeRaw, to: AXValue.self)

        var point = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(posAX, .cgPoint, &point),
              AXValueGetValue(sizeAX, .cgSize, &size)
        else {
            return nil
        }

        guard point.x.isFinite, point.y.isFinite, size.width.isFinite, size.height.isFinite else {
            return nil
        }

        return Rect(
            x: Double(point.x),
            y: Double(point.y),
            width: Double(size.width),
            height: Double(size.height)
        )
    }

    private func extractDocumentURL(from window: AXUIElement) -> String? {
        if let doc = copyStringAttribute(window, attribute: kAXDocumentAttribute),
           doc.hasPrefix("http://") || doc.hasPrefix("https://") || doc.hasPrefix("file://")
        {
            return doc
        }
        if let url = copyStringAttribute(window, attribute: kAXURLAttribute),
           url.hasPrefix("http://") || url.hasPrefix("https://")
        {
            return url
        }
        return nil
    }

    private func isWithinDisplay(_ rect: Rect, displayBounds: Rect?) -> Bool {
        guard let displayBounds else { return true }
        let elemRect = rect.cgRect
        let dispRect = displayBounds.cgRect
        return elemRect.intersects(dispRect)
    }
}
