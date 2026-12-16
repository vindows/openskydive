import AppKit
import SwiftUI

@MainActor
public final class OpenSkydiveAppDelegate: NSObject, NSApplicationDelegate {
    private var blackoutManager: PrivacyBlackoutManager!
    private var captureEngine: ScreenCaptureEngine!
    private var streamCaptureEngine: SCStreamCaptureEngine!
    private var voiceEngine: VoiceStreamEngine!
    private var actuator: HIDActuator!
    private var takeoverMonitor: HumanTakeoverMonitor!
    private var ipcClient: DaemonIPCClient!
    private var overlayController: OverlayWindowController!
    private var pillController: FloatingPillWindowController!
    private var menuBarController: MenuBarController!

    public func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        let blackout = PrivacyBlackoutManager()
        let axCollector = AXTreeCollector()
        let ocrCollector = VisionOCRCollector()
        let capture = ScreenCaptureEngine(
            blackoutManager: blackout,
            axCollector: axCollector,
            ocrCollector: ocrCollector
        )
        let streamCapture = SCStreamCaptureEngine(
            blackoutManager: blackout,
            fallbackEngine: capture,
            axCollector: axCollector
        )
        let voice = VoiceStreamEngine()
        let hidActuator = HIDActuator()
        let monitor = HumanTakeoverMonitor()

        let client = DaemonIPCClient(
            captureEngine: capture,
            streamCaptureEngine: streamCapture,
            voiceEngine: voice,
            actuator: hidActuator,
            takeoverMonitor: monitor,
            secretsStore: .shared
        )

        let overlay = OverlayWindowController(ipcClient: client)
        let pill = FloatingPillWindowController(
            ipcClient: client,
            streamCaptureEngine: streamCapture,
            voiceEngine: voice
        )
        let menuBar = MenuBarController(
            ipcClient: client,
            blackoutManager: blackout,
            pillController: pill,
            streamCaptureEngine: streamCapture,
            voiceEngine: voice,
            secretsStore: .shared,
            onQuit: { [weak self] in
                self?.shutdownAndTerminate()
            }
        )

        // Wire sub-5ms physical human takeover, Double-Esc panic abort, and global shortcuts.
        monitor.onPhysicalHumanTakeover = { [weak hidActuator, weak client] reason in
            // Flip actuator abort flag synchronously before jumping to MainActor so HID stops immediately.
            hidActuator?.requestImmediateAbort()
            Task { @MainActor [weak client] in
                client?.triggerHumanTakeover(reason: reason)
            }
        }

        monitor.onPanicAbort = { [weak hidActuator, weak client] in
            hidActuator?.requestImmediateAbort()
            Task { @MainActor [weak client] in
                client?.triggerHumanTakeover(reason: .doubleEsc)
            }
        }

        monitor.onTogglePillOrVoice = { [weak pill] in
            Task { @MainActor [weak pill] in
                pill?.toggleVisibility()
            }
        }

        monitor.onPushToTalkChanged = { [weak pill] isHeld in
            Task { @MainActor [weak pill] in
                pill?.setPushToTalkActive(isHeld)
            }
        }

        monitor.onDoubleTapVoiceToggle = { [weak pill] in
            Task { @MainActor [weak pill] in
                pill?.toggleWisprVoiceCapture()
            }
        }

        self.blackoutManager = blackout
        self.captureEngine = capture
        self.streamCaptureEngine = streamCapture
        self.voiceEngine = voice
        self.actuator = hidActuator
        self.takeoverMonitor = monitor
        self.ipcClient = client
        self.overlayController = overlay
        self.pillController = pill
        self.menuBarController = menuBar

        _ = monitor.start()
        pill.show(activateInput: false)
        client.start()
    }

    public func applicationWillTerminate(_ notification: Notification) {
        teardownSubsystems()
    }

    private func shutdownAndTerminate() {
        teardownSubsystems()
        NSApp.terminate(nil)
    }

    private func teardownSubsystems() {
        takeoverMonitor?.stop()
        voiceEngine?.teardown()
        streamCaptureEngine?.teardown()
        ipcClient?.teardown()
        overlayController?.teardown()
    }
}

@main
public struct OpenSkydiveApp: App {
    @NSApplicationDelegateAdaptor(OpenSkydiveAppDelegate.self) private var appDelegate

    public init() {}

    public var body: some Scene {
        Settings {
            EmptyView()
        }
    }
}
