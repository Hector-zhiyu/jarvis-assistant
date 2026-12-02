import AppIntents
import Combine
import SwiftUI
import UserNotifications
import EventKit
#if os(iOS)
import UIKit
#endif

private extension Notification.Name {
    static let jarvisVoiceRequested = Notification.Name("jarvis.voice.requested")
    static let jarvisConflictOpened = Notification.Name("jarvis.conflict.opened")
    static let jarvisTaskOpened = Notification.Name("jarvis.task.opened")
    static let jarvisTaskUpdated = Notification.Name("jarvis.task.updated")
}

private enum LaunchRequest {
    static let voiceKey = "jarvis.intent.voiceAt"
    static let taskKey = "jarvis.push.taskId"

    @MainActor static func requestVoice() {
        UserDefaults.standard.set(Date(), forKey: voiceKey)
        NotificationCenter.default.post(name: .jarvisVoiceRequested, object: nil)
    }

    static func isVoiceURL(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "jarvis-assistant-voice" && url.host?.lowercased() == "start"
            && (url.path.isEmpty || url.path == "/") && url.user == nil && url.password == nil
            && url.port == nil && url.query == nil && url.fragment == nil
    }
}

// Preserve existing shortcuts while giving the current action a distinct search result.
struct OpenJarvisIntent: AppIntent {
    static let title: LocalizedStringResource = "打开贾维斯"
    static let description = IntentDescription("在贾维斯中开始实时语音对话。")
    static let openAppWhenRun = true
    static let isDiscoverable = false

    @MainActor func perform() async throws -> some IntentResult {
        LaunchRequest.requestVoice()
        return .result()
    }
}

struct StartJarvisVoiceIntent: AppIntent {
    static let title: LocalizedStringResource = "JARVIS 开始语音"
    static let description = IntentDescription("打开 JARVIS 并开始实时对话，可挂断后再次唤起。")
    static let openAppWhenRun = true

    @MainActor func perform() async throws -> some IntentResult {
        LaunchRequest.requestVoice()
        return .result()
    }
}

// A system-mediated single turn, separate from the full Realtime microphone session.
// Siri owns speech input/output, so this action does not open the app or activate background recording.
struct AskJarvisQuickIntent: AppIntent {
    static let title: LocalizedStringResource = "JARVIS 锁屏问一句"
    static let description = IntentDescription("通过 Siri 问一句或交办电脑任务，不打开实时语音通话。系统可能因首次授权或设备策略要求解锁。")
    static let openAppWhenRun = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @Parameter(title: "问题或任务", requestValueDialog: "你想问什么，或让电脑做什么？")
    var question: String

    static var parameterSummary: some ParameterSummary { Summary("问 JARVIS：\(\.$question)") }

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let text = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.utf16.count <= 4000 else { throw Notice("请说一个不超过4000字的问题或任务。") }
        guard let pairing = try PairingKeychain.load() else { throw PhoneRelayError.notPaired }
        let answer = try await PhoneRelay(pairing: pairing).chat(text, mode: .brief, history: [], requestID: UUID())
        return .result(dialog: IntentDialog(stringLiteral: String(answer.prefix(1800))))
    }
}

struct JarvisShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: StartJarvisVoiceIntent(),
            phrases: ["打开\(.applicationName)", "和\(.applicationName)对话", "打开\(.applicationName)语音", "Talk to \(.applicationName)"],
            shortTitle: "JARVIS 开始语音",
            systemImageName: "waveform"
        )
        AppShortcut(
            intent: StartJarvisBackgroundVoiceIntent(),
            phrases: ["唤醒\(.applicationName)", "开始\(.applicationName)通话"],
            shortTitle: "JARVIS 原生语音唤醒",
            systemImageName: "mic"
        )
        AppShortcut(
            intent: AskJarvisQuickIntent(),
            phrases: ["问\(.applicationName)", "请\(.applicationName)帮忙"],
            shortTitle: "JARVIS 锁屏问一句",
            systemImageName: "bubble.left.and.text.bubble.right"
        )
    }
}

#if os(iOS)
@MainActor
final class JarvisNotifications: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    @Published private(set) var deviceToken: String?
    @Published private(set) var registrationIssue: String?

    static var configured: Bool {
        Bundle.main.object(forInfoDictionaryKey: "JarvisPushEnabled") as? String == "YES"
    }

    func application(
        _ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func activateIfAuthorized() async {
        guard Self.configured else { return }
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        if status == .authorized || status == .provisional || status == .ephemeral {
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func enable() async throws {
        let granted = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
        guard granted else { throw Notice("请在系统设置中允许贾维斯发送通知。") }
        UIApplication.shared.registerForRemoteNotifications()
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        self.deviceToken = deviceToken.map { String(format: "%02x", $0) }.joined()
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        registrationIssue = "手机暂时无法注册任务通知。"
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        if notification.request.identifier.hasPrefix(CalendarConflictWatch.prefix) { return [.banner,.list] }
        if notification.request.content.userInfo["taskId"] is String {
            NotificationCenter.default.post(name: .jarvisTaskUpdated, object: nil)
        }
        return [.banner, .list, .sound]
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        if response.notification.request.identifier.hasPrefix(CalendarConflictWatch.prefix) {
            UserDefaults.standard.set(true,forKey:"jarvis.conflict.openPanel")
            NotificationCenter.default.post(name:.jarvisConflictOpened,object:nil)
            return
        }
        let details = response.notification.request.content.userInfo
        if let id = details["taskId"] as? String, UUID(uuidString: id) != nil {
            UserDefaults.standard.set(id, forKey: LaunchRequest.taskKey)
            NotificationCenter.default.post(name: .jarvisTaskOpened, object: nil)
        }
    }
}

@main
struct JarvisApp: App {
    @UIApplicationDelegateAdaptor(JarvisNotifications.self) private var notifications
    @StateObject private var runtime = JarvisRuntime.shared
    private var state: JarvisState { runtime.state }

    init() {
        JarvisShortcuts.updateAppShortcutParameters()
    }

    var body: some Scene {
        WindowGroup {
            JarvisRoot(runtime: runtime, state: state, voice: runtime.voice, reminders: runtime.reminders,
                       enableNotifications: JarvisNotifications.configured ? { try await notifications.enable() } : nil)
                .onReceive(notifications.$deviceToken.compactMap { $0 }) { token in
                    Task { try? await state.registerPush(token) }
                }
                .onReceive(notifications.$registrationIssue.compactMap { $0 }) { issue in
                    state.notice = issue
                }
                .task(id: state.pairing?.key) {
                    guard state.pairing != nil else { return }
                    await notifications.activateIfAuthorized()
                    if let token = notifications.deviceToken {
                        do { try await state.registerPush(token) }
                        catch where !Task.isCancelled { state.notice = error.localizedDescription }
                        catch {}
                    }
                }
                .preferredColorScheme(.dark)
                .tint(JarvisPalette.aqua)
                .onOpenURL { url in
                    if url.scheme == "jarvis-assistant-voice", url.host == "receipt" { runtime.receiveHandoff(url); return }
                    if url.scheme == "jarvis-assistant-voice", url.host == "status", url.query == nil { return }
                    guard LaunchRequest.isVoiceURL(url) else { return }
                    LaunchRequest.requestVoice()
                }
        }
    }
}
#endif

struct JarvisRoot: View {
    private enum Panel: Identifiable {
        case connection
        case tasks(String?)
        case memory
        case services
        case pocket
        case apps
        case reminders(ReminderDraft?)

        var id: String {
            switch self {
            case .connection: "connection"
            case .tasks(let id): "tasks-\(id ?? "list")"
            case .memory: "memory"
            case .services: "services"
            case .pocket: "pocket"
            case .apps: "apps"
            case .reminders(let draft): "reminders-\(draft?.id.uuidString ?? "list")"
            }
        }
    }

    @Environment(\.scenePhase) private var scenePhase
    @ObservedObject var runtime: JarvisRuntime
    @ObservedObject var state: JarvisState
    @ObservedObject var voice: RealtimeVoiceSession
    @ObservedObject var reminders: ReminderStore
    var enableNotifications: (() async throws -> Void)?

    @State private var panel: Panel?
    #if DEBUG
    @State private var audioCheckStarted = false
    #endif

    var body: some View {
        JarvisHome(
            state: state, voice: voiceDisplay, effectsVisible: panel == nil,
            partial: voice.transcript, userPartial: voice.userTranscript,
            toggleVoice: toggleVoice, interrupt: voice.interrupt, openConnection: { panel = .connection },
            openTasks: { panel = .tasks(nil) }, openMemory: { panel = .memory }, openReminders: openReminders,
            openServices: { panel = .services }, openPocket: { panel = .pocket }, openApps:{panel = .apps}, stopListening: runtime.stopListening
        )
        .sheet(item: $panel, onDismiss: { consumeVoiceRequest(offerPairing: false) }) { panel in
            switch panel {
            case .connection:
                ConnectionPanel(state: state, voice: voice, enableNotifications: enableNotifications)
            case .tasks(let id):
                TasksPanel(state: state, taskID: id)
            case .memory:
                MemoryPanel(state: state)
            case .apps:
                NavigationStack {AppLibraryView(apps:state.phoneTools.apps,shop:state.phoneTools.apps.shop)
                    .toolbar {ToolbarItem(placement:.confirmationAction){Button("完成"){self.panel=nil}}}}
            case .pocket:
                NavigationStack { PocketDeskView(tools:state.phoneTools,desk:state.phoneTools.pocket)
                    .toolbar { ToolbarItem(placement:.confirmationAction) { Button("完成"){self.panel=nil} } } }
            case .services:
                DailyServicesPanel(state: state, tools: state.phoneTools)
            case .reminders(let draft):
                RemindersPanel(store: reminders, suggested: draft) { title in
                    state.notice = "已添加提醒「\(title)」。"
                }
            }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            #if DEBUG
            if ProcessInfo.processInfo.environment["JARVIS_UI_SHOW_CONNECTION"] == "1" {
                panel = .connection
            }
            if ProcessInfo.processInfo.environment["JARVIS_AUDIO_STARTUP_CHECK"] == "1", !audioCheckStarted {
                audioCheckStarted = true
                await RealtimeVoiceSession.checkAudioStartup()
            }
            #endif
            state.restore()
            #if DEBUG
            if ProcessInfo.processInfo.environment["JARVIS_ACTIVITY_UI_CHECK"] == "1" {
                try? await Task.sleep(for: .milliseconds(600))
                try? JarvisVoiceActivity.shared.ensure(required: false)
                await JarvisVoiceActivity.shared.update(.standby)
            }
            #endif
            consumeVoiceRequest(offerPairing: true)
            consumeTaskRequest()
            consumeConflictRequest()
            if !voice.hasActiveSession { await runtime.armStandby() }
            await state.monitor()
        }
        .onChange(of: state.pairing?.key) { old, new in
            guard old != new else { return }
            if old != nil { runtime.stopListening() }
            consumeVoiceRequest(offerPairing: false)
            if new != nil { Task { await runtime.armStandby() } }
        }
        .onChange(of: state.connection) { _, next in
            if next == .revoked { runtime.stopListening() }
        }
        .onChange(of: voice.standbyIssue) { _, issue in
            if let issue { state.notice = issue }
        }
        .onReceive(state.phoneTools.apps.$present){ open in
            if open {panel = .apps;Task { @MainActor in state.phoneTools.apps.present=false }}
        }
        .onReceive(state.phoneTools.pocket.$showDesk) { open in
            if open { panel = .pocket; Task { @MainActor in state.phoneTools.pocket.showDesk = false } }
        }
        .onReceive(state.phoneTools.$pending)  { draft in
            if draft != nil, appIsActive, panel == nil { panel = .services }
        }
        .onChange(of: runtime.pendingReminder?.id) { _, next in
            if next != nil, appIsActive, panel == nil { openReminders() }
        }
        .onChange(of: voice.state) { _, next in
            if case .failed(let message) = next { state.notice = message }
            else if next == .idle, let message = voice.endNotice { state.notice = message }
        }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisVoiceRequested)) { _ in
            consumeVoiceRequest(offerPairing: true)
        }
        #if os(iOS)
        .onReceive(NotificationCenter.default.publisher(for:.EKEventStoreChanged)) { _ in
            if state.phoneTools.conflictWatch.enabled { Task { _ = try? await state.phoneTools.conflictWatch.refresh(state.phoneTools.store) } }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            if state.phoneTools.conflictWatch.enabled { Task { _ = try? await state.phoneTools.conflictWatch.refresh(state.phoneTools.store) } }
            state.restore()
            consumeVoiceRequest(offerPairing: true)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
            state.restore()
            consumeVoiceRequest(offerPairing: true)
        }
        #endif
        .onReceive(NotificationCenter.default.publisher(for:.jarvisConflictOpened)) { _ in consumeConflictRequest() }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisTaskOpened)) { _ in consumeTaskRequest() }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisTaskUpdated)) { _ in
            Task { await state.refresh() }
        }
    }

    private var voiceDisplay: VoiceDisplay {
        switch voice.state {
        case .idle: runtime.startingVoice ? .connecting : .idle
        case .standby: .standby
        case .failed: .failed
        case .connecting: .connecting
        case .listening: .listening
        case .speaking: .speaking
        case .interrupted: .interrupted
        }
    }

    private var appIsActive: Bool {
        #if os(iOS)
        UIApplication.shared.applicationState == .active
        #else
        scenePhase == .active
        #endif
    }

    private func toggleVoice() {
        if voiceDisplay.active {
            stopVoice()
        } else if state.pairing == nil {
            UserDefaults.standard.set(Date(), forKey: LaunchRequest.voiceKey)
            panel = .connection
        } else {
            beginVoice()
        }
    }

    private func consumeVoiceRequest(offerPairing: Bool) {
        guard appIsActive,
              let date = UserDefaults.standard.object(forKey: LaunchRequest.voiceKey) as? Date else { return }
        #if os(iOS)
        guard UIApplication.shared.isProtectedDataAvailable else { return }
        #endif
        guard Date().timeIntervalSince(date) < 300 else {
            UserDefaults.standard.removeObject(forKey: LaunchRequest.voiceKey)
            return
        }
        guard state.pairing != nil else {
            if offerPairing { panel = .connection }
            return
        }
        // The request is one-shot; UI panels do not block the app-wide voice controller.
        UserDefaults.standard.removeObject(forKey: LaunchRequest.voiceKey)
        runtime.requestVoice(source: "system_shortcut")
    }

    private func consumeConflictRequest() {
        if UserDefaults.standard.bool(forKey:"jarvis.conflict.openPanel") {
            UserDefaults.standard.removeObject(forKey:"jarvis.conflict.openPanel"); panel = .services
        }
    }

    private func consumeTaskRequest() {
        guard scenePhase == .active,
              let id = UserDefaults.standard.string(forKey: LaunchRequest.taskKey) else { return }
        UserDefaults.standard.removeObject(forKey: LaunchRequest.taskKey)
        if state.pairing != nil { panel = .tasks(id) }
    }

    private func beginVoice() { runtime.requestVoice(source: "button") }
    private func stopVoice() { runtime.finishConversation() }

    private func openReminders() {
        panel = .reminders(runtime.pendingReminder)
        runtime.pendingReminder = nil
    }


}
