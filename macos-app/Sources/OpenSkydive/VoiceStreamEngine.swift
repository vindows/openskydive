import AVFoundation
import Foundation
import Speech

public enum VoiceCaptureMode: String, Codable, CaseIterable, Identifiable, Sendable {
    case pushToTalk = "push_to_talk"
    case handsFree = "hands_free"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .pushToTalk: return "Push-to-Talk"
        case .handsFree: return "Hands-Free"
        }
    }

    public var shortBadge: String {
        switch self {
        case .pushToTalk: return "PTT"
        case .handsFree: return "Hands-Free"
        }
    }
}

public struct VoiceAudioChunkPayload: Sendable {
    public let pcm16Base64: String
    public let sampleRateHz: Double
    public let transcriptPartial: String?
    public let isFinal: Bool
    public let rmsLevel: Double
}

/// Thread-safe audio tap converter and 16 kHz mono PCM16 chunk accumulator.
/// Runs exclusively on CoreAudio's tap thread (with lock protection for teardown/flush).
private final class PCM16AudioTapProcessor: @unchecked Sendable {
    static let targetSampleRateHz: Double = 16_000
    static let targetChunkBytes: Int = 3_200 // 100 ms of 16 kHz mono Int16 (1600 samples * 2 bytes)

    private let lock = NSLock()
    private let hardwareFormat: AVAudioFormat
    private let targetFormat: AVAudioFormat
    private let converter: AVAudioConverter
    private weak var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?

    private var pendingBytes = Data()
    private var maxRMSInWindow: Double = 0.0

    init?(
        hardwareFormat: AVAudioFormat,
        targetFormat: AVAudioFormat,
        recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    ) {
        guard hardwareFormat.sampleRate > 0, hardwareFormat.channelCount > 0 else {
            return nil
        }
        guard let converter = AVAudioConverter(from: hardwareFormat, to: targetFormat) else {
            return nil
        }
        self.hardwareFormat = hardwareFormat
        self.targetFormat = targetFormat
        self.converter = converter
        self.recognitionRequest = recognitionRequest
        self.pendingBytes.reserveCapacity(Self.targetChunkBytes * 2)
    }

    func setRecognitionRequest(_ request: SFSpeechAudioBufferRecognitionRequest?) {
        lock.lock()
        recognitionRequest = request
        lock.unlock()
    }

    func drainPendingChunk() -> (data: Data, rms: Double)? {
        lock.lock()
        defer { lock.unlock() }
        guard !pendingBytes.isEmpty else { return nil }
        let data = pendingBytes
        let rms = maxRMSInWindow
        pendingBytes.removeAll(keepingCapacity: true)
        maxRMSInWindow = 0.0
        return (data, rms)
    }

    func processTapBuffer(_ buffer: AVAudioPCMBuffer) -> (chunkData: Data, rmsLevel: Double)? {
        guard buffer.frameLength > 0 else { return nil }

        lock.lock()
        let activeRequest = recognitionRequest
        lock.unlock()
        activeRequest?.append(buffer)

        let ratio = targetFormat.sampleRate / hardwareFormat.sampleRate
        let outCapacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 32
        guard outCapacity > 0,
              let convertedBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outCapacity)
        else {
            return nil
        }

        var conversionError: NSError?
        var providedInput = false
        let status = converter.convert(to: convertedBuffer, error: &conversionError) { _, outStatus in
            if providedInput {
                outStatus.pointee = .noDataNow
                return nil
            }
            providedInput = true
            outStatus.pointee = .haveData
            return buffer
        }

        guard status != .error,
              conversionError == nil,
              convertedBuffer.frameLength > 0,
              let int16Channels = convertedBuffer.int16ChannelData
        else {
            return nil
        }

        let sampleCount = Int(convertedBuffer.frameLength)
        let samples = int16Channels[0]

        var sumSquares: Double = 0.0
        for idx in 0 ..< sampleCount {
            let sample = Double(samples[idx]) / 32768.0
            sumSquares += sample * sample
        }
        let rawRMS = sqrt(sumSquares / Double(sampleCount))
        let normalizedRMS = min(1.0, max(0.0, rawRMS * 4.5))

        lock.lock()
        pendingBytes.append(UnsafeBufferPointer(start: samples, count: sampleCount))
        if normalizedRMS > maxRMSInWindow {
            maxRMSInWindow = normalizedRMS
        }

        guard pendingBytes.count >= Self.targetChunkBytes else {
            lock.unlock()
            return nil
        }

        let readyData = pendingBytes
        let readyRMS = maxRMSInWindow
        pendingBytes.removeAll(keepingCapacity: true)
        maxRMSInWindow = 0.0
        lock.unlock()

        return (readyData, readyRMS)
    }
}

/// Thread-safe holder so `VoiceStreamEngine.deinit` (nonisolated in Swift 5.9) can cleanly release
/// `NotificationCenter` observers and cancel any pending finalization grace timer.
private final class VoiceObserverCleanupBox: @unchecked Sendable {
    private let lock = NSLock()
    private var configChangeObserver: NSObjectProtocol?
    private var finalizationTimeoutTask: Task<Void, Never>?

    func setConfigChangeObserver(_ observer: NSObjectProtocol?) {
        lock.lock()
        let previous = configChangeObserver
        configChangeObserver = observer
        lock.unlock()
        if let previous {
            NotificationCenter.default.removeObserver(previous)
        }
    }

    func setFinalizationTimeoutTask(_ task: Task<Void, Never>?) {
        lock.lock()
        let previous = finalizationTimeoutTask
        finalizationTimeoutTask = task
        lock.unlock()
        previous?.cancel()
    }

    func cleanup() {
        lock.lock()
        let observer = configChangeObserver
        let task = finalizationTimeoutTask
        configChangeObserver = nil
        finalizationTimeoutTask = nil
        lock.unlock()

        task?.cancel()
        if let observer {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    deinit {
        cleanup()
    }
}

/// Continuous `AVAudioEngine` 16 kHz mono PCM16 voice streamer with real-time RMS VAD,
/// live `SFSpeechAudioBufferRecognitionRequest` partial transcripts, push-to-talk,
/// and opt-in hands-free mode with barge-in support.
@MainActor
public final class VoiceStreamEngine: ObservableObject {
    public static let sampleRateHz: Double = 16_000
    public static let waveformBarCount: Int = 12

    private static let voiceModeStorageKey = "com.openskydive.voice.captureMode"
    private static let speechOnsetRMSThreshold: Double = 0.055
    private static let bargeInRMSThreshold: Double = 0.095
    private static let bargeInRequiredConsecutiveChunks: Int = 2
    private static let handsFreeSilenceFinalizeSec: TimeInterval = 1.15
    private static let autoSendSilenceFinalizeSec: TimeInterval = 0.95
    private static let autoSendMaxIdleTimeoutSec: TimeInterval = 7.0
    private static let maxRecognitionSessionSec: TimeInterval = 52.0
    private static let finalizationGraceTimeoutNs: UInt64 = 350_000_000 // 350 ms grace for SFSpeech final result

    private struct PendingFinalization {
        let sessionId: UUID
        let trailingBase64: String
        let stopEngineAfter: Bool
        let timeoutTask: Task<Void, Never>
    }

    @Published public var voiceMode: VoiceCaptureMode {
        didSet {
            UserDefaults.standard.set(voiceMode.rawValue, forKey: Self.voiceModeStorageKey)
            handleVoiceModeChanged(from: oldValue, to: voiceMode)
        }
    }

    @Published public private(set) var isStreaming: Bool = false
    @Published public private(set) var isPushToTalkActive: Bool = false
    @Published public private(set) var isManualDictationActive: Bool = false
    @Published public private(set) var isFinalizingUtterance: Bool = false
    @Published public private(set) var isSpeechDetected: Bool = false
    @Published public private(set) var currentRMSLevel: Double = 0.0
    @Published public private(set) var rmsHistory: [Double] = Array(
        repeating: 0.0,
        count: VoiceStreamEngine.waveformBarCount
    )
    @Published public private(set) var partialTranscript: String = ""
    @Published public private(set) var errorMessage: String?

    /// Invoked on `@MainActor` to emit `ClientToDaemonMessage.audioChunk(...)` via `DaemonIPCClient`.
    public var onAudioChunk: ((VoiceAudioChunkPayload) -> Void)?
    /// Invoked on `@MainActor` when user speech interrupts an active agent turn/TTS (barge-in).
    public var onBargeIn: (() -> Void)?
    /// Invoked on `@MainActor` whenever `voiceMode` changes so the daemon stays synced.
    public var onVoiceModeChanged: ((VoiceCaptureMode) -> Void)?
    /// Invoked on `@MainActor` to report voice lifecycle/permission diagnostics for `macos.voice` telemetry.
    public var onVoiceDiagnostic: ((_ name: String, _ status: String, _ attributes: [String: String], _ error: String?) -> Void)?
    /// Queried to determine whether the agent is currently busy (thinking/acting/speaking) for barge-in detection.
    public var isAgentBusyProvider: (() -> Bool)?

    public static func microphonePermissionLabel() -> String {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return "granted"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "not_determined"
        @unknown default: return "unknown"
        }
    }

    public static func speechPermissionLabel() -> String {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: return "granted"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "not_determined"
        @unknown default: return "unknown"
        }
    }

    private let audioEngine = AVAudioEngine()
    private let speechRecognizer = SFSpeechRecognizer(locale: Locale.current)
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var activeRecognitionSessionId: UUID?
    private var pendingFinalization: PendingFinalization?
    private var recognitionStartedAt: CFAbsoluteTime = 0
    private var tapProcessor: PCM16AudioTapProcessor?
    private var hasInstalledTap: Bool = false
    nonisolated private let observerCleaner = VoiceObserverCleanupBox()

    private var isHandsFreeUtteranceActive: Bool = false
    private var lastVoiceActivityMono: CFAbsoluteTime = 0
    private var manualDictationStartedAt: CFAbsoluteTime = 0
    private var hasHeardSpeechInManualDictation: Bool = false
    private var consecutiveBargeInChunks: Int = 0
    private var didTriggerBargeInForCurrentSpeech: Bool = false

    public init() {
        if let saved = UserDefaults.standard.string(forKey: Self.voiceModeStorageKey),
           let parsed = VoiceCaptureMode(rawValue: saved)
        {
            self.voiceMode = parsed
        } else {
            self.voiceMode = .pushToTalk
        }

        let observer = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: audioEngine,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleAudioConfigurationChange()
            }
        }
        observerCleaner.setConfigChangeObserver(observer)
    }

    deinit {
        observerCleaner.cleanup()
    }

    public var isCapturingUtterance: Bool {
        isPushToTalkActive || isManualDictationActive || isHandsFreeUtteranceActive
    }

    public var isHandsFreeEnabled: Bool {
        get { voiceMode == .handsFree }
        set { voiceMode = newValue ? .handsFree : .pushToTalk }
    }

    public func toggleVoiceMode() {
        voiceMode = (voiceMode == .handsFree) ? .pushToTalk : .handsFree
    }

    // MARK: - Push-to-Talk & Manual Pill Dictation Controls

    public func setPushToTalkActive(_ active: Bool) {
        if active {
            guard !isPushToTalkActive else { return }
            isPushToTalkActive = true
            isManualDictationActive = false
            if let pending = pendingFinalization {
                completePendingFinalization(for: pending.sessionId)
            }
            partialTranscript = ""
            errorMessage = nil

            if isAgentBusyProvider?() == true {
                onBargeIn?()
            }

            startAudioEngineIfNeeded(beginRecognitionImmediately: true)
        } else {
            guard isPushToTalkActive else { return }
            isPushToTalkActive = false
            finalizeCurrentUtterance(stopEngineIfPushToTalk: voiceMode == .pushToTalk)
        }
    }

    public func toggleManualRecording() {
        if isManualDictationActive || isPushToTalkActive {
            let hadWords = !partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            isManualDictationActive = false
            isPushToTalkActive = false
            hasHeardSpeechInManualDictation = false
            if hadWords {
                finalizeCurrentUtterance(stopEngineIfPushToTalk: voiceMode == .pushToTalk)
            } else {
                if voiceMode == .pushToTalk {
                    stopAudioEngineInternal()
                }
                onAudioChunk?(
                    VoiceAudioChunkPayload(
                        pcm16Base64: "",
                        sampleRateHz: Self.sampleRateHz,
                        transcriptPartial: nil,
                        isFinal: true,
                        rmsLevel: 0
                    )
                )
            }
        } else {
            startAutoSendDictation()
        }
    }

    /// Starts Wispr Flow–style dictation that automatically sends the command once the speaker finishes talking.
    public func startAutoSendDictation() {
        guard !isManualDictationActive else { return }
        let now = CFAbsoluteTimeGetCurrent()
        isManualDictationActive = true
        hasHeardSpeechInManualDictation = false
        manualDictationStartedAt = now
        lastVoiceActivityMono = now
        if let pending = pendingFinalization {
            completePendingFinalization(for: pending.sessionId)
        }
        partialTranscript = ""
        errorMessage = nil
        if isAgentBusyProvider?() == true {
            onBargeIn?()
        }
        startAudioEngineIfNeeded(beginRecognitionImmediately: true)
    }

    public func startHandsFreeMonitoringIfEnabled() {
        guard voiceMode == .handsFree else { return }
        startAudioEngineIfNeeded(beginRecognitionImmediately: false)
    }

    public func stop() {
        isPushToTalkActive = false
        isManualDictationActive = false
        isHandsFreeUtteranceActive = false
        cancelPendingFinalization()
        stopAudioEngineInternal()
    }

    // MARK: - Mode Switching & Permissions

    private func handleVoiceModeChanged(from oldMode: VoiceCaptureMode, to newMode: VoiceCaptureMode) {
        guard oldMode != newMode else { return }
        onVoiceModeChanged?(newMode)
        if newMode == .handsFree {
            startAudioEngineIfNeeded(beginRecognitionImmediately: false)
        } else {
            isHandsFreeUtteranceActive = false
            if !isPushToTalkActive && !isManualDictationActive && pendingFinalization == nil {
                stopAudioEngineInternal()
            }
        }
    }

    private func startAudioEngineIfNeeded(beginRecognitionImmediately: Bool) {
        errorMessage = nil

        onVoiceDiagnostic?(
            "voice_capture_started",
            "ok",
            [
                "mode": voiceMode.rawValue,
                "manualDictation": isManualDictationActive ? "true" : "false",
                "pushToTalk": isPushToTalkActive ? "true" : "false",
                "microphone": Self.microphonePermissionLabel(),
                "speechRecognition": Self.speechPermissionLabel()
            ],
            nil
        )

        let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        if micStatus == .notDetermined {
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    guard self.voiceMode == .handsFree || self.isPushToTalkActive || self.isManualDictationActive else {
                        return
                    }
                    if granted {
                        self.startAudioEngineIfNeeded(beginRecognitionImmediately: beginRecognitionImmediately)
                    } else {
                        self.errorMessage = "Microphone access required"
                        self.isPushToTalkActive = false
                        self.isManualDictationActive = false
                        self.onVoiceDiagnostic?("voice_error", "error", ["stage": "mic_permission"], self.errorMessage)
                    }
                }
            }
            return
        }
        guard micStatus == .authorized else {
            errorMessage = "Microphone access denied"
            isPushToTalkActive = false
            isManualDictationActive = false
            onVoiceDiagnostic?("voice_error", "error", ["stage": "mic_permission", "status": Self.microphonePermissionLabel()], errorMessage)
            return
        }

        let speechStatus = SFSpeechRecognizer.authorizationStatus()
        if speechStatus == .notDetermined {
            SFSpeechRecognizer.requestAuthorization { [weak self] status in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    guard self.voiceMode == .handsFree || self.isPushToTalkActive || self.isManualDictationActive else {
                        return
                    }
                    if status == .authorized {
                        self.startAudioEngineIfNeeded(beginRecognitionImmediately: beginRecognitionImmediately)
                    } else {
                        self.errorMessage = "Speech recognition permission denied"
                        self.isPushToTalkActive = false
                        self.isManualDictationActive = false
                        self.onVoiceDiagnostic?("voice_error", "error", ["stage": "speech_permission", "status": Self.speechPermissionLabel()], self.errorMessage)
                    }
                }
            }
            return
        }
        guard speechStatus == .authorized else {
            errorMessage = "Speech recognition permission denied"
            isPushToTalkActive = false
            isManualDictationActive = false
            onVoiceDiagnostic?("voice_error", "error", ["stage": "speech_permission", "status": Self.speechPermissionLabel()], errorMessage)
            return
        }

        if isStreaming {
            if beginRecognitionImmediately {
                startRecognitionSessionIfAvailable()
            }
            return
        }

        let inputNode = audioEngine.inputNode
        let hwFormat = inputNode.outputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
            errorMessage = "No active microphone input device"
            stopAudioEngineInternal()
            return
        }

        guard let targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: Self.sampleRateHz,
            channels: 1,
            interleaved: true
        ) else {
            errorMessage = "Could not create 16 kHz mono PCM16 audio format"
            stopAudioEngineInternal()
            return
        }

        if beginRecognitionImmediately {
            startRecognitionSessionIfAvailable()
        }

        guard let processor = PCM16AudioTapProcessor(
            hardwareFormat: hwFormat,
            targetFormat: targetFormat,
            recognitionRequest: recognitionRequest
        ) else {
            errorMessage = "Failed to initialize 16 kHz PCM16 audio converter"
            stopAudioEngineInternal()
            return
        }
        self.tapProcessor = processor

        if hasInstalledTap {
            inputNode.removeTap(onBus: 0)
            hasInstalledTap = false
        }
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { [weak self, processor] buffer, _ in
            guard let chunk = processor.processTapBuffer(buffer) else { return }
            let base64 = chunk.chunkData.base64EncodedString()
            let rms = chunk.rmsLevel
            Task { @MainActor [weak self] in
                self?.handleConvertedAudioChunk(pcm16Base64: base64, rmsLevel: rms)
            }
        }
        hasInstalledTap = true

        audioEngine.prepare()
        do {
            try audioEngine.start()
            isStreaming = true
            onVoiceDiagnostic?(
                "voice_engine_started",
                "ok",
                [
                    "mode": voiceMode.rawValue,
                    "hwSampleRate": String(Int(hwFormat.sampleRate)),
                    "hwChannels": String(hwFormat.channelCount),
                    "recognizerAvailable": (speechRecognizer?.isAvailable == true) ? "true" : "false"
                ],
                nil
            )
        } catch {
            errorMessage = "Audio engine error: \(error.localizedDescription)"
            onVoiceDiagnostic?("voice_error", "error", ["stage": "audio_engine_start"], errorMessage)
            stopAudioEngineInternal()
        }
    }

    private func startRecognitionSessionIfAvailable() {
        teardownRecognitionSession()

        guard SFSpeechRecognizer.authorizationStatus() == .authorized,
              let recognizer = speechRecognizer,
              recognizer.isAvailable
        else {
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        if #available(macOS 13.0, *) {
            request.addsPunctuation = true
        }

        let sessionId = UUID()
        activeRecognitionSessionId = sessionId
        recognitionRequest = request
        recognitionStartedAt = CFAbsoluteTimeGetCurrent()
        tapProcessor?.setRecognitionRequest(request)

        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let formattedText = result?.bestTranscription.formattedString
            let isFinalResult = result?.isFinal ?? false
            let hasError = (error != nil)
            Task { @MainActor [weak self] in
                guard let self, self.activeRecognitionSessionId == sessionId else { return }
                if let formattedText {
                    let trimmed = formattedText.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty && formattedText != self.partialTranscript {
                        self.hasHeardSpeechInManualDictation = true
                        self.lastVoiceActivityMono = CFAbsoluteTimeGetCurrent()
                    }
                    self.partialTranscript = formattedText
                }
                if isFinalResult {
                    if self.pendingFinalization?.sessionId == sessionId {
                        self.completePendingFinalization(for: sessionId)
                    }
                    return
                }
                if hasError {
                    if self.pendingFinalization?.sessionId == sessionId {
                        self.completePendingFinalization(for: sessionId)
                    } else {
                        // Cleanly tear down failed/expired speech task while keeping audio VAD alive.
                        self.teardownRecognitionSession()
                    }
                }
            }
        }
    }

    private func cancelPendingFinalization() {
        if let pending = pendingFinalization {
            pending.timeoutTask.cancel()
            pendingFinalization = nil
        }
        observerCleaner.setFinalizationTimeoutTask(nil)
        isFinalizingUtterance = false
    }

    private func teardownRecognitionSession() {
        cancelPendingFinalization()
        activeRecognitionSessionId = nil
        tapProcessor?.setRecognitionRequest(nil)
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionStartedAt = 0
    }

    private func stopAudioEngineInternal() {
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        if hasInstalledTap {
            audioEngine.inputNode.removeTap(onBus: 0)
            hasInstalledTap = false
        }
        teardownRecognitionSession()
        tapProcessor = nil
        isStreaming = false
        isSpeechDetected = false
        isHandsFreeUtteranceActive = false
        consecutiveBargeInChunks = 0
        didTriggerBargeInForCurrentSpeech = false
        currentRMSLevel = 0.0
        rmsHistory = Array(repeating: 0.0, count: Self.waveformBarCount)
    }

    private func handleAudioConfigurationChange() {
        guard isStreaming else { return }
        let shouldRestart = (voiceMode == .handsFree) || isPushToTalkActive || isManualDictationActive
        let shouldRecognize = isCapturingUtterance
        stopAudioEngineInternal()
        if shouldRestart {
            startAudioEngineIfNeeded(beginRecognitionImmediately: shouldRecognize)
        }
    }

    // MARK: - Real-Time RMS VAD, Barge-In & Daemon Chunk Emission

    private func handleConvertedAudioChunk(pcm16Base64: String, rmsLevel: Double) {
        currentRMSLevel = rmsLevel
        rmsHistory.append(rmsLevel)
        if rmsHistory.count > Self.waveformBarCount {
            rmsHistory.removeFirst(rmsHistory.count - Self.waveformBarCount)
        }

        let now = CFAbsoluteTimeGetCurrent()

        // Rotate speech recognition session before Apple's ~60s limit if an utterance runs long.
        if recognitionRequest != nil,
           pendingFinalization == nil,
           recognitionStartedAt > 0,
           (now - recognitionStartedAt) >= Self.maxRecognitionSessionSec
        {
            startRecognitionSessionIfAvailable()
        }

        // Push-to-talk streams every chunk until the user releases Ctrl+Option.
        if isPushToTalkActive {
            isSpeechDetected = rmsLevel >= Self.speechOnsetRMSThreshold
            let trimmedPartial = partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
            onAudioChunk?(
                VoiceAudioChunkPayload(
                    pcm16Base64: pcm16Base64,
                    sampleRateHz: Self.sampleRateHz,
                    transcriptPartial: trimmedPartial.isEmpty ? nil : trimmedPartial,
                    isFinal: false,
                    rmsLevel: rmsLevel
                )
            )
            return
        }

        // Wispr Flow–style auto-send dictation (double-tap Option or single Mic click):
        // streams live speech and automatically finalizes & executes ~0.95s after the speaker stops talking.
        if isManualDictationActive {
            let trimmedPartial = partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
            if rmsLevel >= Self.speechOnsetRMSThreshold {
                isSpeechDetected = true
                hasHeardSpeechInManualDictation = true
                lastVoiceActivityMono = now
            } else {
                isSpeechDetected = false
            }

            if hasHeardSpeechInManualDictation && !trimmedPartial.isEmpty {
                let silenceDuration = now - lastVoiceActivityMono
                if silenceDuration >= Self.autoSendSilenceFinalizeSec {
                    isManualDictationActive = false
                    hasHeardSpeechInManualDictation = false
                    finalizeCurrentUtterance(stopEngineIfPushToTalk: voiceMode == .pushToTalk)
                    return
                }
            } else if trimmedPartial.isEmpty
                && manualDictationStartedAt > 0
                && (
                    (now - manualDictationStartedAt) >= Self.autoSendMaxIdleTimeoutSec
                    || (hasHeardSpeechInManualDictation && (now - lastVoiceActivityMono) >= 2.2)
                )
            {
                // Auto-cancel if speaker stayed silent or ambient noise tripped RMS without producing speech text.
                isManualDictationActive = false
                hasHeardSpeechInManualDictation = false
                if voiceMode == .pushToTalk {
                    stopAudioEngineInternal()
                }
                onAudioChunk?(
                    VoiceAudioChunkPayload(
                        pcm16Base64: "",
                        sampleRateHz: Self.sampleRateHz,
                        transcriptPartial: nil,
                        isFinal: true,
                        rmsLevel: 0
                    )
                )
                return
            }

            onAudioChunk?(
                VoiceAudioChunkPayload(
                    pcm16Base64: pcm16Base64,
                    sampleRateHz: Self.sampleRateHz,
                    transcriptPartial: trimmedPartial.isEmpty ? nil : trimmedPartial,
                    isFinal: false,
                    rmsLevel: rmsLevel
                )
            )
            return
        }

        // Hands-free mode with RMS VAD & Barge-In.
        guard voiceMode == .handsFree else { return }

        let agentBusy = isAgentBusyProvider?() ?? false

        if agentBusy && !isHandsFreeUtteranceActive {
            if rmsLevel >= Self.bargeInRMSThreshold {
                consecutiveBargeInChunks += 1
                if consecutiveBargeInChunks >= Self.bargeInRequiredConsecutiveChunks && !didTriggerBargeInForCurrentSpeech {
                    didTriggerBargeInForCurrentSpeech = true
                    isHandsFreeUtteranceActive = true
                    isSpeechDetected = true
                    lastVoiceActivityMono = now
                    if let pending = pendingFinalization {
                        completePendingFinalization(for: pending.sessionId)
                    }
                    partialTranscript = ""
                    onBargeIn?()
                    startRecognitionSessionIfAvailable()

                    onAudioChunk?(
                        VoiceAudioChunkPayload(
                            pcm16Base64: pcm16Base64,
                            sampleRateHz: Self.sampleRateHz,
                            transcriptPartial: nil,
                            isFinal: false,
                            rmsLevel: rmsLevel
                        )
                    )
                }
            } else {
                consecutiveBargeInChunks = 0
                didTriggerBargeInForCurrentSpeech = false
                isSpeechDetected = false
            }
            return
        }

        if rmsLevel >= Self.speechOnsetRMSThreshold {
            lastVoiceActivityMono = now
            isSpeechDetected = true

            if !isHandsFreeUtteranceActive {
                isHandsFreeUtteranceActive = true
                if let pending = pendingFinalization {
                    completePendingFinalization(for: pending.sessionId)
                }
                partialTranscript = ""
                startRecognitionSessionIfAvailable()
            }

            let trimmedPartial = partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
            onAudioChunk?(
                VoiceAudioChunkPayload(
                    pcm16Base64: pcm16Base64,
                    sampleRateHz: Self.sampleRateHz,
                    transcriptPartial: trimmedPartial.isEmpty ? nil : trimmedPartial,
                    isFinal: false,
                    rmsLevel: rmsLevel
                )
            )
            return
        }

        // Below speech onset threshold.
        isSpeechDetected = false
        consecutiveBargeInChunks = 0
        didTriggerBargeInForCurrentSpeech = false

        if isHandsFreeUtteranceActive {
            let silenceDuration = now - lastVoiceActivityMono
            if silenceDuration >= Self.handsFreeSilenceFinalizeSec {
                isHandsFreeUtteranceActive = false
                finalizeCurrentUtterance(stopEngineIfPushToTalk: false)
            } else {
                // Keep streaming trailing audio during brief inter-word pauses.
                let trimmedPartial = partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
                onAudioChunk?(
                    VoiceAudioChunkPayload(
                        pcm16Base64: pcm16Base64,
                        sampleRateHz: Self.sampleRateHz,
                        transcriptPartial: trimmedPartial.isEmpty ? nil : trimmedPartial,
                        isFinal: false,
                        rmsLevel: rmsLevel
                    )
                )
            }
        }
    }

    private func finalizeCurrentUtterance(stopEngineIfPushToTalk: Bool) {
        tapProcessor?.setRecognitionRequest(nil)
        let trailing = tapProcessor?.drainPendingChunk()
        let trailingBase64 = trailing?.data.base64EncodedString() ?? ""

        isSpeechDetected = false
        consecutiveBargeInChunks = 0
        didTriggerBargeInForCurrentSpeech = false

        if let sessionId = activeRecognitionSessionId,
           let request = recognitionRequest,
           recognitionTask != nil
        {
            // Flush buffered speech audio and await `result.isFinal` up to 350 ms before cancelling
            // `recognitionTask` so short commands (e.g. "Save Draft") are never truncated or dropped.
            request.endAudio()
            isFinalizingUtterance = true

            let timeoutTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: Self.finalizationGraceTimeoutNs)
                guard !Task.isCancelled, let self else { return }
                self.completePendingFinalization(for: sessionId)
            }
            observerCleaner.setFinalizationTimeoutTask(timeoutTask)
            pendingFinalization = PendingFinalization(
                sessionId: sessionId,
                trailingBase64: trailingBase64,
                stopEngineAfter: stopEngineIfPushToTalk,
                timeoutTask: timeoutTask
            )
            return
        }

        let finalTranscript = partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        teardownRecognitionSession()
        partialTranscript = ""

        if stopEngineIfPushToTalk {
            stopAudioEngineInternal()
        }

        onAudioChunk?(
            VoiceAudioChunkPayload(
                pcm16Base64: trailingBase64,
                sampleRateHz: Self.sampleRateHz,
                transcriptPartial: finalTranscript.isEmpty ? nil : finalTranscript,
                isFinal: true,
                rmsLevel: 0.0
            )
        )
    }

    private func completePendingFinalization(for sessionId: UUID) {
        guard let pending = pendingFinalization, pending.sessionId == sessionId else { return }
        pendingFinalization = nil
        pending.timeoutTask.cancel()
        observerCleaner.setFinalizationTimeoutTask(nil)
        isFinalizingUtterance = false

        let finalTranscript = partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        teardownRecognitionSession()
        partialTranscript = ""

        if pending.stopEngineAfter && !isPushToTalkActive && !isManualDictationActive && voiceMode == .pushToTalk {
            stopAudioEngineInternal()
        }

        onAudioChunk?(
            VoiceAudioChunkPayload(
                pcm16Base64: pending.trailingBase64,
                sampleRateHz: Self.sampleRateHz,
                transcriptPartial: finalTranscript.isEmpty ? nil : finalTranscript,
                isFinal: true,
                rmsLevel: 0.0
            )
        )
    }

    public func teardown() {
        observerCleaner.cleanup()
        stop()
    }
}
