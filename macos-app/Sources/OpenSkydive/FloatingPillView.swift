import AppKit
import Combine
import SwiftUI

public enum PillInputMode: String, Sendable {
    case typing
    case voice
}

private final class FloatingPillPanel: NSPanel {
    override var canBecomeKey: Bool { true }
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
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        isMovableByWindowBackground = true
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
    }
}

private struct FrostedGlassBackground: NSViewRepresentable {
    let cornerRadius: CGFloat

    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .hudWindow
        view.blendingMode = .behindWindow
        view.state = .active
        view.wantsLayer = true
        view.layer?.cornerRadius = cornerRadius
        view.layer?.masksToBounds = true
        return view
    }

    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
        nsView.layer?.cornerRadius = cornerRadius
    }
}

@MainActor
public final class FloatingPillWindowController {
    private let ipcClient: DaemonIPCClient
    private let streamCaptureEngine: SCStreamCaptureEngine
    private let voiceEngine: VoiceStreamEngine
    private let panel: FloatingPillPanel
    private let hostingView: NSHostingView<FloatingPillView>
    private var cancellables: Set<AnyCancellable> = []

    public init(
        ipcClient: DaemonIPCClient,
        streamCaptureEngine: SCStreamCaptureEngine,
        voiceEngine: VoiceStreamEngine
    ) {
        self.ipcClient = ipcClient
        self.streamCaptureEngine = streamCaptureEngine
        self.voiceEngine = voiceEngine

        let initialRect = NSRect(x: 0, y: 0, width: 468, height: 60)
        self.panel = FloatingPillPanel(contentRect: initialRect)

        let view = FloatingPillView(
            ipcClient: ipcClient,
            streamCaptureEngine: streamCaptureEngine,
            voiceEngine: voiceEngine
        )
        self.hostingView = NSHostingView(rootView: view)
        self.panel.contentView = hostingView

        positionAtTopCenter()
        bindSizingUpdates()
    }

    public var isVisible: Bool {
        panel.isVisible
    }

    public func show(activateInput: Bool = false) {
        resizeToFitContent()
        panel.orderFrontRegardless()
        if activateInput {
            NSApp.activate()
            panel.makeKeyAndOrderFront(nil)
        }
    }

    public func hide() {
        if voiceEngine.voiceMode == .pushToTalk {
            voiceEngine.stop()
        }
        panel.orderOut(nil)
    }

    public func toggleVisibility() {
        if panel.isVisible && panel.isKeyWindow {
            hide()
        } else {
            show(activateInput: true)
        }
    }

    public func setPushToTalkActive(_ active: Bool) {
        if active {
            show(activateInput: false)
            voiceEngine.setPushToTalkActive(true)
            if ipcClient.daemonState == .idle {
                ipcClient.daemonState = .listening
            }
        } else {
            voiceEngine.setPushToTalkActive(false)
        }
    }

    /// Wispr Flow–style toggle invoked by double-tapping Option (`⌥ ⌥`):
    /// shows the pill without stealing focus from the user's active app and starts auto-send listening.
    public func toggleWisprVoiceCapture() {
        if voiceEngine.isManualDictationActive || voiceEngine.isPushToTalkActive {
            voiceEngine.toggleManualRecording()
        } else {
            show(activateInput: false)
            voiceEngine.startAutoSendDictation()
            if ipcClient.daemonState == .idle {
                ipcClient.daemonState = .listening
            }
        }
    }

    private func positionAtTopCenter() {
        guard let screen = NSScreen.main ?? NSScreen.screens.first else { return }
        let visible = screen.visibleFrame
        let size = hostingView.fittingSize
        let width = max(468, size.width)
        let height = max(56, size.height)
        let originX = visible.midX - width / 2.0
        let originY = visible.maxY - height - 16.0
        panel.setFrame(NSRect(x: originX, y: originY, width: width, height: height), display: true)
    }

    private func resizeToFitContent() {
        hostingView.layoutSubtreeIfNeeded()
        let currentFrame = panel.frame
        let fitting = hostingView.fittingSize
        let targetWidth = max(468, fitting.width)
        let targetHeight = max(56, fitting.height)
        let newOriginY = currentFrame.maxY - targetHeight
        let newOriginX = currentFrame.midX - targetWidth / 2.0
        panel.setFrame(
            NSRect(x: newOriginX, y: newOriginY, width: targetWidth, height: targetHeight),
            display: true,
            animate: true
        )
    }

    private func bindSizingUpdates() {
        ipcClient.$pendingConfirmation
            .receive(on: DispatchQueue.main)
            .sink { [weak self] confirmation in
                guard let self else { return }
                DispatchQueue.main.async {
                    if confirmation != nil {
                        self.show(activateInput: false)
                    } else {
                        self.resizeToFitContent()
                    }
                }
            }
            .store(in: &cancellables)

        ipcClient.$lastTurnSummary
            .receive(on: DispatchQueue.main)
            .sink { [weak self] summary in
                guard let self else { return }
                DispatchQueue.main.async {
                    if let summary, !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        self.show(activateInput: false)
                    } else {
                        self.resizeToFitContent()
                    }
                }
            }
            .store(in: &cancellables)

        voiceEngine.$isManualDictationActive
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                guard let self else { return }
                DispatchQueue.main.async {
                    self.resizeToFitContent()
                }
            }
            .store(in: &cancellables)
    }
}

// MARK: - Minimal Consumer Floating Mac Toolbar (Skydive + Clicky Aesthetic)

public struct FloatingPillView: View {
    @ObservedObject var ipcClient: DaemonIPCClient
    @ObservedObject var streamCaptureEngine: SCStreamCaptureEngine
    @ObservedObject var voiceEngine: VoiceStreamEngine

    @State private var promptText: String = ""
    @State private var showQuickControls: Bool = false
    @FocusState private var isInputFocused: Bool

    public init(
        ipcClient: DaemonIPCClient,
        streamCaptureEngine: SCStreamCaptureEngine,
        voiceEngine: VoiceStreamEngine
    ) {
        self.ipcClient = ipcClient
        self.streamCaptureEngine = streamCaptureEngine
        self.voiceEngine = voiceEngine
    }

    public var body: some View {
        VStack(spacing: 10) {
            pillBar

            if let confirmation = ipcClient.pendingConfirmation {
                ConfirmationCardView(
                    confirmation: confirmation,
                    onApprove: { ipcClient.respondToConfirmation(approved: true) },
                    onDeny: { ipcClient.respondToConfirmation(approved: false) }
                )
                .transition(.move(edge: .top).combined(with: .opacity))
            } else if let summary = ipcClient.lastTurnSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !summary.isEmpty,
                      !isVoiceListening
            {
                ResponseBubbleView(
                    text: summary,
                    isError: ipcClient.daemonState == .error,
                    onDismiss: { ipcClient.dismissLastTurnSummary() }
                )
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .padding(8)
        .frame(width: 468)
        .animation(.spring(response: 0.28, dampingFraction: 0.86), value: ipcClient.pendingConfirmation?.id)
        .animation(.spring(response: 0.26, dampingFraction: 0.88), value: ipcClient.lastTurnSummary)
    }

    private var isVoiceListening: Bool {
        voiceEngine.isManualDictationActive
            || voiceEngine.isPushToTalkActive
            || voiceEngine.isFinalizingUtterance
            || (voiceEngine.isHandsFreeEnabled && voiceEngine.isSpeechDetected)
    }

    private var shouldShowWaveform: Bool {
        isVoiceListening || voiceEngine.isCapturingUtterance
    }

    private var shouldShowLiveVoiceTranscript: Bool {
        isVoiceListening
    }

    private var pillBar: some View {
        HStack(spacing: 10) {
            LuminousOrb(
                state: ipcClient.daemonState,
                isConnected: ipcClient.connectionState == .connected,
                isSpeaking: voiceEngine.isSpeechDetected || voiceEngine.isPushToTalkActive || voiceEngine.isManualDictationActive
            )

            // Wispr Flow Voice Toggle (double-tap Option or Cmd+D)
            Button {
                toggleVoiceCapture()
            } label: {
                Image(systemName: isVoiceListening ? "mic.fill" : "mic")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundColor(isVoiceListening ? .white : .white.opacity(0.78))
                    .frame(width: 30, height: 30)
                    .background(
                        Circle()
                            .fill(
                                isVoiceListening
                                    ? Color(hex: "#38BDF8").opacity(0.90)
                                    : Color.white.opacity(0.10)
                            )
                    )
            }
            .buttonStyle(.plain)
            .keyboardShortcut("d", modifiers: .command)
            .help("Start/stop voice — auto-runs when you finish speaking (Double-tap ⌥ or Cmd+D)")

            if shouldShowWaveform {
                AudioRMSWaveformBar(
                    levels: voiceEngine.rmsHistory,
                    isActive: voiceEngine.isSpeechDetected || voiceEngine.isPushToTalkActive || voiceEngine.isCapturingUtterance
                )
                .fixedSize()
            }

            if shouldShowLiveVoiceTranscript {
                HStack(spacing: 8) {
                    Text(voicePromptStatusText)
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundColor(.white.opacity(0.94))
                        .lineLimit(1)
                        .truncationMode(.head)
                    Spacer(minLength: 4)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                TextField("Ask OpenSkydive… or double-tap ⌥", text: $promptText)
                    .textFieldStyle(.plain)
                    .font(.system(size: 14, weight: .regular))
                    .foregroundColor(.white)
                    .frame(minWidth: 120, maxWidth: .infinity)
                    .focused($isInputFocused)
                    .onSubmit {
                        submitTypedInstruction()
                    }
            }

            // Discreet Quick Controls Popover
            Button {
                showQuickControls.toggle()
            } label: {
                Image(systemName: "slider.horizontal.3")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundColor(.white.opacity(0.68))
                    .frame(width: 26, height: 26)
                    .background(Circle().fill(Color.white.opacity(0.07)))
            }
            .buttonStyle(.plain)
            .help("Quick controls")
            .popover(isPresented: $showQuickControls, arrowEdge: .bottom) {
                quickControlsPopover
            }

            // Primary Action / Stop Button
            Button {
                if isBusy {
                    ipcClient.triggerHumanTakeover(reason: .stopButton)
                } else {
                    submitTypedInstruction()
                }
            } label: {
                Image(systemName: isBusy ? "stop.fill" : "arrow.up")
                    .font(.system(size: isBusy ? 11 : 13.5, weight: .bold))
                    .foregroundColor(.white)
                    .frame(width: 30, height: 30)
                    .background(
                        Circle()
                            .fill(
                                isBusy
                                    ? Color(hex: "#EF4444")
                                    : (promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                        ? Color.white.opacity(0.14)
                                        : Color(hex: "#38BDF8"))
                            )
                    )
            }
            .buttonStyle(.plain)
            .help(isBusy ? "Stop (or double-tap Esc)" : "Run")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
            ZStack {
                FrostedGlassBackground(cornerRadius: 26)
                Capsule()
                    .fill(Color(red: 0.09, green: 0.10, blue: 0.14).opacity(0.62))
                Capsule()
                    .stroke(
                        LinearGradient(
                            colors: [Color.white.opacity(0.28), Color.white.opacity(0.08)],
                            startPoint: .top,
                            endPoint: .bottom
                        ),
                        lineWidth: 0.9
                    )
            }
            .shadow(color: Color.black.opacity(0.32), radius: 22, y: 10)
        )
    }

    private var quickControlsPopover: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Voice Listening")
                    .font(.system(size: 12, weight: .semibold))
                Spacer()
                Picker("", selection: Binding(
                    get: { voiceEngine.isHandsFreeEnabled },
                    set: { voiceEngine.isHandsFreeEnabled = $0 }
                )) {
                    Text("Push-to-Talk").tag(false)
                    Text("Hands-Free").tag(true)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 170)
            }

            HStack {
                Text("Pointer Speed")
                    .font(.system(size: 12, weight: .semibold))
                Spacer()
                Picker("", selection: $ipcClient.cursorSpeed) {
                    Text("Gentle").tag(CursorSpeed.deliberate)
                    Text("Balanced").tag(CursorSpeed.balanced)
                    Text("Fast").tag(CursorSpeed.fast)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 170)
            }

            Divider()

            HStack {
                Circle()
                    .fill(ipcClient.localModelsEnabled ? Color(hex: "#22C55E") : Color.secondary)
                    .frame(width: 7, height: 7)
                Text(ipcClient.localModelsEnabled ? "Private on-Mac mode active" : "Cloud mode active")
                    .font(.system(size: 11.5))
                    .foregroundColor(.secondary)
                Spacer()
                Text("Esc × 2 to stop")
                    .font(.system(size: 10.5))
                    .foregroundColor(.secondary)
            }
        }
        .padding(14)
        .frame(width: 280)
    }

    private var voicePromptStatusText: String {
        if !voiceEngine.partialTranscript.isEmpty {
            return voiceEngine.partialTranscript
        }
        if let err = voiceEngine.errorMessage, !err.isEmpty {
            return err
        }
        if voiceEngine.isFinalizingUtterance {
            return "Running…"
        }
        if voiceEngine.isManualDictationActive || voiceEngine.isCapturingUtterance {
            return "Listening — pause to run"
        }
        if voiceEngine.isHandsFreeEnabled {
            return "Listening — just speak"
        }
        return "Double-tap ⌥ to speak"
    }

    private var isBusy: Bool {
        switch ipcClient.daemonState {
        case .thinking, .acting, .awaitingConfirmation:
            return true
        default:
            return false
        }
    }

    private func toggleVoiceCapture() {
        voiceEngine.toggleManualRecording()
        if voiceEngine.isManualDictationActive && ipcClient.daemonState == .idle {
            ipcClient.daemonState = .listening
        }
    }

    private func submitTypedInstruction() {
        let trimmed = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        promptText = ""
        ipcClient.submitInstruction(trimmed, source: .text)
    }
}

private struct AudioRMSWaveformBar: View {
    let levels: [Double]
    let isActive: Bool

    var body: some View {
        HStack(alignment: .center, spacing: 2.5) {
            ForEach(Array(levels.suffix(6).enumerated()), id: \.offset) { _, level in
                let clamped = min(1.0, max(0.0, level))
                let barHeight = 4.0 + clamped * 14.0
                Capsule()
                    .fill(isActive ? Color(hex: "#38BDF8") : Color.white.opacity(0.35))
                    .frame(width: 2.6, height: CGFloat(barHeight))
                    .animation(.easeOut(duration: 0.08), value: barHeight)
            }
        }
        .frame(height: 18)
    }
}

private struct LuminousOrb: View {
    let state: DaemonStatusState
    let isConnected: Bool
    let isSpeaking: Bool
    @State private var breathe = false

    private var primaryColor: Color {
        guard isConnected else { return Color.gray.opacity(0.7) }
        if isSpeaking { return Color(hex: "#38BDF8") }
        switch state {
        case .idle: return Color(hex: "#38BDF8")
        case .listening: return Color(hex: "#818CF8")
        case .thinking: return Color(hex: "#60A5FA")
        case .acting: return Color(hex: "#2DD4BF")
        case .awaitingConfirmation: return Color(hex: "#F59E0B")
        case .pausedTakeover, .error: return Color(hex: "#F87171")
        }
    }

    private var isActive: Bool {
        isConnected && (isSpeaking || state != .idle)
    }

    var body: some View {
        ZStack {
            Circle()
                .fill(primaryColor.opacity(isActive ? 0.36 : 0.18))
                .frame(width: 22, height: 22)
                .scaleEffect(breathe && isActive ? 1.28 : 0.92)
                .animation(.easeInOut(duration: 1.0).repeatForever(autoreverses: true), value: breathe)

            Circle()
                .fill(
                    RadialGradient(
                        colors: [.white.opacity(0.9), primaryColor],
                        center: .topLeading,
                        startRadius: 1,
                        endRadius: 9
                    )
                )
                .frame(width: 11, height: 11)
                .shadow(color: primaryColor.opacity(0.75), radius: 5)
        }
        .frame(width: 22, height: 22)
        .onAppear { breathe = true }
    }
}

private struct ConfirmationCardView: View {
    let confirmation: ConfirmationRequest
    let onApprove: () -> Void
    let onDeny: () -> Void

    private var accentColor: Color {
        switch confirmation.safety.risk {
        case .safe: return Color(hex: "#22C55E")
        case .moderate: return Color(hex: "#F59E0B")
        case .high, .blocked: return Color(hex: "#EF4444")
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: "hand.raised.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundColor(accentColor)
                    .frame(width: 28, height: 28)
                    .background(Circle().fill(accentColor.opacity(0.16)))

                VStack(alignment: .leading, spacing: 2) {
                    Text(confirmation.action.humanSummary)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundColor(.white)
                    Text(confirmation.activeWindowTitle.isEmpty
                        ? confirmation.safety.reason
                        : "In \(confirmation.activeWindowTitle) · \(confirmation.safety.reason)")
                        .font(.system(size: 11.5))
                        .foregroundColor(.white.opacity(0.72))
                        .lineLimit(2)
                }
                Spacer(minLength: 0)
            }

            HStack(spacing: 8) {
                Button(action: onDeny) {
                    Text("Cancel")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundColor(.white.opacity(0.9))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .background(
                            Capsule().fill(Color.white.opacity(0.11))
                        )
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.escape, modifiers: [])

                Button(action: onApprove) {
                    Text("Allow")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundColor(.white)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .background(
                            Capsule().fill(accentColor)
                        )
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.return, modifiers: [])
            }
        }
        .padding(14)
        .background(
            ZStack {
                FrostedGlassBackground(cornerRadius: 18)
                RoundedRectangle(cornerRadius: 18)
                    .fill(Color(red: 0.09, green: 0.10, blue: 0.14).opacity(0.78))
                RoundedRectangle(cornerRadius: 18)
                    .stroke(Color.white.opacity(0.18), lineWidth: 0.9)
            }
            .shadow(color: Color.black.opacity(0.36), radius: 20, y: 10)
        )
    }
}

private struct ResponseBubbleView: View {
    let text: String
    let isError: Bool
    let onDismiss: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "sparkles")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundColor(isError ? Color(hex: "#F59E0B") : Color(hex: "#38BDF8"))
                .padding(.top, 2)

            Text(text)
                .font(.system(size: 12.5, weight: .regular))
                .foregroundColor(.white.opacity(0.92))
                .lineLimit(5)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundColor(.white.opacity(0.55))
                    .frame(width: 20, height: 20)
                    .background(Circle().fill(Color.white.opacity(0.08)))
            }
            .buttonStyle(.plain)
            .help("Dismiss")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(
            ZStack {
                FrostedGlassBackground(cornerRadius: 16)
                RoundedRectangle(cornerRadius: 16)
                    .fill(Color(red: 0.09, green: 0.10, blue: 0.14).opacity(0.74))
                RoundedRectangle(cornerRadius: 16)
                    .stroke(Color.white.opacity(0.16), lineWidth: 0.85)
            }
            .shadow(color: Color.black.opacity(0.30), radius: 18, y: 8)
        )
    }
}
