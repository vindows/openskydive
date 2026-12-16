import AppKit
import AVFoundation
import CoreGraphics
import Speech
import SwiftUI

@MainActor
public final class MenuBarController: NSObject {
    private let statusItem: NSStatusItem
    private let popover = NSPopover()

    private let ipcClient: DaemonIPCClient
    private let blackoutManager: PrivacyBlackoutManager
    private let pillController: FloatingPillWindowController
    private let streamCaptureEngine: SCStreamCaptureEngine
    private let voiceEngine: VoiceStreamEngine
    private let secretsStore: KeychainSecretsStore
    private let onQuit: () -> Void

    public init(
        ipcClient: DaemonIPCClient,
        blackoutManager: PrivacyBlackoutManager,
        pillController: FloatingPillWindowController,
        streamCaptureEngine: SCStreamCaptureEngine,
        voiceEngine: VoiceStreamEngine,
        secretsStore: KeychainSecretsStore = .shared,
        onQuit: @escaping () -> Void
    ) {
        self.ipcClient = ipcClient
        self.blackoutManager = blackoutManager
        self.pillController = pillController
        self.streamCaptureEngine = streamCaptureEngine
        self.voiceEngine = voiceEngine
        self.secretsStore = secretsStore
        self.onQuit = onQuit

        self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        super.init()

        if let button = statusItem.button {
            button.image = NSImage(systemSymbolName: "cursorarrow.rays", accessibilityDescription: "OpenSkydive")
            button.image?.isTemplate = true
            button.action = #selector(togglePopover(_:))
            button.target = self
        }

        popover.contentSize = NSSize(width: 332, height: 490)
        popover.behavior = .transient
        popover.contentViewController = NSHostingController(
            rootView: MenuBarSettingsView(
                ipcClient: ipcClient,
                blackoutManager: blackoutManager,
                streamCaptureEngine: streamCaptureEngine,
                voiceEngine: voiceEngine,
                secretsStore: secretsStore,
                onTogglePill: { [weak pillController] in
                    pillController?.toggleVisibility()
                },
                onQuit: onQuit
            )
        )
    }

    @objc private func togglePopover(_ sender: AnyObject?) {
        guard let button = statusItem.button else { return }
        if popover.isShown {
            popover.performClose(sender)
        } else {
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
            NSApp.activate()
        }
    }
}

private enum SettingsTab: String, CaseIterable, Identifiable {
    case home = "Home"
    case accounts = "Accounts"

    var id: String { rawValue }
}

private struct MenuBarSettingsView: View {
    @ObservedObject var ipcClient: DaemonIPCClient
    @ObservedObject var blackoutManager: PrivacyBlackoutManager
    @ObservedObject var streamCaptureEngine: SCStreamCaptureEngine
    @ObservedObject var voiceEngine: VoiceStreamEngine
    let secretsStore: KeychainSecretsStore
    let onTogglePill: () -> Void
    let onQuit: () -> Void

    @State private var selectedTab: SettingsTab = .home
    @State private var showPermissionsList = false
    @State private var showPrivacyApps = false
    @State private var showAdvancedDiagnostics = false

    @State private var hasScreenPermission = ScreenCaptureEngine.hasScreenCapturePermission()
    @State private var hasAccessibilityPermission = AXTreeCollector.isAccessibilityTrusted(prompt: false)
    @State private var hasInputMonitoringPermission = CGPreflightListenEventAccess()
    @State private var hasMicrophonePermission = AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
    @State private var hasSpeechPermission = SFSpeechRecognizer.authorizationStatus() == .authorized

    @State private var newBundleId: String = ""
    @State private var newKeyword: String = ""
    @State private var keyDrafts: [SecretKey: String] = [:]
    @State private var savedKeys: Set<SecretKey> = []
    @State private var providerFeedback: String?
    @State private var isRunningOAuth: Bool = false
    @State private var oauthHelper = LoopbackPKCEOAuthHelper()

    private var allPermissionsGranted: Bool {
        hasScreenPermission && hasAccessibilityPermission && hasInputMonitoringPermission && hasMicrophonePermission
    }

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider().opacity(0.5)

            Picker("", selection: $selectedTab) {
                ForEach(SettingsTab.allCases) { tab in
                    Text(tab.rawValue).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)

            ScrollView {
                Group {
                    switch selectedTab {
                    case .home:
                        homeTab
                    case .accounts:
                        accountsTab
                    }
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 14)
            }

            Divider().opacity(0.5)
            footerBar
        }
        .frame(width: 332, height: 490)
        .onAppear {
            refreshPermissions()
            refreshSavedSecrets()
            ipcClient.refreshLocalStatus()
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            refreshPermissions()
        }
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                refreshPermissions()
            }
        }
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            ZStack {
                Circle()
                    .fill(
                        LinearGradient(
                            colors: [Color(hex: "#38BDF8"), Color(hex: "#6366F1")],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        )
                    )
                    .frame(width: 30, height: 30)
                Image(systemName: "cursorarrow.rays")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundColor(.white)
            }

            VStack(alignment: .leading, spacing: 1) {
                Text("OpenSkydive")
                    .font(.system(size: 14, weight: .semibold))
                Text(friendlyStatusText)
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
            }

            Spacer()

            Button(action: onTogglePill) {
                Text("Show Bar")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundColor(.white)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Color(hex: "#38BDF8")))
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private var friendlyStatusText: String {
        guard ipcClient.connectionState == .connected else { return "Starting up…" }
        switch ipcClient.daemonState {
        case .idle: return "Ready on your Mac"
        case .listening: return "Listening…"
        case .thinking: return "Thinking…"
        case .acting: return "Working on screen…"
        case .awaitingConfirmation: return "Waiting for your approval"
        case .pausedTakeover: return "Paused — you're in control"
        case .error: return "Needs attention"
        }
    }

    // MARK: - Tab 1: End-User Controls

    private var homeTab: some View {
        VStack(alignment: .leading, spacing: 12) {
            // Voice Listening Card
            VStack(alignment: .leading, spacing: 8) {
                Label("Voice", systemImage: "mic.fill")
                    .font(.system(size: 12, weight: .semibold))
                Picker("", selection: Binding(
                    get: { voiceEngine.isHandsFreeEnabled },
                    set: { voiceEngine.isHandsFreeEnabled = $0 }
                )) {
                    Text("Push-to-Talk (⌃⌥)").tag(false)
                    Text("Always Listening").tag(true)
                }
                .pickerStyle(.segmented)
                .labelsHidden()

                Text(voiceEngine.isHandsFreeEnabled
                    ? "Just speak naturally — OpenSkydive ignores background conversation and stops if you interrupt."
                    : "Hold Control + Option whenever you want to speak a command.")
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
            }
            .padding(12)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.primary.opacity(0.045)))

            // Pointer Speed Card
            VStack(alignment: .leading, spacing: 8) {
                Label("Pointer Speed", systemImage: "cursorarrow.motionlines")
                    .font(.system(size: 12, weight: .semibold))
                Picker("", selection: $ipcClient.cursorSpeed) {
                    Text("Gentle").tag(CursorSpeed.deliberate)
                    Text("Balanced").tag(CursorSpeed.balanced)
                    Text("Fast").tag(CursorSpeed.fast)
                    Text("Instant").tag(CursorSpeed.instant)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }
            .padding(12)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.primary.opacity(0.045)))

            // Private Local Mode Card
            VStack(alignment: .leading, spacing: 8) {
                Toggle(
                    isOn: Binding(
                        get: { ipcClient.localModelsEnabled },
                        set: { enabled in
                            let targetUrl = ipcClient.localMlxURLString.trimmingCharacters(in: .whitespacesAndNewlines)
                            ipcClient.setLocalMlxEnabled(
                                enabled,
                                url: targetUrl.isEmpty ? DaemonIPCClient.defaultLocalMlxURL : targetUrl
                            )
                        }
                    )
                ) {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text("Private Mac Mode")
                                .font(.system(size: 12, weight: .semibold))
                            Circle()
                                .fill(ipcClient.localMlxHealthy ? Color(hex: "#22C55E") : Color.orange)
                                .frame(width: 6, height: 6)
                        }
                        Text("Run on Apple Silicon when possible, escalating only for complex tasks.")
                            .font(.system(size: 10.5))
                            .foregroundColor(.secondary)
                    }
                }
                .toggleStyle(.switch)
            }
            .padding(12)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.primary.opacity(0.045)))

            // Privacy Shield Disclosure
            DisclosureGroup(isExpanded: $showPrivacyApps) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Password managers, Keychain, and private banking windows are automatically hidden from screen capture.")
                        .font(.system(size: 11))
                        .foregroundColor(.secondary)

                    HStack(spacing: 6) {
                        TextField("Hide another app (bundle ID)", text: $newBundleId)
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 11))
                        Button("Hide") {
                            blackoutManager.addBundleId(newBundleId)
                            newBundleId = ""
                        }
                        .controlSize(.small)
                    }

                    ForEach(blackoutManager.userBlackoutBundleIds, id: \.self) { bundleId in
                        HStack {
                            Text(bundleId)
                                .font(.system(size: 11))
                            Spacer()
                            Button {
                                blackoutManager.removeUserBundleId(bundleId)
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundColor(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    HStack(spacing: 6) {
                        TextField("Hide window title word (e.g. bank)", text: $newKeyword)
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 11))
                        Button("Add") {
                            blackoutManager.addTitleKeyword(newKeyword)
                            newKeyword = ""
                        }
                        .controlSize(.small)
                    }
                }
                .padding(.top, 6)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "lock.shield.fill")
                        .foregroundColor(Color(hex: "#22C55E"))
                    Text("Privacy Shield")
                        .font(.system(size: 12, weight: .semibold))
                    Spacer()
                    Text("\(PrivacyBlackoutManager.defaultBlackoutBundleIds.count + blackoutManager.userBlackoutBundleIds.count) apps")
                        .font(.system(size: 11))
                        .foregroundColor(.secondary)
                }
            }
            .padding(12)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.primary.opacity(0.045)))

            // Mac Permissions (auto-collapses once granted)
            DisclosureGroup(isExpanded: Binding(
                get: { !allPermissionsGranted || showPermissionsList },
                set: { showPermissionsList = $0 }
            )) {
                VStack(spacing: 8) {
                    PermissionRow(title: "Screen Recording", granted: hasScreenPermission, actionTitle: "Allow") {
                        ScreenCaptureEngine.requestScreenCapturePermission()
                        openPrivacyPane("Privacy_ScreenCapture")
                        refreshPermissions()
                    }
                    PermissionRow(title: "Accessibility", granted: hasAccessibilityPermission, actionTitle: "Allow") {
                        _ = AXTreeCollector.isAccessibilityTrusted(prompt: true)
                        openPrivacyPane("Privacy_Accessibility")
                        refreshPermissions()
                    }
                    PermissionRow(title: "Input Monitoring", granted: hasInputMonitoringPermission, actionTitle: "Allow") {
                        _ = CGRequestListenEventAccess()
                        openPrivacyPane("Privacy_ListenEvent")
                        refreshPermissions()
                    }
                    PermissionRow(title: "Microphone", granted: hasMicrophonePermission, actionTitle: "Allow") {
                        AVCaptureDevice.requestAccess(for: .audio) { _ in
                            Task { @MainActor in refreshPermissions() }
                        }
                    }
                    PermissionRow(title: "Speech Recognition", granted: hasSpeechPermission, actionTitle: "Allow") {
                        SFSpeechRecognizer.authorizationStatus() == .authorized
                            ? refreshPermissions()
                            : SFSpeechRecognizer.requestAuthorization { _ in
                                Task { @MainActor in refreshPermissions() }
                            }
                    }
                }
                .padding(.top, 8)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: allPermissionsGranted ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                        .foregroundColor(allPermissionsGranted ? Color(hex: "#22C55E") : .orange)
                    Text(allPermissionsGranted ? "Mac Permissions Ready" : "Finish Mac Permissions")
                        .font(.system(size: 12, weight: .semibold))
                }
            }
            .padding(12)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.primary.opacity(0.045)))
        }
    }

    // MARK: - Tab 2: Accounts & Optional Advanced Diagnostics

    private var accountsTab: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let providerFeedback {
                Text(providerFeedback)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundColor(Color(hex: "#38BDF8"))
            }

            // Sign in with ChatGPT
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("ChatGPT Plus / Pro")
                        .font(.system(size: 12.5, weight: .semibold))
                    Spacer()
                    if savedKeys.contains(.openAIAccessToken) {
                        Label("Connected", systemImage: "checkmark.seal.fill")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundColor(Color(hex: "#22C55E"))
                    }
                }
                Text("Use your existing ChatGPT subscription securely via macOS Keychain.")
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)

                if savedKeys.contains(.openAIAccessToken) {
                    Button("Sign Out") {
                        try? secretsStore.delete(.openAIAccessToken)
                        try? secretsStore.delete(.openAIRefreshToken)
                        try? secretsStore.delete(.openAIClientId)
                        ipcClient.clearDaemonSecret(for: .openAIAccessToken)
                        ipcClient.clearDaemonSecret(for: .openAIRefreshToken)
                        ipcClient.clearDaemonSecret(for: .openAIClientId)
                        refreshSavedSecrets()
                        providerFeedback = "Signed out of ChatGPT."
                    }
                    .controlSize(.small)
                } else {
                    Button(isRunningOAuth ? "Waiting for browser…" : "Sign in with ChatGPT") {
                        startOpenAISIWCOAuth()
                    }
                    .controlSize(.regular)
                    .disabled(isRunningOAuth)
                }
            }
            .padding(12)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.primary.opacity(0.045)))

            // API Keys
            ForEach(
                [
                    SecretKey.openCodeGoApiKey,
                    SecretKey.anthropicApiKey,
                    SecretKey.deepSeekApiKey,
                    SecretKey.geminiApiKey,
                    SecretKey.typesafeJevApiKey,
                    SecretKey.fireworksApiKey,
                    SecretKey.openAIApiKey
                ],
                id: \.self
            ) { key in
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(key.displayName)
                            .font(.system(size: 12, weight: .semibold))
                        Spacer()
                        if savedKeys.contains(key) {
                            Image(systemName: "checkmark.circle.fill")
                                .font(.system(size: 11))
                                .foregroundColor(Color(hex: "#22C55E"))
                        }
                    }

                    HStack(spacing: 6) {
                        SecureField("Paste API key…", text: binding(for: key))
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 11))
                        Button("Save") { saveSecret(for: key) }
                            .controlSize(.small)
                        if savedKeys.contains(key) {
                            Button("Clear") {
                                try? secretsStore.delete(key)
                                ipcClient.clearDaemonSecret(for: key)
                                keyDrafts[key] = ""
                                refreshSavedSecrets()
                                providerFeedback = "Removed \(key.displayName)."
                            }
                            .controlSize(.small)
                        }
                    }
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 10).fill(Color.primary.opacity(0.04)))
            }

            // Advanced Diagnostics (collapsed by default)
            DisclosureGroup("Developer & Diagnostics", isExpanded: $showAdvancedDiagnostics) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Memory: \(detectedUnifiedMemoryGB) GB · \(recommendedAppleSiliconProfile)")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundColor(.secondary)
                    Text("Local Hits \(ipcClient.localHitsCount) · Escalations \(ipcClient.escalationsCount) · Macros \(ipcClient.macroHitsCount)")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundColor(.secondary)

                    Toggle("Continuous screen stream", isOn: $ipcClient.continuousStreamingEnabled)
                        .font(.system(size: 11.5))

                    Toggle(
                        "Local debug telemetry (~/.openskydive/telemetry)",
                        isOn: Binding(
                            get: { ipcClient.debugTelemetryEnabled },
                            set: { ipcClient.setDebugTelemetryEnabled($0) }
                        )
                    )
                    .font(.system(size: 11.5))

                    HStack {
                        TextField("ws://127.0.0.1:4789/ws?role=actuator", text: $ipcClient.daemonURLString)
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 10.5, design: .monospaced))
                        Button("Reconnect") { ipcClient.reconnectNow() }
                            .controlSize(.small)
                    }

                    HStack {
                        Button("Open Web Inspector") {
                            if let url = URL(string: "http://127.0.0.1:4789") {
                                NSWorkspace.shared.open(url)
                            }
                        }
                        .controlSize(.small)
                        Button("Wipe Traces") {
                            Task { @MainActor in
                                let ok = await ipcClient.wipeDebugTelemetryAsync()
                                providerFeedback = ok ? "Wiped local debug traces." : "Failed to wipe traces."
                            }
                        }
                        .controlSize(.small)
                        Spacer()
                        Button("Refresh") {
                            refreshPermissions()
                            ipcClient.refreshLocalStatus()
                        }
                        .controlSize(.small)
                    }
                }
                .padding(.top, 6)
            }
            .font(.system(size: 11.5, weight: .medium))
            .padding(10)
            .background(RoundedRectangle(cornerRadius: 10).fill(Color.primary.opacity(0.03)))
        }
    }

    private var footerBar: some View {
        HStack {
            Text("⌥⌥ Voice · ⌃Space Bar · Esc×2 Stop")
                .font(.system(size: 10.5))
                .foregroundColor(.secondary)
            Spacer()
            Button("Quit") { onQuit() }
                .controlSize(.small)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
    }

    // MARK: - Helpers

    private var detectedUnifiedMemoryGB: Int {
        max(1, Int((Double(ProcessInfo.processInfo.physicalMemory) / 1_073_741_824.0).rounded()))
    }

    private var recommendedAppleSiliconProfile: String {
        detectedUnifiedMemoryGB >= 32 ? "Holo3-35B-A3B" : "Mage-VL-Cowork-4B"
    }

    private func binding(for key: SecretKey) -> Binding<String> {
        Binding(get: { keyDrafts[key] ?? "" }, set: { keyDrafts[key] = $0 })
    }

    private func saveSecret(for key: SecretKey) {
        let value = (keyDrafts[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return }
        do {
            try secretsStore.set(value, for: key)
            keyDrafts[key] = ""
            refreshSavedSecrets()
            providerFeedback = "Saved \(key.displayName), syncing to daemon…"
            Task { @MainActor in
                let result = await ipcClient.syncKeychainSecretsToDaemonAsync()
                if result.ok {
                    providerFeedback = "Saved \(key.displayName) & active in daemon."
                } else {
                    providerFeedback = "Saved to Keychain, but daemon sync failed (\(result.error ?? "offline"))."
                }
            }
        } catch {
            providerFeedback = error.localizedDescription
        }
    }

    private func refreshSavedSecrets() {
        var present: Set<SecretKey> = []
        for key in SecretKey.allCases where secretsStore.hasSecret(key) {
            present.insert(key)
        }
        savedKeys = present
    }

    private func refreshPermissions() {
        hasScreenPermission = ScreenCaptureEngine.hasScreenCapturePermission()
        hasAccessibilityPermission = AXTreeCollector.isAccessibilityTrusted(prompt: false)
        hasInputMonitoringPermission = CGPreflightListenEventAccess()
        hasMicrophonePermission = AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
        hasSpeechPermission = SFSpeechRecognizer.authorizationStatus() == .authorized
    }

    private func openPrivacyPane(_ pane: String) {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") {
            NSWorkspace.shared.open(url)
        }
    }

    private func startOpenAISIWCOAuth() {
        isRunningOAuth = true
        providerFeedback = "Finish sign-in in your browser…"
        Task {
            do {
                let callback = try await oauthHelper.authorize(config: .openAISIWCDefault)
                _ = try await oauthHelper.exchangeAndStoreOpenAITokens(
                    callback: callback,
                    config: .openAISIWCDefault,
                    store: secretsStore
                )
                ipcClient.syncKeychainSecretsToDaemon()
                refreshSavedSecrets()
                providerFeedback = "Connected to ChatGPT."
            } catch {
                providerFeedback = error.localizedDescription
            }
            isRunningOAuth = false
        }
    }
}

private struct PermissionRow: View {
    let title: String
    let granted: Bool
    let actionTitle: String
    let action: () -> Void

    var body: some View {
        HStack {
            Circle()
                .fill(granted ? Color(hex: "#22C55E") : Color.orange)
                .frame(width: 7, height: 7)
            Text(title)
                .font(.system(size: 11.5))
            Spacer()
            if granted {
                Image(systemName: "checkmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(Color(hex: "#22C55E"))
            } else {
                Button(actionTitle, action: action)
                    .controlSize(.small)
            }
        }
    }
}
