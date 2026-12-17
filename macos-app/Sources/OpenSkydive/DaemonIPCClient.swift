import AppKit
import Darwin
import Foundation

public enum DaemonConnectionState: Equatable, Sendable {
    case disconnected
    case connecting
    case connected
    case reconnecting(attempt: Int)

    public var label: String {
        switch self {
        case .disconnected: return "Disconnected"
        case .connecting: return "Connecting..."
        case .connected: return "Connected"
        case let .reconnecting(attempt): return "Reconnecting (#\(attempt))..."
        }
    }
}

private final class WebSocketOpenDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    var onOpen: (@Sendable (URLSessionWebSocketTask) -> Void)?

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocolName: String?
    ) {
        onOpen?(webSocketTask)
    }
}

private struct VoiceModeSyncPayload: Encodable, Sendable {
    let mode: String
}

private struct LocalMlxConfigSyncPayload: Encodable, Sendable {
    let localModelsEnabled: Bool
    let LOCAL_MLX_URL: String
}

private struct SecretsConfigSyncPayload: Encodable, Sendable {
    let keys: [String: String]
}

private struct DebugTelemetryTogglePayload: Encodable, Sendable {
    let debugTelemetryEnabled: Bool
}

private struct TelemetryIngestPayload: Encodable, Sendable {
    let source: String
    let kind: String
    let name: String
    let status: String
    let turnId: Int?
    let durationMs: Double?
    let attributes: [String: String]
    let error: String?
}

private struct LocalStatusResponse: Decodable, Sendable {
    struct SidecarInfo: Decodable, Sendable {
        let ok: Bool?
        let healthy: Bool?
        let backend: String?
        let loadedModels: [String]?
        let memoryPressure: String?
    }

    struct MetricsInfo: Decodable, Sendable {
        let localHitsCount: Int?
        let localHits: Int?
        let escalationsCount: Int?
        let cloudEscalationsCount: Int?
        let macroHitsCount: Int?
        let macroHits: Int?
    }

    let mlxHealthy: Bool?
    let sidecarHealthy: Bool?
    let online: Bool?
    let localModelsEnabled: Bool?
    let mlxBackend: String?
    let backend: String?
    let mlxLoadedModels: [String]?
    let loadedModels: [String]?
    let memoryPressure: String?
    let localHitsCount: Int?
    let escalationsCount: Int?
    let cloudEscalationsCount: Int?
    let macroHitsCount: Int?
    let sidecar: SidecarInfo?
    let mlxHealth: SidecarInfo?
    let metrics: MetricsInfo?
}

/// Thread-safe holder so `DaemonIPCClient.deinit` (nonisolated in Swift 5.9) can cleanly release
/// `NotificationCenter` observers, `DispatchSourceMemoryPressure`, and `URLSession`.
private final class DaemonClientCleanupResources: @unchecked Sendable {
    private let lock = NSLock()
    private var workspaceObserver: NSObjectProtocol?
    private var memoryPressureSource: DispatchSourceMemoryPressure?
    private var session: URLSession?
    private weak var wsDelegate: WebSocketOpenDelegate?

    func registerSession(_ session: URLSession, delegate: WebSocketOpenDelegate) {
        lock.lock()
        self.session = session
        self.wsDelegate = delegate
        lock.unlock()
    }

    func setWorkspaceObserver(_ observer: NSObjectProtocol?) {
        lock.lock()
        let previous = workspaceObserver
        workspaceObserver = observer
        lock.unlock()
        if let previous {
            NSWorkspace.shared.notificationCenter.removeObserver(previous)
        }
    }

    func hasWorkspaceObserver() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return workspaceObserver != nil
    }

    func setMemoryPressureSource(_ source: DispatchSourceMemoryPressure?) {
        lock.lock()
        let previous = memoryPressureSource
        memoryPressureSource = source
        lock.unlock()
        previous?.cancel()
    }

    func memoryPressureData() -> DispatchSource.MemoryPressureEvent? {
        lock.lock()
        defer { lock.unlock() }
        return memoryPressureSource?.data
    }

    func hasMemoryPressureSource() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return memoryPressureSource != nil
    }

    func stopObserversAndSources() {
        lock.lock()
        let obs = workspaceObserver
        let source = memoryPressureSource
        workspaceObserver = nil
        memoryPressureSource = nil
        lock.unlock()

        if let obs {
            NSWorkspace.shared.notificationCenter.removeObserver(obs)
        }
        source?.cancel()
    }

    func invalidateAll() {
        lock.lock()
        let obs = workspaceObserver
        let source = memoryPressureSource
        let activeSession = session
        let delegate = wsDelegate
        workspaceObserver = nil
        memoryPressureSource = nil
        session = nil
        wsDelegate = nil
        lock.unlock()

        if let obs {
            NSWorkspace.shared.notificationCenter.removeObserver(obs)
        }
        source?.cancel()
        delegate?.onOpen = nil
        activeSession?.invalidateAndCancel()
    }

    deinit {
        invalidateAll()
    }
}

@MainActor
public final class DaemonIPCClient: ObservableObject {
    nonisolated public static let defaultWebSocketURL = "ws://127.0.0.1:4789/ws?role=actuator"
    nonisolated public static let defaultLocalMlxURL = "http://127.0.0.1:4791"

    private static let daemonURLStorageKey = "com.openskydive.daemon.url"
    private static let localMlxURLStorageKey = "com.openskydive.localMlx.url"
    private static let autoLaunchStorageKey = "com.openskydive.daemon.autoLaunch"
    private static let cursorSpeedStorageKey = "com.openskydive.hid.cursorSpeed"
    private static let continuousStreamingStorageKey = "com.openskydive.capture.continuousStreaming"

    @Published public var connectionState: DaemonConnectionState = .disconnected
    @Published public var daemonState: DaemonStatusState = .idle
    @Published public var statusMessage: String = "Ready"
    @Published public var currentTurnId: Int?
    @Published public var activeTier: ExecutionTier?
    @Published public var lastLatencyMs: Double?
    @Published public var recentTelemetry: [TelemetryStep] = []
    @Published public var pendingConfirmation: ConfirmationRequest?
    @Published public var activeAnnotations: [OverlayAnnotation] = []
    @Published public var localModelsEnabled: Bool = false
    @Published public var localMlxHealthy: Bool = false
    @Published public var localMlxBackend: String = "offline"
    @Published public var localLoadedModels: [String] = []
    @Published public var memoryPressureLevel: MemoryPressureLevel = .normal
    @Published public var localHitsCount: Int = 0
    @Published public var escalationsCount: Int = 0
    @Published public var macroHitsCount: Int = 0
    @Published public var debugTelemetryEnabled: Bool = true
    @Published public var lastTurnSummary: String?
    @Published public var isManagedDaemonRunning: Bool = false
    @Published public var liveCursorPosition: CGPoint?

    @Published public var daemonURLString: String {
        didSet { UserDefaults.standard.set(daemonURLString, forKey: Self.daemonURLStorageKey) }
    }

    @Published public var localMlxURLString: String {
        didSet { UserDefaults.standard.set(localMlxURLString, forKey: Self.localMlxURLStorageKey) }
    }

    @Published public var autoLaunchDaemon: Bool {
        didSet { UserDefaults.standard.set(autoLaunchDaemon, forKey: Self.autoLaunchStorageKey) }
    }

    @Published public var cursorSpeed: CursorSpeed {
        didSet { UserDefaults.standard.set(cursorSpeed.rawValue, forKey: Self.cursorSpeedStorageKey) }
    }

    @Published public var continuousStreamingEnabled: Bool {
        didSet {
            UserDefaults.standard.set(continuousStreamingEnabled, forKey: Self.continuousStreamingStorageKey)
            syncContinuousStreamState()
        }
    }

    private let captureEngine: ScreenCaptureEngine
    private weak var streamCaptureEngine: SCStreamCaptureEngine?
    private weak var voiceEngine: VoiceStreamEngine?
    private let actuator: HIDActuator
    private let takeoverMonitor: HumanTakeoverMonitor
    private let secretsStore: KeychainSecretsStore

    private let wsDelegate: WebSocketOpenDelegate
    private let session: URLSession
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    private var webSocketTask: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var currentExecutionTask: Task<Void, Never>?
    private var voiceModeSyncTask: Task<Void, Never>?
    private var localConfigSyncTask: Task<Void, Never>?
    private var localStatusRefreshTask: Task<Void, Never>?
    private var annotationTTLTasks: [String: Task<Void, Never>] = [:]
    nonisolated private let cleanupResources = DaemonClientCleanupResources()
    private var lastTargetApp: NSRunningApplication?
    private var daemonProcess: Process?
    private var lastEmittedFrameTimestampMs: Double = 0
    private var didCancelLocalExecutionForBargeIn: Bool = false

    private var reconnectAttempt: Int = 0
    private var shouldStayConnected: Bool = false
    private var hasRegisteredCurrentSocket: Bool = false

    public init(
        captureEngine: ScreenCaptureEngine,
        streamCaptureEngine: SCStreamCaptureEngine? = nil,
        voiceEngine: VoiceStreamEngine? = nil,
        actuator: HIDActuator,
        takeoverMonitor: HumanTakeoverMonitor,
        secretsStore: KeychainSecretsStore = .shared
    ) {
        self.captureEngine = captureEngine
        self.streamCaptureEngine = streamCaptureEngine
        self.voiceEngine = voiceEngine
        self.actuator = actuator
        self.takeoverMonitor = takeoverMonitor
        self.secretsStore = secretsStore

        let config = URLSessionConfiguration.default
        config.waitsForConnectivity = false
        let delegate = WebSocketOpenDelegate()
        self.wsDelegate = delegate
        let urlSession = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        self.session = urlSession
        self.cleanupResources.registerSession(urlSession, delegate: delegate)

        let defaults = UserDefaults.standard
        self.daemonURLString = defaults.string(forKey: Self.daemonURLStorageKey) ?? Self.defaultWebSocketURL
        self.localMlxURLString = defaults.string(forKey: Self.localMlxURLStorageKey) ?? Self.defaultLocalMlxURL
        self.autoLaunchDaemon = defaults.object(forKey: Self.autoLaunchStorageKey) as? Bool ?? false
        self.continuousStreamingEnabled = defaults.object(forKey: Self.continuousStreamingStorageKey) as? Bool ?? true
        if let savedSpeed = defaults.string(forKey: Self.cursorSpeedStorageKey),
           let parsed = CursorSpeed(rawValue: savedSpeed)
        {
            self.cursorSpeed = parsed
        } else {
            self.cursorSpeed = .balanced
        }

        if let frontApp = NSWorkspace.shared.frontmostApplication,
           !Self.isSelfApplication(frontApp)
        {
            self.lastTargetApp = frontApp
        }

        self.wsDelegate.onOpen = { [weak self] openedTask in
            Task { @MainActor [weak self] in
                guard let self, self.webSocketTask === openedTask else { return }
                self.handleSocketOpened(task: openedTask)
            }
        }

        self.actuator.onCursorMoved = { [weak self] point in
            Task { @MainActor [weak self] in
                guard let self, self.daemonState == .acting, !self.actuator.isAborted else {
                    return
                }
                self.liveCursorPosition = point
            }
        }

        bindStreamingEngines()
        setupWorkspaceAppObserver()
        setupMemoryPressureMonitor()
    }

    public func attachStreamingEngines(
        streamCaptureEngine: SCStreamCaptureEngine?,
        voiceEngine: VoiceStreamEngine?
    ) {
        self.streamCaptureEngine = streamCaptureEngine
        self.voiceEngine = voiceEngine
        bindStreamingEngines()
        if connectionState == .connected, let mode = voiceEngine?.voiceMode {
            syncVoiceModeToDaemon(mode)
        }
    }

    private func bindStreamingEngines() {
        streamCaptureEngine?.onFrameSnapshot = { [weak self] snapshot in
            self?.handleStreamFrameSnapshot(snapshot)
        }

        voiceEngine?.onAudioChunk = { [weak self] chunk in
            self?.handleVoiceAudioChunk(chunk)
        }

        voiceEngine?.onBargeIn = { [weak self] in
            self?.handleVoiceBargeIn()
        }

        voiceEngine?.onVoiceModeChanged = { [weak self] mode in
            self?.syncVoiceModeToDaemon(mode)
        }

        voiceEngine?.onVoiceDiagnostic = { [weak self] name, status, attributes, error in
            self?.emitDebugTelemetry(
                kind: "macos.voice",
                name: name,
                status: status,
                attributes: attributes,
                error: error
            )
        }

        voiceEngine?.isAgentBusyProvider = { [weak self] in
            guard let self else { return false }
            if self.actuator.isSpeaking {
                return true
            }
            switch self.daemonState {
            case .thinking, .acting, .awaitingConfirmation:
                return true
            default:
                return false
            }
        }
    }

    private static func daemonHTTPURL(from rawWSURLString: String, path: String) -> URL? {
        guard var components = URLComponents(string: rawWSURLString) else {
            return nil
        }
        switch components.scheme?.lowercased() {
        case "ws":
            components.scheme = "http"
        case "wss":
            components.scheme = "https"
        case "http", "https":
            break
        default:
            components.scheme = "http"
        }
        components.path = path
        components.query = nil
        components.fragment = nil
        return components.url
    }

    public func syncVoiceModeToDaemon(_ mode: VoiceCaptureMode) {
        guard let url = Self.daemonHTTPURL(from: daemonURLString, path: "/api/voice/mode") else {
            return
        }
        guard let body = try? encoder.encode(VoiceModeSyncPayload(mode: mode.rawValue)) else {
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 5
        request.httpBody = body

        let activeSession = session
        voiceModeSyncTask?.cancel()
        voiceModeSyncTask = Task {
            do {
                _ = try await activeSession.data(for: request)
            } catch {
                // Best-effort sync; next WebSocket open/reconnect re-syncs automatically.
            }
        }
    }

    public func setLocalMlxEnabled(_ enabled: Bool, url: String = DaemonIPCClient.defaultLocalMlxURL) {
        let trimmedUrl = url.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedUrl = trimmedUrl.isEmpty ? Self.defaultLocalMlxURL : trimmedUrl
        localModelsEnabled = enabled
        localMlxURLString = resolvedUrl

        guard let endpoint = Self.daemonHTTPURL(from: daemonURLString, path: "/api/config") else {
            return
        }
        let payload = LocalMlxConfigSyncPayload(
            localModelsEnabled: enabled,
            LOCAL_MLX_URL: resolvedUrl
        )
        guard let body = try? encoder.encode(payload) else {
            return
        }

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 5
        request.httpBody = body

        let activeSession = session
        localConfigSyncTask?.cancel()
        localConfigSyncTask = Task { [weak self] in
            do {
                _ = try await activeSession.data(for: request)
            } catch {
                // Best-effort sync; status poll will reconcile when daemon is reachable.
            }
            await MainActor.run {
                self?.refreshLocalStatus()
            }
        }
    }

    /// Syncs all non-empty API keys & ChatGPT SIWC tokens from macOS Keychain to the running daemon.
    public func syncKeychainSecretsToDaemon() {
        let env = secretsStore.daemonEnvironmentVariables()
        guard !env.isEmpty else { return }
        postDaemonSecretsPatch(env)
    }

    /// Awaits Keychain → daemon config sync and reports whether the running daemon accepted it.
    public func syncKeychainSecretsToDaemonAsync() async -> (ok: Bool, error: String?) {
        let env = secretsStore.daemonEnvironmentVariables()
        guard !env.isEmpty else { return (true, nil) }
        return await postDaemonSecretsPatchAsync(env)
    }

    /// Explicitly removes a cleared Keychain secret from the running daemon's in-memory config.
    public func clearDaemonSecret(for key: SecretKey) {
        postDaemonSecretsPatch([key.environmentVariableName: ""])
    }

    public func dismissLastTurnSummary() {
        lastTurnSummary = nil
    }

    public func setDebugTelemetryEnabled(_ enabled: Bool) {
        debugTelemetryEnabled = enabled
        guard let endpoint = Self.daemonHTTPURL(from: daemonURLString, path: "/api/config"),
              let body = try? encoder.encode(DebugTelemetryTogglePayload(debugTelemetryEnabled: enabled))
        else {
            return
        }
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 4
        request.httpBody = body
        Task {
            _ = try? await session.data(for: request)
        }
    }

    public func wipeDebugTelemetryAsync() async -> Bool {
        guard let endpoint = Self.daemonHTTPURL(from: daemonURLString, path: "/api/telemetry/traces") else {
            return false
        }
        var request = URLRequest(url: endpoint)
        request.httpMethod = "DELETE"
        request.timeoutInterval = 4
        do {
            let (_, response) = try await session.data(for: request)
            return (response as? HTTPURLResponse).map { (200 ..< 300).contains($0.statusCode) } ?? false
        } catch {
            return false
        }
    }

    public func emitDebugTelemetry(
        kind: String,
        name: String,
        status: String = "ok",
        turnId: Int? = nil,
        durationMs: Double? = nil,
        attributes: [String: String] = [:],
        error: String? = nil
    ) {
        guard debugTelemetryEnabled else { return }
        guard let endpoint = Self.daemonHTTPURL(from: daemonURLString, path: "/api/telemetry/ingest"),
              let body = try? encoder.encode(
                TelemetryIngestPayload(
                    source: "macos",
                    kind: kind,
                    name: name,
                    status: status,
                    turnId: turnId,
                    durationMs: durationMs,
                    attributes: attributes,
                    error: error
                )
              )
        else {
            return
        }
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 3
        request.httpBody = body
        Task {
            _ = try? await session.data(for: request)
        }
    }

    private func postDaemonSecretsPatch(_ keys: [String: String]) {
        Task {
            _ = await postDaemonSecretsPatchAsync(keys)
        }
    }

    private func postDaemonSecretsPatchAsync(_ keys: [String: String]) async -> (ok: Bool, error: String?) {
        guard let endpoint = Self.daemonHTTPURL(from: daemonURLString, path: "/api/config"),
              let body = try? encoder.encode(SecretsConfigSyncPayload(keys: keys))
        else {
            return (false, "Invalid daemon URL")
        }

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 5
        request.httpBody = body

        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return (false, "No HTTP response from daemon")
            }
            let keyNames = keys.keys.sorted().joined(separator: ",")
            if (200 ..< 300).contains(http.statusCode) {
                emitDebugTelemetry(
                    kind: "macos.keychain_sync",
                    name: "sync_ok",
                    attributes: ["keys": keyNames]
                )
                return (true, nil)
            }
            let detail = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let errMsg = "HTTP \(http.statusCode)\(detail.isEmpty ? "" : ": \(detail.prefix(140))")"
            emitDebugTelemetry(
                kind: "macos.keychain_sync",
                name: "sync_failed",
                status: "error",
                attributes: ["keys": keyNames],
                error: errMsg
            )
            return (false, errMsg)
        } catch {
            return (false, error.localizedDescription)
        }
    }

    public func refreshLocalStatus() {
        guard let endpoint = Self.daemonHTTPURL(from: daemonURLString, path: "/api/local/status") else {
            return
        }
        var request = URLRequest(url: endpoint)
        request.httpMethod = "GET"
        request.timeoutInterval = 4

        let activeSession = session
        let jsonDecoder = JSONDecoder()
        localStatusRefreshTask?.cancel()
        localStatusRefreshTask = Task { [weak self] in
            do {
                let (data, response) = try await activeSession.data(for: request)
                guard let http = response as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode) else {
                    return
                }
                let decoded = try jsonDecoder.decode(LocalStatusResponse.self, from: data)
                await MainActor.run {
                    guard let self else { return }
                    let sidecar = decoded.sidecar ?? decoded.mlxHealth
                    let healthy = decoded.mlxHealthy
                        ?? decoded.sidecarHealthy
                        ?? decoded.online
                        ?? sidecar?.healthy
                        ?? sidecar?.ok
                        ?? false
                    self.localMlxHealthy = healthy
                    if let enabled = decoded.localModelsEnabled {
                        self.localModelsEnabled = enabled
                    }
                    if let backend = decoded.mlxBackend ?? decoded.backend ?? sidecar?.backend, !backend.isEmpty {
                        self.localMlxBackend = backend
                    } else {
                        self.localMlxBackend = healthy ? "mlx" : "offline"
                    }
                    if let models = decoded.mlxLoadedModels ?? decoded.loadedModels ?? sidecar?.loadedModels {
                        self.localLoadedModels = models
                    }
                    if let rawPressure = (decoded.memoryPressure ?? sidecar?.memoryPressure)?.lowercased(),
                       let parsed = MemoryPressureLevel(rawValue: rawPressure)
                    {
                        self.memoryPressureLevel = parsed
                    }
                    if let hits = decoded.localHitsCount ?? decoded.metrics?.localHitsCount ?? decoded.metrics?.localHits {
                        self.localHitsCount = hits
                    }
                    if let esc = decoded.escalationsCount
                        ?? decoded.cloudEscalationsCount
                        ?? decoded.metrics?.escalationsCount
                        ?? decoded.metrics?.cloudEscalationsCount
                    {
                        self.escalationsCount = esc
                    }
                    if let macros = decoded.macroHitsCount ?? decoded.metrics?.macroHitsCount ?? decoded.metrics?.macroHits {
                        self.macroHitsCount = macros
                    }
                }
            } catch {
                // Daemon or M3 local status route may be offline; leave last known state intact.
            }
        }
    }

    private func syncContinuousStreamState() {
        guard let streamCaptureEngine else { return }
        if continuousStreamingEnabled {
            Task { @MainActor [weak streamCaptureEngine] in
                await streamCaptureEngine?.start()
            }
        } else {
            Task { @MainActor [weak streamCaptureEngine] in
                await streamCaptureEngine?.stop()
            }
        }
    }

    // MARK: - Lifecycle & Connection Management

    public func start() {
        setupWorkspaceAppObserver()
        setupMemoryPressureMonitor()
        shouldStayConnected = true
        if autoLaunchDaemon {
            launchLocalDaemonIfNeeded()
        }
        if continuousStreamingEnabled && ScreenCaptureEngine.hasScreenCapturePermission() {
            syncContinuousStreamState()
        }
        voiceEngine?.startHandsFreeMonitoringIfEnabled()
        connect()
    }

    public func stop() {
        shouldStayConnected = false
        hasRegisteredCurrentSocket = false
        didCancelLocalExecutionForBargeIn = false
        cleanupResources.stopObserversAndSources()
        reconnectTask?.cancel()
        reconnectTask = nil
        receiveTask?.cancel()
        receiveTask = nil
        currentExecutionTask?.cancel()
        currentExecutionTask = nil
        voiceModeSyncTask?.cancel()
        voiceModeSyncTask = nil
        localConfigSyncTask?.cancel()
        localConfigSyncTask = nil
        localStatusRefreshTask?.cancel()
        localStatusRefreshTask = nil
        for task in annotationTTLTasks.values {
            task.cancel()
        }
        annotationTTLTasks.removeAll()
        takeoverMonitor.isAgentActing = false
        actuator.stopSpeaking()
        streamCaptureEngine?.stopImmediately()
        voiceEngine?.stop()
        webSocketTask?.cancel(with: .normalClosure, reason: nil)
        webSocketTask = nil
        connectionState = .disconnected
        terminateManagedDaemon()
    }

    public func teardown() {
        stop()
        cleanupResources.invalidateAll()
    }

    deinit {
        cleanupResources.invalidateAll()
    }

    public func reconnectNow() {
        reconnectTask?.cancel()
        reconnectTask = nil
        receiveTask?.cancel()
        receiveTask = nil
        hasRegisteredCurrentSocket = false
        webSocketTask?.cancel(with: .goingAway, reason: nil)
        webSocketTask = nil
        reconnectAttempt = 0
        shouldStayConnected = true
        connect()
    }

    private static func actuatorWebSocketURL(from rawURLString: String) -> URL? {
        guard var components = URLComponents(string: rawURLString) else {
            return URL(string: rawURLString)
        }
        var items = components.queryItems ?? []
        if !items.contains(where: { $0.name == "role" }) {
            items.append(URLQueryItem(name: "role", value: "actuator"))
            components.queryItems = items
        }
        return components.url ?? URL(string: rawURLString)
    }

    private func connect() {
        guard shouldStayConnected else { return }
        guard let url = Self.actuatorWebSocketURL(from: daemonURLString) else {
            connectionState = .disconnected
            statusMessage = "Invalid daemon URL"
            return
        }

        hasRegisteredCurrentSocket = false
        connectionState = reconnectAttempt == 0 ? .connecting : .reconnecting(attempt: reconnectAttempt)

        let task = session.webSocketTask(with: url)
        webSocketTask = task
        task.resume()

        // Verify socket readiness via WebSocket ping and begin receiving messages.
        task.sendPing { [weak self] error in
            Task { @MainActor [weak self] in
                guard let self, self.webSocketTask === task else { return }
                if let error {
                    self.handleDisconnect(error: error)
                } else {
                    self.handleSocketOpened(task: task)
                }
            }
        }

        receiveTask?.cancel()
        receiveTask = Task { [weak self] in
            await self?.receiveLoop(task: task)
        }
    }

    private func handleSocketOpened(task: URLSessionWebSocketTask) {
        guard webSocketTask === task else { return }
        reconnectAttempt = 0
        if connectionState != .connected {
            connectionState = .connected
            statusMessage = "Connected to OpenSkydive daemon"
        }
        if !hasRegisteredCurrentSocket {
            hasRegisteredCurrentSocket = true
            send(.register(role: "actuator", clientName: "OpenSkydive-macOS"))
            if let mode = voiceEngine?.voiceMode {
                syncVoiceModeToDaemon(mode)
            }
            syncKeychainSecretsToDaemon()
            refreshLocalStatus()
            emitDebugTelemetry(
                kind: "macos.permissions",
                name: "socket_connected",
                attributes: [
                    "screenRecording": ScreenCaptureEngine.hasScreenCapturePermission() ? "granted" : "missing",
                    "accessibility": AXTreeCollector.isAccessibilityTrusted(prompt: false) ? "granted" : "missing",
                    "inputMonitoring": CGPreflightListenEventAccess() ? "granted" : "missing",
                    "microphone": VoiceStreamEngine.microphonePermissionLabel(),
                    "speechRecognition": VoiceStreamEngine.speechPermissionLabel(),
                    "keychainKeyNames": secretsStore.daemonEnvironmentVariables().keys.sorted().joined(separator: ",")
                ]
            )
        }
    }

    private func receiveLoop(task: URLSessionWebSocketTask) async {
        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                if connectionState != .connected || !hasRegisteredCurrentSocket {
                    handleSocketOpened(task: task)
                }
                switch message {
                case let .string(text):
                    if let data = text.data(using: .utf8) {
                        handleIncomingPayload(data)
                    }
                case let .data(data):
                    handleIncomingPayload(data)
                @unknown default:
                    break
                }
            } catch {
                if !Task.isCancelled {
                    handleDisconnect(error: error)
                }
                return
            }
        }
    }

    private func handleDisconnect(error: Error?) {
        receiveTask?.cancel()
        receiveTask = nil
        webSocketTask = nil
        hasRegisteredCurrentSocket = false
        takeoverMonitor.isAgentActing = false

        guard shouldStayConnected else {
            connectionState = .disconnected
            return
        }

        reconnectAttempt += 1
        let baseDelay = min(30.0, pow(2.0, Double(min(reconnectAttempt - 1, 5))))
        let jitter = Double.random(in: 0 ... 0.35)
        let delaySec = baseDelay + jitter

        connectionState = .reconnecting(attempt: reconnectAttempt)
        if let error {
            statusMessage = "Daemon offline (\(error.localizedDescription))"
        }

        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delaySec * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.connect()
        }
    }

    // MARK: - Optional Local Node Daemon Process Management

    public func launchLocalDaemonIfNeeded() {
        if let existing = daemonProcess, existing.isRunning {
            isManagedDaemonRunning = true
            return
        }

        guard let daemonRoot = resolveDaemonWorkspaceDirectory() else {
            statusMessage = "Daemon directory not found; start manually with pnpm daemon:start"
            return
        }

        let process = Process()
        let distEntry = daemonRoot.appendingPathComponent("packages/daemon/dist/index.js")
        var env = ProcessInfo.processInfo.environment
        let existingPath = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:\(existingPath)"
        for (k, v) in secretsStore.daemonEnvironmentVariables() {
            env[k] = v
        }
        process.environment = env
        process.currentDirectoryURL = daemonRoot

        if FileManager.default.fileExists(atPath: distEntry.path) {
            process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            process.arguments = ["node", distEntry.path]
        } else {
            process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            process.arguments = ["pnpm", "--filter", "@openskydive/daemon", "start"]
        }

        process.terminationHandler = { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.isManagedDaemonRunning = false
            }
        }

        do {
            try process.run()
            daemonProcess = process
            isManagedDaemonRunning = true
            statusMessage = "Launched local OpenSkydive daemon"
        } catch {
            isManagedDaemonRunning = false
            statusMessage = "Auto-launch failed: \(error.localizedDescription)"
        }
    }

    public func terminateManagedDaemon() {
        guard let process = daemonProcess else { return }
        if process.isRunning {
            process.terminate()
        }
        daemonProcess = nil
        isManagedDaemonRunning = false
    }

    private func resolveDaemonWorkspaceDirectory() -> URL? {
        let fm = FileManager.default
        if let envDir = ProcessInfo.processInfo.environment["OPENSKYDIVE_HOME"],
           fm.fileExists(atPath: envDir)
        {
            return URL(fileURLWithPath: envDir)
        }

        let candidates: [URL] = [
            URL(fileURLWithPath: fm.currentDirectoryPath),
            URL(fileURLWithPath: fm.currentDirectoryPath).deletingLastPathComponent(),
            Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent(),
            fm.homeDirectoryForCurrentUser.appendingPathComponent("openskydive")
        ]

        for candidate in candidates {
            let pkgJson = candidate.appendingPathComponent("packages/daemon/package.json")
            if fm.fileExists(atPath: pkgJson.path) {
                return candidate
            }
        }
        return nil
    }

    // MARK: - Outbound Protocol Messages

    public func send(_ message: ClientToDaemonMessage) {
        guard let task = webSocketTask else { return }
        do {
            let data = try encoder.encode(message)
            guard let text = String(data: data, encoding: .utf8) else { return }
            task.send(.string(text)) { _ in }
        } catch {
            statusMessage = "Encode error: \(error.localizedDescription)"
        }
    }

    public func submitInstruction(_ rawText: String, source: InstructionSource = .text, maxSteps: Int = 12) {
        let text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }

        daemonState = .thinking
        statusMessage = "Capturing screen context..."
        pendingConfirmation = nil

        Task { [weak self] in
            guard let self else { return }
            let snapshot = await self.captureCurrentSnapshot(includeImage: true)
            if let snapshot {
                self.actuator.updateAXNodes(snapshot.axNodes)
                self.emitDebugTelemetry(
                    kind: "macos.capture",
                    name: "submit_instruction_snapshot",
                    attributes: [
                        "source": source.rawValue,
                        "activeApp": snapshot.activeAppName,
                        "bundleId": snapshot.activeAppBundleId,
                        "displayId": snapshot.display.id,
                        "axNodes": "\(snapshot.axNodes.count)",
                        "hasImage": (snapshot.imageBase64?.isEmpty == false) ? "true" : "false"
                    ]
                )
            } else {
                self.emitDebugTelemetry(
                    kind: "macos.capture",
                    name: "submit_instruction_snapshot_nil",
                    status: "warn",
                    attributes: ["source": source.rawValue]
                )
            }
            self.send(.submitInstruction(text: text, source: source, snapshot: snapshot, maxSteps: maxSteps))
        }
    }

    public func sendFrameUpdate() {
        Task { [weak self] in
            guard let self else { return }
            if let snapshot = await self.captureCurrentSnapshot(includeImage: true) {
                self.actuator.updateAXNodes(snapshot.axNodes)
                self.lastEmittedFrameTimestampMs = snapshot.timestampMs
                self.send(.frameUpdate(snapshot: snapshot))
            }
        }
    }

    private func captureCurrentSnapshot(includeImage: Bool) async -> ScreenSnapshot? {
        if let streamEngine = streamCaptureEngine, streamEngine.isStreaming {
            if let streamSnap = try? await streamEngine.captureSnapshotWithFallback(includeImage: includeImage) {
                // If AX tree from the continuous stream is sparse (e.g. third-party browser / WebView),
                // use ScreenCaptureEngine so Apple Vision OCR supplements clickable screen text.
                if !includeImage || streamSnap.axNodes.count >= 12 {
                    return streamSnap
                }
            }
        }
        return try? await captureEngine.captureSnapshot(includeImage: includeImage)
    }

    private func handleStreamFrameSnapshot(_ snapshot: ScreenSnapshot) {
        actuator.updateAXNodes(snapshot.axNodes)
        guard connectionState == .connected else { return }
        lastEmittedFrameTimestampMs = snapshot.timestampMs
        send(.frameUpdate(snapshot: snapshot))
    }

    private func handleVoiceAudioChunk(_ chunk: VoiceAudioChunkPayload) {
        if !chunk.isFinal {
            if daemonState == .idle {
                daemonState = .listening
                if let partial = chunk.transcriptPartial, !partial.isEmpty {
                    statusMessage = "Listening: \(partial)"
                } else {
                    statusMessage = "Listening..."
                }
            }
            sendAudioChunk(
                pcm16Base64: chunk.pcm16Base64,
                sampleRateHz: chunk.sampleRateHz,
                transcriptPartial: chunk.transcriptPartial,
                isFinal: false,
                rmsLevel: chunk.rmsLevel
            )
            return
        }

        let trimmed = chunk.transcriptPartial?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed.isEmpty {
            emitDebugTelemetry(
                kind: "macos.voice",
                name: "voice_empty_cancelled",
                status: "warn",
                attributes: ["mode": voiceEngine?.voiceMode.rawValue ?? "unknown"]
            )
            sendAudioChunk(
                pcm16Base64: chunk.pcm16Base64,
                sampleRateHz: chunk.sampleRateHz,
                transcriptPartial: nil,
                isFinal: true,
                rmsLevel: 0
            )
            if didCancelLocalExecutionForBargeIn {
                didCancelLocalExecutionForBargeIn = false
                send(
                    .humanTakeover(
                        reason: .stopButton,
                        timestampMs: Double(Int64(Date().timeIntervalSince1970 * 1000))
                    )
                )
            }
            if daemonState == .listening {
                daemonState = .idle
                statusMessage = "Ready"
            }
            return
        }

        didCancelLocalExecutionForBargeIn = false
        emitDebugTelemetry(
            kind: "macos.voice",
            name: "voice_final_transcript",
            attributes: [
                "transcript": String(trimmed.prefix(160)),
                "mode": voiceEngine?.voiceMode.rawValue ?? "unknown"
            ]
        )
        let isHandsFree = (voiceEngine?.voiceMode == .handsFree)
        if !isHandsFree {
            daemonState = .thinking
            statusMessage = trimmed
            pendingConfirmation = nil
        } else if daemonState == .listening {
            // Wait for daemon `turn_started` in hands-free mode so ignored ambient utterances
            // never leave the pill stuck in `.thinking`.
            daemonState = .idle
            statusMessage = "Ready"
        }

        let nowMs = Double(Int64(Date().timeIntervalSince1970 * 1000))
        let needsFreshFrame = (nowMs - lastEmittedFrameTimestampMs) > 1_500

        if needsFreshFrame {
            Task { [weak self] in
                guard let self else { return }
                if let snapshot = await self.captureCurrentSnapshot(includeImage: true) {
                    self.actuator.updateAXNodes(snapshot.axNodes)
                    self.lastEmittedFrameTimestampMs = snapshot.timestampMs
                    self.send(.frameUpdate(snapshot: snapshot))
                }
                self.sendAudioChunk(
                    pcm16Base64: chunk.pcm16Base64,
                    sampleRateHz: chunk.sampleRateHz,
                    transcriptPartial: trimmed,
                    isFinal: true,
                    rmsLevel: 0
                )
            }
        } else {
            sendAudioChunk(
                pcm16Base64: chunk.pcm16Base64,
                sampleRateHz: chunk.sampleRateHz,
                transcriptPartial: trimmed,
                isFinal: true,
                rmsLevel: 0
            )
        }
    }

    public func handleVoiceBargeIn(explicitStop: Bool = false) {
        actuator.stopSpeaking()

        let wasBusy: Bool = {
            switch daemonState {
            case .thinking, .acting, .awaitingConfirmation:
                return true
            default:
                return false
            }
        }()

        if wasBusy {
            actuator.requestImmediateAbort()
            takeoverMonitor.isAgentActing = false
            currentExecutionTask?.cancel()
            currentExecutionTask = nil
            pendingConfirmation = nil
            liveCursorPosition = nil

            if explicitStop {
                didCancelLocalExecutionForBargeIn = false
                send(
                    .humanTakeover(
                        reason: .stopButton,
                        timestampMs: Double(Int64(Date().timeIntervalSince1970 * 1000))
                    )
                )
            } else {
                // Preserve active turn context on the daemon so the incoming barge-in `audio_chunk`
                // cleanly drives `barge_in` abort/pivot without premature `stop_button` teardown.
                didCancelLocalExecutionForBargeIn = true
            }
        }

        daemonState = .listening
        statusMessage = "Listening (barge-in)..."
    }

    public func sendAudioChunk(
        pcm16Base64: String,
        sampleRateHz: Double = 16000,
        transcriptPartial: String? = nil,
        isFinal: Bool = false,
        rmsLevel: Double = 0
    ) {
        send(
            .audioChunk(
                pcm16Base64: pcm16Base64,
                sampleRateHz: sampleRateHz,
                transcriptPartial: transcriptPartial,
                isFinal: isFinal,
                rmsLevel: rmsLevel
            )
        )
    }

    public func respondToConfirmation(approved: Bool) {
        guard let confirmation = pendingConfirmation else { return }
        pendingConfirmation = nil

        let targetApp = resolveCurrentTargetApplication()
        let currentBundleId = targetApp?.bundleIdentifier
        let currentTitle = targetApp.flatMap { AXTreeCollector().focusedWindowTitle(for: $0.processIdentifier) }

        send(
            .confirmationResponse(
                confirmationId: confirmation.confirmationId,
                approved: approved,
                currentActiveAppBundleId: currentBundleId,
                currentActiveWindowTitle: currentTitle
            )
        )

        daemonState = approved ? .thinking : .idle
        statusMessage = approved ? "Approved — resuming..." : "Action denied"
    }

    private static func isSelfApplication(_ app: NSRunningApplication) -> Bool {
        if app.processIdentifier == ProcessInfo.processInfo.processIdentifier {
            return true
        }
        guard let bundleId = app.bundleIdentifier else { return false }
        if let ownBundleId = Bundle.main.bundleIdentifier, bundleId == ownBundleId {
            return true
        }
        return bundleId == "com.openskydive.app"
    }

    private func setupWorkspaceAppObserver() {
        guard !cleanupResources.hasWorkspaceObserver() else { return }
        let observer = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
                return
            }
            let pid = app.processIdentifier
            Task { @MainActor [weak self] in
                guard let self, let resolved = NSRunningApplication(processIdentifier: pid) else { return }
                if !Self.isSelfApplication(resolved) {
                    self.lastTargetApp = resolved
                }
            }
        }
        cleanupResources.setWorkspaceObserver(observer)
    }

    private func resolveCurrentTargetApplication() -> NSRunningApplication? {
        if let frontApp = NSWorkspace.shared.frontmostApplication,
           !Self.isSelfApplication(frontApp)
        {
            lastTargetApp = frontApp
            return frontApp
        }
        if let tracked = lastTargetApp, !tracked.isTerminated, !Self.isSelfApplication(tracked) {
            return tracked
        }
        return nil
    }

    public func triggerHumanTakeover(reason: TakeoverReason) {
        didCancelLocalExecutionForBargeIn = false
        actuator.requestImmediateAbort()
        actuator.stopSpeaking()
        takeoverMonitor.isAgentActing = false
        currentExecutionTask?.cancel()
        currentExecutionTask = nil
        pendingConfirmation = nil
        liveCursorPosition = nil
        daemonState = .pausedTakeover
        statusMessage = reason == .doubleEsc
            ? "Panic abort (Double-Esc)"
            : "Paused — human took control"

        emitDebugTelemetry(
            kind: "macos.takeover",
            name: "human_takeover",
            status: "warn",
            turnId: currentTurnId,
            attributes: ["reason": reason.rawValue]
        )

        send(
            .humanTakeover(
                reason: reason,
                timestampMs: Double(Int64(Date().timeIntervalSince1970 * 1000))
            )
        )
    }

    public func clearAnnotation(id: String? = nil) {
        if let id {
            activeAnnotations.removeAll { $0.id == id }
            annotationTTLTasks[id]?.cancel()
            annotationTTLTasks.removeValue(forKey: id)
        } else {
            activeAnnotations.removeAll()
            for task in annotationTTLTasks.values {
                task.cancel()
            }
            annotationTTLTasks.removeAll()
        }
        send(.clearAnnotation(annotationId: id))
    }

    public func toggleChecklistItem(annotationId: String, itemId: String) {
        guard let index = activeAnnotations.firstIndex(where: { $0.id == annotationId }),
              var items = activeAnnotations[index].items,
              let itemIndex = items.firstIndex(where: { $0.id == itemId })
        else {
            return
        }
        items[itemIndex].checked.toggle()
        activeAnnotations[index].items = items
    }

    // MARK: - Inbound Protocol Handling & Action Execution Bridge

    private func handleIncomingPayload(_ data: Data) {
        do {
            let message = try decoder.decode(DaemonToClientMessage.self, from: data)
            handleMessage(message)
        } catch {
            statusMessage = "Protocol decode error: \(error.localizedDescription)"
        }
    }

    private func handleMessage(_ message: DaemonToClientMessage) {
        switch message {
        case let .turnStarted(turnId, instruction):
            didCancelLocalExecutionForBargeIn = false
            currentTurnId = turnId
            daemonState = .thinking
            statusMessage = instruction
            lastTurnSummary = nil
            pendingConfirmation = nil

        case let .executeActions(turnId, tier, actions):
            currentTurnId = turnId
            activeTier = tier
            executeActionBatch(turnId: turnId, tier: tier, actions: actions)

        case let .requestConfirmation(confirmation):
            pendingConfirmation = confirmation
            daemonState = .awaitingConfirmation
            statusMessage = confirmation.safety.reason

        case let .overlayUpdate(annotations):
            replaceAnnotations(annotations)

        case let .frameUpdate(snapshot):
            actuator.updateAXNodes(snapshot.axNodes)

        case let .telemetry(step):
            activeTier = step.tier
            lastLatencyMs = step.latencyMs
            recentTelemetry.insert(step, at: 0)
            if recentTelemetry.count > 40 {
                recentTelemetry.removeLast(recentTelemetry.count - 40)
            }

        case let .status(state, turnId, message, localEnabled):
            daemonState = state
            if let turnId {
                currentTurnId = turnId
            }
            if let message, !message.isEmpty {
                statusMessage = message
            } else {
                statusMessage = state.label
            }
            if let localEnabled {
                localModelsEnabled = localEnabled
                refreshLocalStatus()
            }
            if state != .acting {
                takeoverMonitor.isAgentActing = false
                liveCursorPosition = nil
            }

        case let .turnCompleted(_, status, summary, totalLatencyMs, _):
            didCancelLocalExecutionForBargeIn = false
            takeoverMonitor.isAgentActing = false
            liveCursorPosition = nil
            lastLatencyMs = totalLatencyMs
            let trimmedSummary = summary.trimmingCharacters(in: .whitespacesAndNewlines)
            if let existing = lastTurnSummary,
               !existing.isEmpty,
               (trimmedSummary.isEmpty || trimmedSummary.hasPrefix("Answered verbally"))
            {
                // Preserve richer spoken text captured from `.speak` action during this turn.
            } else if !trimmedSummary.isEmpty {
                lastTurnSummary = trimmedSummary
            }
            daemonState = status == .failed ? .error : .idle
            statusMessage = lastTurnSummary ?? summary
            pendingConfirmation = nil
            refreshLocalStatus()
        }
    }

    private func executeActionBatch(turnId: Int, tier: ExecutionTier, actions: [AgentAction]) {
        didCancelLocalExecutionForBargeIn = false
        currentExecutionTask?.cancel()
        actuator.resetAbort()
        daemonState = .acting
        activeTier = tier
        takeoverMonitor.isAgentActing = true

        currentExecutionTask = Task { [weak self] in
            guard let self else { return }
            defer {
                self.takeoverMonitor.isAgentActing = false
                self.liveCursorPosition = nil
            }

            for (index, action) in actions.enumerated() {
                if Task.isCancelled || self.actuator.isAborted {
                    return
                }

                self.statusMessage = action.humanSummary

                if case let .annotate(annotation) = action {
                    self.upsertAnnotation(annotation)
                    let snapshot = try? await self.captureEngine.captureSnapshot(includeImage: false)
                    if let snapshot {
                        self.actuator.updateAXNodes(snapshot.axNodes)
                    }
                    self.send(
                        .actionResult(
                            turnId: turnId,
                            actionIndex: index,
                            ok: true,
                            error: nil,
                            snapshotAfter: snapshot
                        )
                    )
                    continue
                }

                if case let .speak(text) = action {
                    let trimmedSpeak = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmedSpeak.isEmpty {
                        self.lastTurnSummary = trimmedSpeak
                    }
                }

                if case let .done(summary) = action {
                    let trimmedDone = summary.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmedDone.isEmpty && (self.lastTurnSummary?.isEmpty ?? true) {
                        self.lastTurnSummary = trimmedDone
                    }
                    self.send(
                        .actionResult(
                            turnId: turnId,
                            actionIndex: index,
                            ok: true,
                            error: nil,
                            snapshotAfter: nil
                        )
                    )
                    continue
                }

                do {
                    let hidStart = Date()
                    try await self.actuator.execute(action: action, defaultSpeed: self.cursorSpeed)
                    self.emitDebugTelemetry(
                        kind: "macos.hid",
                        name: action.humanSummary,
                        turnId: turnId,
                        durationMs: Date().timeIntervalSince(hidStart) * 1000.0,
                        attributes: ["actionIndex": "\(index)"]
                    )
                    // Release takeover guard once the final physical HID action finishes so delayed
                    // WindowServer cursor echoes or post-action settle frames never abort a completed action.
                    if index == actions.count - 1 {
                        self.takeoverMonitor.isAgentActing = false
                        self.liveCursorPosition = nil
                    }
                    let snapshotAfter: ScreenSnapshot?
                    if let streamEngine = self.streamCaptureEngine, streamEngine.isStreaming {
                        snapshotAfter = await streamEngine.waitForSettledSnapshot(timeoutMs: 420)
                    } else {
                        // Brief settle delay before capturing one-shot fallback screenshot.
                        try? await Task.sleep(nanoseconds: 60_000_000)
                        snapshotAfter = try? await self.captureEngine.captureSnapshot(includeImage: true)
                    }
                    if let snapshotAfter {
                        self.actuator.updateAXNodes(snapshotAfter.axNodes)
                        self.lastEmittedFrameTimestampMs = snapshotAfter.timestampMs
                    }

                    self.send(
                        .actionResult(
                            turnId: turnId,
                            actionIndex: index,
                            ok: true,
                            error: nil,
                            snapshotAfter: snapshotAfter
                        )
                    )
                } catch {
                    let isAborted = (error as? HIDActuatorError).map {
                        if case .abortedByHumanTakeover = $0 { return true }
                        return false
                    } ?? Task.isCancelled

                    if isAborted {
                        self.emitDebugTelemetry(
                            kind: "macos.takeover",
                            name: "action_aborted",
                            status: "warn",
                            turnId: turnId,
                            attributes: ["action": action.humanSummary]
                        )
                        return
                    }

                    self.emitDebugTelemetry(
                        kind: "macos.hid",
                        name: action.humanSummary,
                        status: "error",
                        turnId: turnId,
                        attributes: ["actionIndex": "\(index)"],
                        error: error.localizedDescription
                    )

                    let snapshotAfter = try? await self.captureEngine.captureSnapshot(includeImage: true)
                    if let snapshotAfter {
                        self.actuator.updateAXNodes(snapshotAfter.axNodes)
                    }
                    self.send(
                        .actionResult(
                            turnId: turnId,
                            actionIndex: index,
                            ok: false,
                            error: error.localizedDescription,
                            snapshotAfter: snapshotAfter
                        )
                    )
                    return
                }
            }
        }
    }

    // MARK: - Overlay Annotations & TTL Management

    private func replaceAnnotations(_ annotations: [OverlayAnnotation]) {
        for task in annotationTTLTasks.values {
            task.cancel()
        }
        annotationTTLTasks.removeAll()
        activeAnnotations = annotations

        for annotation in annotations {
            scheduleTTLIfNeeded(for: annotation)
        }
    }

    private func upsertAnnotation(_ annotation: OverlayAnnotation) {
        if let idx = activeAnnotations.firstIndex(where: { $0.id == annotation.id }) {
            activeAnnotations[idx] = annotation
        } else {
            activeAnnotations.append(annotation)
        }
        scheduleTTLIfNeeded(for: annotation)
    }

    private func scheduleTTLIfNeeded(for annotation: OverlayAnnotation) {
        annotationTTLTasks[annotation.id]?.cancel()
        guard let ttlMs = annotation.ttlMs, ttlMs > 0 else { return }

        let id = annotation.id
        annotationTTLTasks[id] = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(ttlMs * 1_000_000))
            guard !Task.isCancelled else { return }
            self?.activeAnnotations.removeAll { $0.id == id }
            self?.annotationTTLTasks.removeValue(forKey: id)
        }
    }

    // MARK: - macOS Memory Pressure Forwarding

    private func setupMemoryPressureMonitor() {
        guard !cleanupResources.hasMemoryPressureSource() else { return }
        let source = DispatchSource.makeMemoryPressureSource(
            eventMask: [.normal, .warning, .critical],
            queue: .main
        )
        source.setEventHandler { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, let event = self.cleanupResources.memoryPressureData() else { return }
                let level: MemoryPressureLevel
                if event.contains(.critical) {
                    level = .critical
                } else if event.contains(.warning) {
                    level = .warning
                } else {
                    level = .normal
                }
                self.memoryPressureLevel = level
                self.send(.memoryPressure(level: level, freeRamMb: Self.approximateFreeMemoryMB()))
            }
        }
        source.resume()
        cleanupResources.setMemoryPressureSource(source)
    }

    private static func approximateFreeMemoryMB() -> Double? {
        var stats = vm_statistics64()
        var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64_data_t>.stride / MemoryLayout<integer_t>.stride)
        let result = withUnsafeMutablePointer(to: &stats) { pointer -> kern_return_t in
            pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { rebound in
                host_statistics64(mach_host_self(), HOST_VM_INFO64, rebound, &count)
            }
        }
        guard result == KERN_SUCCESS else { return nil }
        let pageSize = Double(vm_kernel_page_size)
        let freePages = Double(stats.free_count + stats.inactive_count)
        return (freePages * pageSize) / (1024.0 * 1024.0)
    }
}
