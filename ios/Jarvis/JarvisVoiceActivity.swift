import ActivityKit
import Foundation

@MainActor
final class JarvisVoiceActivity {
    static let shared = JarvisVoiceActivity()
    private var activity: Activity<JarvisCompanionAttributes>?
    private var heartbeat: Task<Void, Never>?
    private var revision = UUID()
    private var content = JarvisCompanionAttributes.ContentState(phase: "连接中", detail: "正在准备麦克风")

    func ensure(required: Bool) throws {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            if required { throw Notice("请在 iPhone 设置 → JARVIS 中允许实时活动，再使用原生锁屏语音动作。") }
            return
        }
        if activity == nil { activity = Activity<JarvisCompanionAttributes>.activities.first { $0.activityState == .active } }
        if activity == nil {
            do {
                activity = try Activity.request(attributes: JarvisCompanionAttributes(),
                    content: ActivityContent(state: content, staleDate: .now.addingTimeInterval(75)), pushType: nil)
            } catch { if required { throw error } }
        }
        if activity != nil, heartbeat == nil {
            heartbeat = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(25))
                    guard !Task.isCancelled, let self, let activity = self.activity else { return }
                    await activity.update(ActivityContent(state: self.content, staleDate: .now.addingTimeInterval(75)))
                }
            }
        }
    }

    func update(_ state: RealtimeVoiceSession.State) async {
        let id = UUID(); revision = id
        switch state {
        case .standby: content = .init(phase: "本机待命", detail: "说 Hi Jarvis · 云端通话已关闭")
        case .connecting: content = .init(phase: "连接中", detail: "正在接通实时语音")
        case .listening, .interrupted: content = .init(phase: "正在听", detail: "可以直接交谈，也可以随时打断")
        case .speaking: content = .init(phase: "正在回复", detail: "说挂了可结束通话并回到本机待命")
        case .idle, .failed:
            heartbeat?.cancel(); heartbeat = nil
            let previous = activity.map { [$0] } ?? Activity<JarvisCompanionAttributes>.activities
            activity = nil
            for previous in previous {
                await previous.end(ActivityContent(state: .init(phase: "已停止", detail: "麦克风已关闭"), staleDate: nil), dismissalPolicy: .immediate)
            }
            return
        }
        guard let activity, revision == id else { return }
        await activity.update(ActivityContent(state: content, staleDate: .now.addingTimeInterval(75)))
    }
}
