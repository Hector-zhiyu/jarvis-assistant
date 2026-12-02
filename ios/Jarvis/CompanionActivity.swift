import ActivityKit
import AppIntents
import Foundation

struct JarvisCompanionAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var phase: String
        var detail: String
    }
    var name: String = "JARVIS"
}

enum CompanionIntentError: LocalizedError {
    case openApp
    var errorDescription: String? { "请先解锁并打开 JARVIS，完成麦克风、语音识别与实时活动授权。" }
}

struct StartJarvisBackgroundVoiceIntent: AudioRecordingIntent, LiveActivityIntent {
    static let title: LocalizedStringResource = "JARVIS 原生语音唤醒"
    static let description = IntentDescription("通过系统音频动作开始连续语音；显示锁屏实时活动。首次需要在前台完成授权。")
    static let openAppWhenRun = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @MainActor func perform() async throws -> some IntentResult {
        #if JARVIS_WIDGET
        try requireJarvisMainApp()
        #else
        try await JarvisRuntime.shared.beginVoice(source: "audio_intent", requireActivity: true)
        #endif
        return .result()
    }
}

struct EndJarvisConversationIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "JARVIS 结束通话"
    static let openAppWhenRun = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed
    @MainActor func perform() async throws -> some IntentResult {
        #if JARVIS_WIDGET
        try requireJarvisMainApp()
        #else
        JarvisRuntime.shared.finishConversation()
        #endif
        return .result()
    }
}

struct StopJarvisListeningIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "JARVIS 关闭麦克风"
    static let openAppWhenRun = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed
    @MainActor func perform() async throws -> some IntentResult {
        #if JARVIS_WIDGET
        try requireJarvisMainApp()
        #else
        JarvisRuntime.shared.stopListening()
        #endif
        return .result()
    }
}

#if JARVIS_WIDGET
private func requireJarvisMainApp() throws { throw CompanionIntentError.openApp }
#endif
