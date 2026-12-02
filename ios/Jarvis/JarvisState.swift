import Combine
import Foundation

enum InputRoute: String, CaseIterable, Identifiable {
    case conversation
    case mac

    var id: String { rawValue }
    var title: String { self == .conversation ? "对话" : "Mac 任务" }
    var symbol: String { self == .conversation ? "bubble.left" : "desktopcomputer" }
}

struct ConversationLine: Codable, Identifiable {
    enum Role: String, Codable {
        case user
        case assistant
        case status
    }

    let id: UUID
    let role: Role
    let route: String
    let text: String
    // Optional so earlier on-device transcripts still decode.
    let createdAt: Date?

    init(id: UUID = UUID(), role: Role, route: String, text: String, createdAt: Date = .now) {
        self.createdAt = createdAt
        self.id = id
        self.role = role
        self.route = route
        self.text = text
    }
}

struct PendingMacTask: Codable, Identifiable {
    let id: UUID
    let instruction: String
    var retries: Int = 0
    var retryAt: Date = .distantPast
    var lastError: String?
    var needsAttention = false
}

private struct PendingChatRequest: Codable {
    let id: UUID
    let text: String
    let mode: AssistantMode
    let history: [PhoneRelay.ChatTurn]
}

private struct PhoneSnapshot: Codable {
    var pairingKey: String? = nil
    var conversation: [ConversationLine] = []
    var pending: [PendingMacTask] = []
    var tasks: [MacTask] = []
    var learned: PreferenceProfile?
    var pendingChat: PendingChatRequest?
}

private enum SnapshotStore {
    static func load(pairingKey: String?) throws -> PhoneSnapshot {
        let url = try fileURL()
        guard FileManager.default.fileExists(atPath: url.path) else {
            return PhoneSnapshot(pairingKey: pairingKey)
        }
        let snapshot = try JSONDecoder().decode(PhoneSnapshot.self, from: Data(contentsOf: url))
        return snapshot.pairingKey == pairingKey ? snapshot : PhoneSnapshot(pairingKey: pairingKey)
    }

    static func save(_ snapshot: PhoneSnapshot) throws {
        let data = try JSONEncoder().encode(snapshot)
        #if os(iOS)
        try data.write(to: fileURL(), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: fileURL(), options: .atomic)
        #endif
    }

    static func clear() throws {
        let url = try fileURL()
        if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
    }

    private static func fileURL() throws -> URL {
        let manager = FileManager.default
        let support = try manager.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                      appropriateFor: nil, create: true)
        var directory = support.appendingPathComponent("JarvisPhone", isDirectory: true)
        if !manager.fileExists(atPath: directory.path) {
            try manager.createDirectory(at: directory, withIntermediateDirectories: true)
            var options = URLResourceValues()
            options.isExcludedFromBackup = true
            try directory.setResourceValues(options)
        }
        return directory.appendingPathComponent("phone-state.json")
    }
}

enum MacConnection: Equatable {
    case unpaired
    case checking
    case online
    case offline(lastSeen: Date?)
    case unreachable
    case revoked

    var title: String {
        switch self {
        case .unpaired: "连接 Jarvis"
        case .checking: "连接中"
        case .online: "Mac 在线"
        case .offline: "Mac 离线"
        case .unreachable: "中转暂不可达"
        case .revoked: "配对已失效"
        }
    }
}

@MainActor
final class JarvisState: ObservableObject {
    @Published private(set) var pairing: PhonePairing?
    @Published private(set) var connection: MacConnection = .unpaired
    @Published private(set) var pairedRestorationFailed = false
    @Published private(set) var conversation: [ConversationLine] = []
    @Published private(set) var pending: [PendingMacTask] = []
    @Published private(set) var tasks: [MacTask] = []
    @Published private(set) var memory: [MemoryItem] = []
    @Published private(set) var pairingBusy = false
    @Published private(set) var sending = false
    @Published private(set) var submittingID: UUID?
    @Published private(set) var decisionTaskID: String?
    let phoneTools = PhoneDailyTools(reminders: ReminderStore())
    @Published var notice: String?
    @Published var draft = ""
    @Published var route: InputRoute = .conversation
    @Published var mode: AssistantMode {
        didSet { UserDefaults.standard.set(mode.rawValue, forKey: "jarvis.mode") }
    }

    @Published private(set) var preferences = PreferenceProfile()
    private var learningTask: Task<Void,Never>?
    var preferenceContext: String { preferences.context }
    func setLearning(_ enabled: Bool) {
        var profile = preferences
        profile.enabled = enabled
        profile.suppressedTurn=conversation.last(where:{$0.role == .user})?.id
        profile.pending.removeAll()
        saveProfile(profile)
    }
    func forgetPreference(_ topic: String) {
        var profile = preferences
        profile.suppressedTurn=conversation.last(where:{$0.role == .user})?.id
        profile.entries.removeAll { $0.topic == topic }
        // A deleted observation cannot be recovered by an old worker.
        profile.pending.removeAll()
        saveProfile(profile)
    }
    func learnSpokenPreference(topic:String,evidence:String,turn:LiveUserTurn) -> Bool {
        guard preferences.enabled,PreferenceProfile.topics.contains(topic),PreferenceProfile.eligible(turn.text),
              turn.text.count<=140,turn.text==evidence,
              let line=conversation.last(where:{$0.role == .user}),line.route=="实时语音",line.text==evidence,
              preferences.suppressedTurn != line.id else {return false}
        if preferences.entries.first(where:{$0.topic==topic})?.evidence==evidence {return true}
        var profile=preferences
        if !profile.pending.contains(where:{$0.id==line.id}) {profile.pending.append(line)}
        profile.accept(.init(topic:topic,evidence:evidence,updated:.now),for:line)
        saveProfile(profile)
        return true
    }
    private func saveProfile(_ profile: PreferenceProfile) {
        snapshot.learned = profile
        preferences = profile
        persistVisibleState()
    }
    private func learn(_ line: ConversationLine) {
        guard pairing != nil else { return }
        var profile = preferences
        profile.enqueue(line)
        if profile.pending.count != preferences.pending.count || profile.pending.last?.id != preferences.pending.last?.id {
            saveProfile(profile)
        }
        resumeLearning()
    }
    private func resumeLearning() {
        guard learningTask == nil, preferences.enabled, !preferences.pending.isEmpty, let identity = pairing else { return }
        learningTask = Task { [weak self] in
            guard let self else { return }
            defer { self.learningTask = nil; self.resumeLearning() }
            while self.pairing == identity, self.preferences.enabled, let line = self.preferences.pending.first {
                let result = await PreferenceLearner.infer(line.text)
                guard self.pairing == identity else { break }
                var profile = self.preferences
                profile.accept(result, for:line)
                self.saveProfile(profile)
            }
        }
    }

    private var snapshot = PhoneSnapshot()
    private var refreshRunning = false
    private var pushRegistration: String?
    private static let textLimit = 4_000

    init() {
        mode = AssistantMode(rawValue: UserDefaults.standard.string(forKey: "jarvis.mode") ?? "") ?? .daily
        restore()
    }

    var approvalCount: Int { tasks.filter { $0.approval != nil && $0.status == "approval" }.count }
    var activeCount: Int { pending.count + tasks.filter(\.inProgress).count }
    var relay: PhoneRelay? { pairing.map { PhoneRelay(pairing: $0) } }

    func restore() {
        guard pairing == nil else { return }
        do {
            pairing = try PairingKeychain.load()
            pairedRestorationFailed = false
            connection = pairing == nil ? .unpaired : .checking
            do {
                publish(try SnapshotStore.load(pairingKey: pairing?.key))
                if let previous = snapshot.pendingChat, draft.isEmpty {
                    draft = previous.text
                    mode = previous.mode
                    notice = "上次回复尚未确认。再次发送可取回同一条请求的结果。"
                }
            } catch {
                publish(PhoneSnapshot(pairingKey: pairing?.key))
                notice = "手机上的对话和待发送任务暂时无法读取。"
            }
        } catch {
            pairedRestorationFailed = true
            notice = error.localizedDescription
        }
    }

    func pair(origin: String, code: String, name: String) async throws {
        guard !pairingBusy else { return }
        pairingBusy = true
        defer { pairingBusy = false }
        let code = code.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = String(decoding: name.trimmingCharacters(in: .whitespacesAndNewlines).utf16.prefix(40), as: UTF16.self)
        guard code.utf8.count == 8, code.utf8.allSatisfy({ (48...57).contains($0) }) else {
            throw Notice("请输入 Mac 上生成的八位数字配对码。")
        }
        let new = try await PhoneRelay.pair(origin: origin, code: code, name: name.isEmpty ? "iPhone" : name)
        try PairingKeychain.save(new)
        pairing = new
        pairedRestorationFailed = false
        connection = .checking
        pushRegistration = nil
        memory = []
        draft = ""
        publish(PhoneSnapshot(pairingKey: new.key))
        persistVisibleState()
        await refresh()
    }

    func disconnect() throws {
        try PairingKeychain.remove()
        pairing = nil
        connection = .unpaired
        memory = []
        draft = ""
        pushRegistration = nil
        publish(PhoneSnapshot())
        try SnapshotStore.clear()
    }

    func monitor() async {
        resumeLearning()
        restore()
        while !Task.isCancelled {
            await refresh()
            let seconds = activeCount > 0 ? 4 : 12
            try? await Task.sleep(for: .seconds(seconds))
        }
    }

    func refresh() async {
        guard let relay, let current = pairing, !refreshRunning else { return }
        refreshRunning = true
        defer { refreshRunning = false }
        do {
            let status = try await relay.status()
            guard current == pairing, !Task.isCancelled else { return }
            connection = status.macOnline ? .online : .offline(lastSeen: jarvisDate(status.lastSeenAt))
            await flushPending()
            let remote = try await relay.tasks()
            guard current == pairing, !Task.isCancelled else { return }
            // A task submitted while the list request was in flight can appear on its next refresh.
            var updated = snapshot
            updated.tasks = remote + updated.tasks.filter { local in !remote.contains(where: { $0.id == local.id }) }
            updated.tasks = Array(updated.tasks.prefix(150))
            if updated.tasks != snapshot.tasks {
                publish(updated)
                persistVisibleState()
            }
        } catch {
            guard current == pairing, !Task.isCancelled else { return }
            if (error as? PhoneRelayError)?.requiresPairing == true {
                connection = .revoked
            } else {
                connection = .unreachable
            }
        }
    }

    func butlerHandover() async throws -> String {
        let brief = try await phoneTools.execute(.init(service:"briefing"))
        let pendingItems = pending.map { "待发往电脑 · \($0.instruction.prefix(120))" }
        let priority = tasks.sorted {
            let ranks = ["approval":0,"blocked":1,"failed":2,"running":3,"queued":4]
            let a = ranks[$0.status] ?? 5, b = ranks[$1.status] ?? 5
            if a != b { return a < b }
            return ($0.updatedAt ?? "") > ($1.updatedAt ?? "")
        }
        let rows = priority.prefix(8).map { "\($0.statusTitle) · \($0.title)" + ($0.updatedAt.flatMap(jarvisDate).map { "（\($0.formatted())）" } ?? "") }
        let work = (Array(pendingItems.prefix(5))+rows).joined(separator:"\n")
        return brief + "\n\n电脑任务 · 手机上的最近记录\n" + (work.isEmpty ? "暂无已同步任务。" : work)
    }

    func recordPhoneReceipt(_ text: String) {
        addLine(ConversationLine(role:.status,route:"iPhone",text:text))
    }

    func sendDraft(onUnpaired: (() -> Void)? = nil) async {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        guard text.utf16.count <= Self.textLimit else {
            notice = "单条消息最多 \(Self.textLimit) 个字。"
            return
        }
        var localCommand: PhoneCommand?
        if route == .conversation {
            guard !sending else { return }
            let identity = pairing
            sending = true
            localCommand = await PhoneCommand.resolve(text)
            sending = false
            guard !Task.isCancelled, identity == pairing, route == .conversation,
                  draft.trimmingCharacters(in:.whitespacesAndNewlines) == text else { return }
        }
        if let command = localCommand {
            let identity = pairing
            sending = true
            defer { sending = false }
            draft = ""
            addLine(ConversationLine(role:.user,route:"iPhone",text:text))
            do {
                let resolved = command
                let reply: String
                if resolved.service=="preference_forget",let topic=resolved.args["topic"] {
                    forgetPreference(topic);reply="已忘记这项偏好。"
                } else {
                    reply = try await resolved.service == "handover" ? butlerHandover() : phoneTools.execute(resolved)
                }
                if identity == pairing { addLine(ConversationLine(role:.assistant,route:"iPhone",text:reply)) }
            } catch {
                if identity == pairing { addLine(ConversationLine(role:.status,route:"iPhone",text:error.localizedDescription)) }
            }
            return
        }
        guard let relay, let current = pairing else {
            notice = PhoneRelayError.notPaired.localizedDescription
            onUnpaired?()
            return
        }
        if route == .mac {
            do {
                try enqueue(text, includeUserMessage: true)
                draft = ""
                await flushPending()
            } catch {
                notice = error.localizedDescription
            }
            return
        }
        guard !sending else { return }
        let currentMode = mode
        let request: PendingChatRequest
        if let previous = snapshot.pendingChat, previous.text == text, previous.mode == currentMode {
            request = previous
        } else {
            request = PendingChatRequest(id: UUID(), text: text, mode: currentMode, history: (preferenceContext.isEmpty ? [] : [PhoneRelay.ChatTurn(role:"user",text:"我在此前对话中表达过这些偏好，仅供参考：\n" + preferenceContext)]) + dialogHistory(limit: 7))
        }
        let line = ConversationLine(id: request.id, role: .user, route: "对话", text: text)
        var updated = snapshot
        updated.pendingChat = request
        updated.conversation.removeAll { $0.id == line.id }
        updated.conversation.append(line)
        updated.conversation = Array(updated.conversation.suffix(120))
        do {
            try SnapshotStore.save(updated)
        } catch {
            notice = "手机存储暂时不可用，消息尚未发送。"
            return
        }
        publish(updated)
        sending = true
        defer { sending = false }
        draft = ""
        do {
            let answer = try await relay.chat(text, mode: request.mode, history: request.history, requestID: request.id)
            guard current == pairing else { return }
            snapshot.pendingChat = nil
            learn(line)
            addLine(ConversationLine(role: .assistant, route: currentMode.title, text: answer))
        } catch {
            guard current == pairing else { return }
            var updated = snapshot
            updated.conversation.removeAll { $0.id == line.id }
            publish(updated)
            persistVisibleState()
            if draft.isEmpty { draft = text }
            if case .server(_, let code, _) = error as? PhoneRelayError, code == "CHAT_UNCERTAIN" {
                notice = "上次对话的执行结果尚未确认。请先打开「任务」检查进度。"
            } else {
                notice = error.localizedDescription
            }
        }
    }

    @discardableResult
    func enqueue(_ input: String, includeUserMessage: Bool) throws -> UUID {
        guard pairing != nil else { throw PhoneRelayError.notPaired }
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.utf16.count <= Self.textLimit else {
            throw Notice("请输入不超过 \(Self.textLimit) 个字的任务。")
        }
        let entry = PendingMacTask(id: UUID(), instruction: text)
        var updated = snapshot
        updated.pending.append(entry)
        if includeUserMessage {
            updated.conversation.append(ConversationLine(role: .user, route: "Mac 任务", text: text))
        }
        updated.conversation.append(ConversationLine(
            id: entry.id, role: .status, route: "Mac 任务", text: "任务已保存在手机，等待发送。"
        ))
        updated.conversation = Array(updated.conversation.suffix(120))
        do {
            try SnapshotStore.save(updated)
        } catch {
            throw Notice("手机存储暂时不可用，任务尚未发送。")
        }
        publish(updated)
        return entry.id
    }

    func retryPending(_ id: UUID) async {
        guard let index = snapshot.pending.firstIndex(where: { $0.id == id }) else { return }
        var updated = snapshot
        updated.pending[index].retryAt = .distantPast
        updated.pending[index].needsAttention = false
        publish(updated)
        persistVisibleState()
        await flushPending()
    }

    func discardPending(_ id: UUID) {
        guard submittingID != id else { return }
        var updated = snapshot
        updated.pending.removeAll { $0.id == id }
        updateLine(id, to: "已从手机的发送队列移除。", in: &updated)
        publish(updated)
        persistVisibleState()
    }

    func flushPending() async {
        guard let relay, let current = pairing, submittingID == nil, connection != .revoked else { return }
        while !Task.isCancelled, current == pairing,
              let entry = pending.first(where: { !$0.needsAttention && $0.retryAt <= Date() }) {
            submittingID = entry.id
            defer { submittingID = nil }
            do {
                let task = try await relay.submit(id: entry.id, instruction: entry.instruction)
                guard current == pairing else { return }
                var updated = snapshot
                updated.pending.removeAll { $0.id == entry.id }
                storeTask(task, in: &updated)
                updateLine(entry.id, to: "中转服务已接收任务，打开「任务」查看进度。", in: &updated)
                publish(updated)
                persistVisibleState()
            } catch {
                guard current == pairing, !Task.isCancelled,
                      let index = snapshot.pending.firstIndex(where: { $0.id == entry.id }) else { return }
                let relayError = error as? PhoneRelayError
                let willRetry = error is URLError || relayError?.shouldRetry == true
                var updated = snapshot
                updated.pending[index].retries += 1
                let wait = min(120, pow(2, Double(min(updated.pending[index].retries, 7))))
                updated.pending[index].retryAt = Date().addingTimeInterval(wait)
                updated.pending[index].lastError = error.localizedDescription
                updated.pending[index].needsAttention = !willRetry
                if relayError?.requiresPairing == true { connection = .revoked }
                let message = willRetry ? "等待网络恢复，将自动重试。" : "任务待处理，请打开「任务」查看。"
                updateLine(entry.id, to: message, in: &updated)
                publish(updated)
                persistVisibleState()
                if connection == .revoked || willRetry { return }
            }
        }
    }

    // Persist the request before sending; repeated delivery uses the same idempotency key.
    func submitLookup(_ instruction: String) async throws -> MacTask {
        guard let relay, let current = pairing else { throw PhoneRelayError.notPaired }
        let requestID = try enqueue(instruction, includeUserMessage: false)
        let task = try await relay.submit(id: requestID, instruction: instruction)
        guard current == pairing else { throw PhoneRelayError.notPaired }
        var updated = snapshot
        updated.pending.removeAll { $0.id == requestID }
        storeTask(task, in: &updated)
        updateLine(requestID, to: "正在查询，请稍候。", in: &updated)
        publish(updated)
        persistVisibleState()
        return task
    }

    func dailyService(_ service: String, query: String = "", resource: String? = nil,
                      start: String? = nil, end: String? = nil) async throws -> String {
        guard let relay else { throw PhoneRelayError.notPaired }
        guard try await relay.status().macOnline else { throw Notice("Mac 当前离线。请让电脑联网并保持 JARVIS 运行；手机日历、待办、收件箱、天气和网页搜索可从「日常服务」使用。") }
        var request = ["service": service]
        if !query.isEmpty { request["query"] = query }
        if let resource { request["resource"] = resource }
        if let start { request["start"] = start }
        if let end { request["end"] = end }
        let data = try JSONSerialization.data(withJSONObject: request, options: [.sortedKeys])
        let task = try await submitLookup("[JARVIS_DAILY_V1]" + String(decoding: data, as: UTF8.self))
        let deadline = ProcessInfo.processInfo.systemUptime + (service == "connect" ? 65 : 35)
        while !Task.isCancelled, ProcessInfo.processInfo.systemUptime < deadline {
            let current = try await loadTask(id: task.id)
            if !current.inProgress || current.status == "approval" {
                return [current.status == "succeeded" ? nil : current.statusTitle,
                        current.summary, current.error,
                        current.status == "approval" ? "请在任务页查看并确认。" : nil]
                    .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
            }
            try await Task.sleep(for: .seconds(1))
        }
        try Task.checkCancellation()
        return "服务请求仍在处理中，请在任务页查看结果。无需重复提交。"
    }

    func loadTask(id: String) async throws -> MacTask {
        guard let relay, let current = pairing else { throw PhoneRelayError.notPaired }
        let task = try await relay.task(id: id)
        guard current == pairing else { throw PhoneRelayError.notPaired }
        var updated = snapshot
        storeTask(task, in: &updated)
        publish(updated)
        persistVisibleState()
        return task
    }

    func decide(task: MacTask, approval: MacTask.Approval, allowed: Bool) async throws {
        guard decisionTaskID == nil, let relay, let current = pairing else { return }
        decisionTaskID = task.id
        defer { decisionTaskID = nil }
        // Re-read the approval identifier so a stale sheet cannot confirm a replacement request.
        let latest = try await loadTask(id: task.id)
        guard current == pairing, latest.status == "approval", latest.approval == approval else {
            throw Notice("确认内容已更新。请重新查看预览。")
        }
        do {
            try await relay.decide(task: task.id, approval: approval.id, allowed: allowed)
        } catch {
            _ = try? await loadTask(id: task.id)
            throw error
        }
        guard current == pairing else { return }
        if let latest = try? await loadTask(id: task.id), latest.status != "approval" { return }
        var updated = snapshot
        let submitted = MacTask(id: task.id, title: task.title, status: "running", updatedAt: task.updatedAt,
                                progress: .init(message: "决定已提交，等待 Mac 更新。", percent: nil),
                                summary: nil, error: nil, approval: nil)
        storeTask(submitted, in: &updated)
        publish(updated)
        persistVisibleState()
    }

    func refreshMemory() async throws {
        guard let relay, let current = pairing else { throw PhoneRelayError.notPaired }
        let items = try await relay.memory()
        guard current == pairing else { throw PhoneRelayError.notPaired }
        memory = items
    }

    func remember(_ text: String) async throws {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        guard text.utf16.count <= 800 else { throw Notice("单条记忆最多 800 个字。") }
        guard let relay, let current = pairing else { throw PhoneRelayError.notPaired }
        let item = try await relay.remember(text)
        guard current == pairing else { throw PhoneRelayError.notPaired }
        memory.removeAll { $0.id == item.id }
        memory.insert(item, at: 0)
    }

    func forget(_ id: String) async throws {
        guard let relay, let current = pairing else { throw PhoneRelayError.notPaired }
        try await relay.forget(id: id)
        guard current == pairing else { throw PhoneRelayError.notPaired }
        memory.removeAll { $0.id == id }
    }

    func registerPush(_ token: String) async throws {
        guard let relay, let current = pairing else { return }
        let registration = "\(current.device.id)|\(token)"
        guard registration != pushRegistration else { return }
        try await relay.registerPush(token)
        guard current == pairing else { return }
        pushRegistration = registration
    }

    func appendVoice(isUser: Bool, text: String) {
        let line = ConversationLine(role: isUser ? .user : .assistant, route: "实时语音", text: text)
        addLine(line)
        if isUser { learn(line) }
    }

    func dialogHistory(limit: Int) -> [PhoneRelay.ChatTurn] {
        conversation.filter { $0.role != .status && $0.route != "Mac 任务" && $0.route != "iPhone" }.suffix(limit).map {
            PhoneRelay.ChatTurn(role: $0.role.rawValue, text: String(decoding: $0.text.utf16.prefix(Self.textLimit), as: UTF16.self))
        }
    }

    private func addLine(_ line: ConversationLine) {
        guard !line.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        var updated = snapshot
        updated.conversation.append(line)
        updated.conversation = Array(updated.conversation.suffix(120))
        publish(updated)
        persistVisibleState()
    }

    private func updateLine(_ id: UUID, to text: String, in updated: inout PhoneSnapshot) {
        guard let index = updated.conversation.firstIndex(where: { $0.id == id }) else { return }
        let line = updated.conversation[index]
        updated.conversation[index] = ConversationLine(id: line.id, role: line.role, route: line.route, text: text)
    }

    private func storeTask(_ task: MacTask, in updated: inout PhoneSnapshot) {
        updated.tasks.removeAll { $0.id == task.id }
        updated.tasks.insert(task, at: 0)
        updated.tasks = Array(updated.tasks.prefix(150))
    }

    private func publish(_ updated: PhoneSnapshot) {
        snapshot = updated
        preferences = updated.learned ?? PreferenceProfile()
        conversation = updated.conversation
        pending = updated.pending
        tasks = updated.tasks
    }

    private func persistVisibleState() {
        do {
            try SnapshotStore.save(snapshot)
        } catch {
            notice = "手机存储暂时不可用，有些更新尚未保存。"
        }
    }
}
