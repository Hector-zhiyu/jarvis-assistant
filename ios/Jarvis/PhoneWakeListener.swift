import AVFoundation
import Foundation
import Speech

// Called synchronously by the audio tap; no PCM is retained or uploaded by standby.
final class WakeBufferSink: @unchecked Sendable {
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var format: AVAudioFormat?
    private var formatChangePending = false
    private var onFormatChange: (@Sendable () -> Void)?
    func setFormatChangeHandler(_ handler: @escaping @Sendable () -> Void) { lock.lock(); onFormatChange = handler; lock.unlock() }
    func replace(_ next: SFSpeechAudioBufferRecognitionRequest?) {
        lock.lock(); let previous = request; request = next; format = nil; formatChangePending = false; lock.unlock()
        previous?.endAudio()
    }
    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        guard let current = request else { lock.unlock(); return }
        if let format, !format.isEqual(buffer.format) {
            let notify = formatChangePending ? nil : onFormatChange
            formatChangePending = true
            lock.unlock()
            notify?()
            return
        }
        format = buffer.format
        current.append(buffer)
        lock.unlock()
    }
}

@MainActor
final class PhoneWakeListener {
    nonisolated let sink = WakeBufferSink()
    var onDiagnostic: ((String, [String: String]) -> Void)?
    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
    private var authorization: Task<Bool, Never>?
    private var recognition: SFSpeechRecognitionTask?
    private var renewal: Task<Void, Never>?
    private var runID: UUID?
    private var onWake: ((String) -> Void)?
    private var onFailure: ((String) -> Void)?
    private var failures = 0
    private var armedAt: TimeInterval = 0

    init() {
        sink.setFormatChangeHandler { [weak self] in
            Task { @MainActor in
                guard let self, self.runID != nil else { return }
                self.renew()
            }
        }
    }

    func authorize() async -> Bool {
        if let authorization { return await authorization.value }
        let pending = Task { @MainActor in
            let status = SFSpeechRecognizer.authorizationStatus()
            let allowed: Bool
            if status == .notDetermined {
                allowed = await withCheckedContinuation { done in
                    SFSpeechRecognizer.requestAuthorization { done.resume(returning: $0 == .authorized) }
                }
            } else { allowed = status == .authorized }
            return allowed && self.recognizer?.supportsOnDeviceRecognition == true
        }
        authorization = pending
        let result = await pending.value
        authorization = nil
        onDiagnostic?("local_speech_authorization", ["status": String(SFSpeechRecognizer.authorizationStatus().rawValue),
                                                      "onDevice": String(recognizer?.supportsOnDeviceRecognition == true)])
        return result
    }

    func start(onWake: @escaping (String) -> Void, onFailure: @escaping (String) -> Void) {
        stop()
        guard SFSpeechRecognizer.authorizationStatus() == .authorized,
              recognizer?.supportsOnDeviceRecognition == true else {
            onFailure("本机唤醒需要系统语音识别权限和离线普通话识别。系统人声快捷指令仍可使用。")
            return
        }
        self.onWake = onWake; self.onFailure = onFailure
        failures = 0; armedAt = ProcessInfo.processInfo.systemUptime + 0.15
        runID = UUID()
        renew()
    }

    private func renew() {
        guard let id = runID, let recognizer else { return }
        recognition?.cancel()
        sink.replace(nil)
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        request.contextualStrings = ["Hi Jarvis", "Hey Jarvis", "嗨贾维斯", "贾维斯", "乔尔维斯"]
        let generation = UUID()
        recognitionID = generation
        onDiagnostic?("local_speech_started", [:])
        sink.replace(request)
        let began = ProcessInfo.processInfo.systemUptime
        recognition = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let final = result?.isFinal == true
            let tokens = result?.bestTranscription.segments.map { VoicePhrases.Token(text: $0.substring, start: $0.timestamp, duration: $0.duration) } ?? []
            Task { @MainActor in
                guard let self, self.runID == id, self.recognitionID == generation else { return }
                if let text, ProcessInfo.processInfo.systemUptime >= self.armedAt,
                   let command = VoicePhrases.wakeCommand(text: text, tokens: tokens) {
                    let callback = self.onWake
                    self.stop()
                    callback?(command)
                    return
                }
                if final || error != nil {
                    if let error {
                        let issue = error as NSError
                        self.onDiagnostic?("local_speech_error", ["domain": issue.domain, "code": String(issue.code)])
                    }
                    self.failures = error == nil || ProcessInfo.processInfo.systemUptime - began > 5 ? 0 : self.failures + 1
                    if self.failures > 4 {
                        let callback = self.onFailure
                        self.stop(); callback?("本机唤醒暂时不可用，请检查离线语音识别。仍可点光环或用系统 Hi Jarvis。")
                    } else { self.scheduleRenewal(after: error == nil ? 0.15 : Double(self.failures)) }
                }
            }
        }
        scheduleRenewal(after: 45)
    }
    private var recognitionID: UUID?

    private func scheduleRenewal(after delay: Double) {
        renewal?.cancel()
        let id = runID
        renewal = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self, self.runID == id, id != nil else { return }
            self.renew()
        }
    }

    func stop() {
        runID = nil; recognitionID = nil
        renewal?.cancel(); renewal = nil
        recognition?.cancel(); recognition = nil
        sink.replace(nil)
        onWake = nil; onFailure = nil
    }
}
