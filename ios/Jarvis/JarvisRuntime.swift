import Combine
import Foundation
#if os(iOS)
import UIKit
#endif

@MainActor
final class JarvisRuntime: ObservableObject {
    static let shared = JarvisRuntime()
    let state = JarvisState()
    let voice = RealtimeVoiceSession()
    var reminders: ReminderStore { state.phoneTools.reminders }
    @Published var pendingReminder: ReminderDraft?
    @Published private(set) var startingVoice = false
    private var voiceStartID: UUID?
    private var voiceStart: Task<Void, Never>?
    private var observation: AnyCancellable?
    private let approvals = ButlerApproval()
    private var voicePairing: PhonePairing?
    private var receipts: [UUID:(ticket:UUID,expires:Date,session:UUID)] = [:]
    private var lastWakeAt: TimeInterval = 0

    private let openCommunication: (URL) async -> Bool

    init(openCommunication: @escaping (URL) async -> Bool = { await UIApplication.shared.open($0) }) {
        self.openCommunication = openCommunication
        voice.hasPendingCommunication = { [weak self] session in
            guard let self, self.state.pairing == self.voicePairing else { return false }
            return self.approvals.hasCommunication(session:session)
        }
        voice.claimCommunicationReply = { [weak self] turn in
            guard let self, self.state.pairing == self.voicePairing else { return nil }
            if let decision = self.approvals.communicationReply(to:turn) {
                return {
                    guard self.state.pairing == self.voicePairing else { return "连接已变更，操作已取消。" }
                    switch decision {
                    case .say(let message): return message
                    case .execute(let proposal):
                        do { return try await self.handoff(proposal, turn:turn) }
                        catch { return error.localizedDescription }
                    }
                }
            }
            // A complete direct request can be prepared even when the model only says it will look up the contact.
            guard let request = PhoneCommand.directSpokenCommunication(turn.text) else { return nil }
            return {
                do { return try await self.prepareCommunication(request,turn:turn) }
                catch { return error.localizedDescription }
            }
        }
        voice.preferenceContext = { [weak self] in self?.state.preferenceContext ?? "" }
        voice.onLocalWake = { [weak self] command in self?.requestVoice(source: "local", initialText: command) }
        observation = voice.$state.sink { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                let next = self.voice.state
                if case .failed(let message) = next { self.state.notice = message }
                if next == .idle, let message = self.voice.endNotice { self.state.notice = message }
                await JarvisVoiceActivity.shared.update(next)
            }
        }
    }

    func requestVoice(source: String, initialText: String = "") {
        guard ProcessInfo.processInfo.systemUptime - lastWakeAt > 1.2 else { return }
        lastWakeAt = ProcessInfo.processInfo.systemUptime
        if voice.hasActiveSession { voice.requestAttention(); return }
        guard !startingVoice else { return }
        voiceStart = Task { [weak self] in
            do { try await self?.beginVoice(source: source, initialText: initialText) }
            catch { self?.state.notice = error.localizedDescription }
        }
    }

    func beginVoice(source: String, requireActivity: Bool = false, initialText: String = "") async throws {
        guard !startingVoice else { return }
        if voice.hasActiveSession { voice.requestAttention(); return }
        state.restore()
        voice.noteWake(source: source)
        guard let pairing = state.pairing, state.connection != .revoked else { throw PhoneRelayError.notPaired }
        voicePairing = pairing
        let id = UUID(); voiceStartID = id; startingVoice = true
        defer { if voiceStartID == id { startingVoice = false; voiceStartID = nil; voiceStart = nil } }
        try JarvisVoiceActivity.shared.ensure(required: requireActivity)
        state.notice = nil
        await voice.start(relayURL: pairing.origin, deviceToken: pairing.token, mode: state.mode.rawValue,
            history: state.dialogHistory(limit: 6), historyProvider: { [weak self] in self?.state.dialogHistory(limit: 6) ?? [] },
            initialUserText: initialText,
            onTranscript: { [weak self] isUser, text in
                guard let self, self.state.pairing == pairing else { return }
                self.recordVoiceTranscript(isUser, text)
            }, onTool: { [weak self] name, args in
                guard let self, self.state.pairing == pairing else { throw PhoneRelayError.notPaired }
                return try await self.handleTool(name, args)
            })
        if case .failed(let message) = voice.state { throw Notice(message) }
    }

    func recordVoiceTranscript(_ isUser: Bool, _ text: String) {
        if isUser, let turn = voice.actualSpokenTurn { approvals.observeUser(turn) }
        if !isUser, let session = voice.approvalSession { approvals.heardReadback(text,session:session) }
        state.appendVoice(isUser:isUser,text:text)
    }

    func armStandby() async {
        state.restore()
        guard state.pairing != nil, state.connection != .revoked, voice.standbyEnabled, !voice.hasActiveSession, !startingVoice else { return }
        await voice.armStandby()
        if voice.state == .standby { try? JarvisVoiceActivity.shared.ensure(required: false) }
        await JarvisVoiceActivity.shared.update(voice.state)
    }

    func finishConversation() {
        voiceStart?.cancel(); voiceStart = nil; voiceStartID = nil; startingVoice = false
        voice.finishConversation()
    }

    func stopListening() {
        voice.standbyEnabled = false
        voiceStart?.cancel(); voiceStart = nil; voiceStartID = nil; startingVoice = false
        voice.stop()
        Task { await JarvisVoiceActivity.shared.update(self.voice.state) }
    }


    private func actualTurn() throws -> LiveUserTurn {
        guard let turn = voice.actualToolTurn else { throw Notice("没有取得当前用户这一轮的完整原话，请重说一次。") }
        return turn
    }

    private func voiceService(_ args: [String:String]) async throws -> String {
        let kind = args["service"] ?? ""
        let tools = state.phoneTools
        guard !AppLibrary.services.contains(kind) else {throw Notice("手机应用操作请使用 app_service。")}
        let request = PhoneCommand(service:kind,args:args)
        if kind == "scene" {
            let item = try tools.pocket.scene(args["query"] ?? "", input:args["input"] ?? "")
            return try approvals.prepare(.init(kind:.scene,title:item.readback,scene:item),turn:actualTurn())
        }
        if kind == "expense" || kind == "receipt_expense" {
            let item = try tools.pocket.preparedExpense(args,receipt:kind == "receipt_expense")
            return try approvals.prepare(.init(kind:.expense,title:item.label,expense:item),turn:actualTurn())
        }
        if kind == "handover" { return try await state.butlerHandover() }
        if kind == "watch_conflicts" || kind == "stop_conflict_watch" {
            let title = kind == "watch_conflicts" ? "开启日程冲突提醒" : "关闭日程冲突提醒"
            return try approvals.prepare(.init(kind:.watch,title:title),turn:actualTurn())
        }
        if kind == "focus" {
            let original = try actualTurn()
            return try await tools.plan(request) { draft in
                let turn = try self.actualTurn()
                guard turn.session == original.session && turn.index == original.index else { throw Notice("请求已变更，请重新安排。") }
                return try self.approvals.prepare(.init(kind:.event,title:draft.title,start:draft.start,end:draft.end,needsFreeSlot:true),turn:turn)
            }
        }
        guard ["sms","email","event","call"].contains(kind) else { return try await tools.execute(request) }
        let original = try actualTurn()
        let title = (args["title"] ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
        let body = (args["body"] ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
        if kind == "event" {
            guard !title.isEmpty, let start = jarvisDate(args["start"]) else { throw Notice("请先确定日程标题和开始时间。") }
            let end = jarvisDate(args["end"]) ?? start.addingTimeInterval(3600)
            guard start > Date.now, end > start, args["end"] == nil || jarvisDate(args["end"]) != nil else { throw Notice("请提供未来且有效的起止时间。") }
            return try approvals.prepare(.init(kind:.event,title:title,body:body,start:start,end:end),turn:original)
        }
        return try await prepareCommunication(request,turn:original)
    }

    private func prepareCommunication(_ request: PhoneCommand, turn: LiveUserTurn) async throws -> String {
        let args = request.args
        let kind = request.service
        let (address,name) = try await SpokenAddress.resolve(args["to"] ?? "",email:kind == "email")
        guard state.pairing == voicePairing, let current = voice.actualSpokenTurn,
              current.session == turn.session, current.index == turn.index else { throw Notice("请求已变更。") }
        if kind == "call" {
            return try approvals.prepare(.init(kind:.call,to:address,contact:name),turn:turn)
        }
        let title = (args["title"] ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
        let body = (args["body"] ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
        guard !body.isEmpty, body.count <= 500, title.count <= 150 else { throw Notice("请提供 1–500 字通信正文，邮件标题最多 150 字。") }
        return try approvals.prepare(.init(kind:kind == "sms" ? .sms : .email,to:address,contact:name,
                                          title:kind == "email" ? (title.isEmpty ? "无主题" : title) : "",body:body),turn:turn)
    }

    private func confirmAction() async throws -> String {
        let turn = try actualTurn()
        guard let proposal = try approvals.decide(turn:turn) else { return "已取消。" }
        switch proposal.kind {
        case .scene:
            guard let item = proposal.scene, await UIApplication.shared.open(try state.phoneTools.pocket.sceneURL(item)) else { throw Notice("系统未接受场景运行请求，请检查绑定或解锁。") }
            return "已交给快捷指令「\(item.shortcut)」。设备动作结果以快捷指令返回为准。"
        case .cart:
            guard let cart=proposal.cart else {throw Notice("加购信息不完整。")}
            return try await state.phoneTools.apps.shop.add(cart)
        case .expense:
            guard let item=proposal.expense, try state.phoneTools.pocket.store.current().id == item.project.id else { throw Notice("档案已切换，请重新核对这笔费用。") }
            return try state.phoneTools.pocket.record(item)
        case .watch:
            return try await state.phoneTools.conflictWatch.set(proposal.title == "开启日程冲突提醒",store:state.phoneTools.store)
        case .reminder:
            try await reminders.save(.init(title:proposal.title,date:proposal.start))
            return "已保存提醒「\(proposal.title)」。"
        case .event:
            return try await state.phoneTools.commit(proposal)
        case .sms,.email,.call:
            return try await handoff(proposal,turn:turn)
        }
    }

    private func handoff(_ proposal: ButlerProposal, turn: LiveUserTurn) async throws -> String {
        let item = try CommunicationHandoff.issue(proposal)
        let receipt = UUID()
        let url = try CommunicationHandoff.url(item,receipt:receipt)
        receipts = receipts.filter { $0.value.expires > .now }
        receipts[receipt] = (item.ticket,Date().addingTimeInterval(150),turn.session)
        guard await openCommunication(url) else {
            receipts[receipt] = nil
            CommunicationHandoff.discard(item.ticket)
            throw Notice("系统未接受快捷指令请求。请解锁并检查是否已导入对应的 JARVIS 通信快捷指令。")
        }
        // A fast callback already recorded its own final result.
        guard receipts[receipt] != nil else { return "" }
        return "已交给系统快捷指令，正在等待系统回执。"
    }

    func receiveHandoff(_ url: URL) {
        let parts = url.path.split(separator:"/")
        guard url.scheme == "jarvis-assistant-voice", url.host == "receipt", parts.count == 2,
              let id = UUID(uuidString:String(parts[0])), ["success","error","cancel"].contains(String(parts[1])),
              let item = receipts.removeValue(forKey:id), item.expires > .now else { return }
        let claimed = CommunicationHandoff.wasClaimed(item.ticket)
        CommunicationHandoff.discard(item.ticket)
        let result: String
        switch parts[1] {
        case "success" where claimed: result = "系统通信快捷指令已执行完毕。实际状态请以「电话」「信息」或发件箱为准。"
        case "cancel": result = "系统通信快捷指令已取消。"
        default: result = "系统未确认执行成功。请检查快捷指令及通信记录后再决定是否重试。"
        }
        state.notice = result
        state.recordPhoneReceipt(result)
        if voice.approvalSession == item.session { voice.deliverSystemReceipt(result) }
    }

    func handleTool(_ name: String, _ args: [String: String]) async throws -> String {
        switch name {
        case "get_weather":
            return try await PhoneWeather.lookup(city: args["city"] ?? "")
        case "app_service":
            let name=args["service"] ?? ""
            guard AppLibrary.services.contains(name) else {throw Notice("未知手机应用操作。")}
            if name=="shop_cart" {
                let item=try state.phoneTools.apps.shop.choice(args["query"] ?? "")
                return try approvals.prepare(.init(kind:.cart,title:item.readback,cart:item),turn:actualTurn())
            }
            let original=PhoneCommand(service:name,args:args)
            return try await state.phoneTools.apps.execute(original)
        case "pocket_skill":
            guard PocketDesk.services.contains(args["service"] ?? "") else { throw Notice("未知随身技能。") }; return try await voiceService(args)
        case "iphone_service":
            return try await voiceService(args)
        case "confirm_iphone_action": return try await confirmAction()
        case "daily_service":
            return try await state.dailyService(args["service"] ?? "", query: args["query"] ?? "",
                                                resource: args["resource"], start: args["start"], end: args["end"])
        case "mac_lookup":
            let query = (args["query"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !query.isEmpty else { throw Notice("请说明要查询的内容。") }
            guard let relay = state.relay else { throw PhoneRelayError.notPaired }
            guard try await relay.status().macOnline else {
                return "Mac 当前离线。网页、天气、手机日历、已连接的手机收件箱和待办可改用 iphone_service。"
            }
            let submitted = try await state.submitLookup("只读查询，不修改、不发送、不删除任何内容。请查询以下用户明确要求的信息，简短返回实际结果与来源；联网信息必须使用搜索或网页工具，不得编造：\(query)")
            let deadline = ProcessInfo.processInfo.systemUptime + 40
            while !Task.isCancelled, ProcessInfo.processInfo.systemUptime < deadline {
                do {
                    let current = try await state.loadTask(id: submitted.id)
                    if !current.inProgress || current.status == "approval" {
                        return [current.statusTitle, current.summary, current.error,
                                current.status == "approval" ? "请在任务页查看预览并确认。" : nil]
                            .compactMap { $0 }.joined(separator: "。")
                    }
                }
                try await Task.sleep(for: .seconds(2))
                await state.refresh()
            }
            return "查询已提交，尚未完成。请在任务页查看结果；不要重复提交同一查询。"
        case "mac_submit":
            let id = try state.enqueue(args["instruction"] ?? "", includeUserMessage: false)
            Task { await state.flushPending() }
            return "已保存到手机队列，正在发往中转服务。请求编号 \(id.uuidString)。请在任务页查看接收和执行状态。"
        case "mac_status":
            guard let relay = state.relay else { throw PhoneRelayError.notPaired }
            let status = try await relay.status()
            if status.macOnline { return "Mac 在线。" }
            if let date = jarvisDate(status.lastSeenAt) {
                return "Mac 离线。上次在线时间为 \(date.formatted(date: .abbreviated, time: .shortened))。"
            }
            return "Mac 离线。"
        case "mac_task":
            guard let id = args["id"], !id.isEmpty else { throw Notice("请提供任务编号。") }
            let task = try await state.loadTask(id: id)
            let approval = task.status == "approval" ? "打开任务详情查看预览并确认。" : nil
            return [task.title, task.statusTitle, task.summary, task.progress?.message, task.error, approval]
                .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "。")
        case "remember":
            let key = (args["key"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let value = (args["value"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty else { throw Notice("告诉我需要记住什么。") }
            try await state.remember(key.isEmpty ? value : "\(key)：\(value)")
            return "已保存到记忆。"
        case "learn_preference":
            let learned=state.learnSpokenPreference(topic:args["topic"] ?? "",evidence:args["evidence"] ?? "",turn:try actualTurn())
            return learned ? "已在本机更新偏好，继续正常回应用户。" : "未保存偏好，继续正常对话。"
        case "forget_preference":
            let topic=args["topic"] ?? ""
            guard PreferenceProfile.topics.contains(topic),
                  let utterance=voice.actualToolTurn?.text,
                  utterance.contains(topic),utterance.contains("忘记") || utterance.contains("忘掉") else {throw Notice("请说忘记以及偏好名称。")}
            state.forgetPreference(topic);return "已移除这项学习到的偏好。"
        case "recall":
            let local=state.preferenceContext
            do {try await state.refreshMemory()} catch {
                if !local.isEmpty {return "本机学习的偏好：\n"+local+"\n共享记忆暂不可用。"};throw error
            }
            let query = (args["query"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let matches = query.isEmpty ? state.memory : state.memory.filter { $0.text.localizedCaseInsensitiveContains(query) }
            let learned=local.components(separatedBy:"\n").filter{!$0.isEmpty && (query.isEmpty || $0.localizedCaseInsensitiveContains(query))}
            let result=Array((learned+matches.map(\.text)).prefix(12))
            return result.isEmpty ? "没有找到匹配的记忆。" : result.joined(separator:"\n")
        case "set_reminder":
            let title = (args["title"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty else { throw Notice("请提供提醒内容。") }
            let dueAt = args["due_at"]
            let date = jarvisDate(dueAt)
            if dueAt != nil && date == nil { throw Notice("请确认提醒的日期、时间和时区。") }
            if let date, date <= .now { throw Notice("请提供未来的提醒时间。") }
            return try approvals.prepare(.init(kind:.reminder,title:title,start:date),turn:actualTurn())
        default:
            throw Notice("这项语音操作暂不可用。")
        }
    }
}
