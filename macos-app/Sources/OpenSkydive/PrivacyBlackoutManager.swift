import Foundation
import ScreenCaptureKit

@MainActor
public final class PrivacyBlackoutManager: ObservableObject {
    public static let defaultBlackoutBundleIds: [String] = [
        "com.agilebits.onepassword7",
        "com.1password.1password",
        "com.apple.keychainaccess",
        "org.whispersystems.signal-desktop"
    ]

    public static let defaultBlackoutTitleKeywords: [String] = [
        "1password",
        "keychain access",
        "private browsing",
        "incognito",
        "inprivate"
    ]

    private static let userBundlesStorageKey = "com.openskydive.privacy.userBlackoutBundleIds"
    private static let userKeywordsStorageKey = "com.openskydive.privacy.userBlackoutTitleKeywords"

    @Published public private(set) var userBlackoutBundleIds: [String]
    @Published public private(set) var userBlackoutTitleKeywords: [String]

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.userBlackoutBundleIds = defaults.stringArray(forKey: Self.userBundlesStorageKey) ?? []
        self.userBlackoutTitleKeywords = defaults.stringArray(forKey: Self.userKeywordsStorageKey)
            ?? Self.defaultBlackoutTitleKeywords
    }

    public var effectiveBlackoutBundleIds: Set<String> {
        var set = Set(Self.defaultBlackoutBundleIds.map { $0.lowercased() })
        for bundleId in userBlackoutBundleIds {
            set.insert(bundleId.lowercased())
        }
        return set
    }

    public var effectiveTitleKeywords: [String] {
        userBlackoutTitleKeywords
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty }
    }

    public func addBundleId(_ bundleId: String) {
        let cleaned = bundleId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        let lowered = cleaned.lowercased()
        guard !effectiveBlackoutBundleIds.contains(lowered) else { return }
        userBlackoutBundleIds.append(cleaned)
        userBlackoutBundleIds.sort()
        defaults.set(userBlackoutBundleIds, forKey: Self.userBundlesStorageKey)
    }

    public func removeUserBundleId(_ bundleId: String) {
        userBlackoutBundleIds.removeAll { $0.caseInsensitiveCompare(bundleId) == .orderedSame }
        defaults.set(userBlackoutBundleIds, forKey: Self.userBundlesStorageKey)
    }

    public func addTitleKeyword(_ keyword: String) {
        let cleaned = keyword.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        guard !userBlackoutTitleKeywords.contains(where: { $0.caseInsensitiveCompare(cleaned) == .orderedSame }) else {
            return
        }
        userBlackoutTitleKeywords.append(cleaned)
        defaults.set(userBlackoutTitleKeywords, forKey: Self.userKeywordsStorageKey)
    }

    public func removeTitleKeyword(_ keyword: String) {
        userBlackoutTitleKeywords.removeAll { $0.caseInsensitiveCompare(keyword) == .orderedSame }
        defaults.set(userBlackoutTitleKeywords, forKey: Self.userKeywordsStorageKey)
    }

    public func isWindowBlacklisted(bundleId: String?, windowTitle: String?) -> Bool {
        if let bundleId = bundleId?.lowercased(), effectiveBlackoutBundleIds.contains(bundleId) {
            return true
        }
        if let title = windowTitle?.lowercased(), !title.isEmpty {
            for keyword in effectiveTitleKeywords where title.contains(keyword) {
                return true
            }
        }
        return false
    }

    /// Builds a ScreenCaptureKit `SCContentFilter` that excludes OpenSkydive's own overlay/pill windows
    /// as well as every window matching blackout bundle IDs or sensitive title keywords before any frame is encoded.
    public func makeContentFilter(
        for display: SCDisplay,
        from content: SCShareableContent,
        ownBundleId: String = Bundle.main.bundleIdentifier ?? "com.openskydive.app"
    ) -> (filter: SCContentFilter, redactedBundles: [String]) {
        let ownLowered = ownBundleId.lowercased()
        let blackoutBundles = effectiveBlackoutBundleIds
        let keywords = effectiveTitleKeywords

        var excludedWindows: [SCWindow] = []
        var redactedSet: Set<String> = []

        for window in content.windows {
            let bundleId = window.owningApplication?.bundleIdentifier ?? ""
            let bundleLowered = bundleId.lowercased()
            let titleLowered = (window.title ?? "").lowercased()

            if !ownLowered.isEmpty && bundleLowered == ownLowered {
                excludedWindows.append(window)
                continue
            }

            let matchesBundle = !bundleLowered.isEmpty && blackoutBundles.contains(bundleLowered)
            let matchesTitle = !titleLowered.isEmpty && keywords.contains(where: { titleLowered.contains($0) })

            if matchesBundle || matchesTitle {
                excludedWindows.append(window)
                if !bundleId.isEmpty {
                    redactedSet.insert(bundleId)
                }
            }
        }

        let filter = SCContentFilter(display: display, excludingWindows: excludedWindows)
        return (filter, redactedSet.sorted())
    }
}
