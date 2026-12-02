import SwiftUI
import AppIntents
import EventKit
import QuickLook
#if os(iOS)
import UIKit
#endif

struct ConnectionPanel: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var state: JarvisState
    @ObservedObject var voice: RealtimeVoiceSession
    var enableNotifications: (() async throws -> Void)?

    @State private var origin = (Bundle.main.object(forInfoDictionaryKey: "JarvisRelayOrigin") as? String) ?? ""
    @State private var code = ""
    @State private var name = "iPhone"
    @State private var error: String?
    @State private var notificationState: String?
    @State private var confirmDisconnect = false

    var body: some View {
        NavigationStack {
            Form {
                if let pairing = state.pairing {
                    Section("已配对的 iPhone") {
                        LabeledContent("设备名", value: pairing.device.name)
                        LabeledContent("连接状态", value: state.connection.title)
                        if case .offline(let lastSeen) = state.connection, let lastSeen {
                            LabeledContent("上次在线", value: lastSeen.formatted(date: .abbreviated, time: .shortened))
                        }
                        Text(pairing.origin.absoluteString)
                            .font(.footnote)
                            .textSelection(.enabled)
                        Button("检查连接", systemImage: "arrow.clockwise") {
                            Task { await state.refresh() }
                        }
                    }
                    if let enableNotifications {
                        Section("任务通知") {
                            Button("启用任务通知", systemImage: "bell") {
                                Task {
                                    do {
                                        try await enableNotifications()
                                        notificationState = "已开启系统通知权限。"
                                    } catch { self.error = error.localizedDescription }
                                }
                            }
                            if let notificationState { Text(notificationState).foregroundStyle(.secondary) }
                        }
                    } else {
                        Section("任务通知") {
                            Label("系统推送尚未启用", systemImage: "bell.slash")
                            Text("你仍可在任务页查看进度和结果。启用系统推送后，关闭应用也能收到任务提醒。")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                    Section("语音与锁屏") {
                        Toggle("本机持续等待 Hi Jarvis", isOn: $voice.standbyEnabled)
                            .onChange(of: voice.standbyEnabled) { _, enabled in
                                if enabled { Task { await JarvisRuntime.shared.armStandby() } }
                            }
                        Text("开启后，挂断会关闭云端通话，并继续在本机检测唤醒词。锁屏可看实时活动、随时关闭麦克风；持续待命会增加耗电。")
                            .font(.footnote).foregroundStyle(.secondary)
                        if let issue = voice.standbyIssue { Text(issue).font(.footnote).foregroundStyle(JarvisPalette.amber) }
                        Button("关闭麦克风与待命", systemImage: "mic.slash") { JarvisRuntime.shared.stopListening() }

                        Label("已接通后可锁屏继续交谈", systemImage: "lock.open")
                        Text("说「挂了」或「结束会话」会关闭云端实时语音，电脑任务继续。本机待命开启时，保留麦克风以离线等待再次唤醒；关闭麦克风按钮可彻底停止。")
                            .font(.footnote).foregroundStyle(.secondary)
                        Text("将「JARVIS 原生语音唤醒」添加到快捷指令，可通过系统音频入口继续语音。选择「JARVIS 锁屏问一句」可与 Siri 单轮对话。")
                            .font(.footnote).foregroundStyle(.secondary)
                        Text("强制退出、手机重启后尚未首次解锁、系统禁止后台启动麦克风时，不能保证免解锁唤起。")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    Section {
                        Button("取消手机配对", role: .destructive) { confirmDisconnect = true }
                    }
                } else if state.pairedRestorationFailed {
                    Section("恢复连接") {
                        Text("解锁手机，再从钥匙串重新读取配对。").foregroundStyle(.secondary)
                        Button("重新读取配对") { state.restore() }
                    }
                } else {
                    Section {
                        TextField("中转服务地址", text: $origin)
                            .relayAddressInput()
                        SecureField("八位配对码", text: $code)
                            .pairingCodeInput()
                        TextField("手机名称", text: $name)
                    } header: {
                        Text("连接贾维斯")
                    } footer: {
                        Text("在自己的中继启动后，打开 Mac 端的手机连接设置，填入同一服务，生成一次性配对码。也可以关闭此页，先试用本机日历、文件和行动台。")
                    }
                    Section {
                        Button {
                            Task {
                                do {
                                    try await state.pair(origin: origin, code: code, name: name)
                                    code = ""
                                    dismiss()
                                } catch {
                                    self.error = error.localizedDescription
                                }
                            }
                        } label: {
                            HStack {
                                Text("配对 iPhone")
                                Spacer()
                                if state.pairingBusy { ProgressView() }
                            }
                        }
                        .disabled(state.pairingBusy || origin.isEmpty || code.isEmpty)
                    }
                }
                Section("查询与电脑能力") {
                    Label("天气可由手机直接联网查询", systemImage: "cloud.sun")
                    Text("告诉我城市和时段，例如「北京今晚会下雨吗」。查电脑日历、备忘录和邮件及执行任务时，需要 Mac 在线。")
                        .font(.footnote).foregroundStyle(.secondary)
                    Link("天气数据：Open-Meteo", destination: URL(string: "https://open-meteo.com/")!)
                        .font(.footnote)
                }
                Section("Hi Jarvis 唤醒") {
                    LabeledContent("自定短语", value: "Hi Jarvis")
                    DisclosureGroup("设置语音唤醒") {
                        Text("1. 在快捷指令中找到「JARVIS 开始语音」，添加为快捷指令；也可以导入提供的 Hi Jarvis 快捷指令。")
                        Text("2. 打开 iPhone 设置 → 辅助功能 → 人声快捷指令，选择这个快捷指令。")
                        Text("3. 把短语设为 Hi Jarvis，按系统提示录入你的声音。")
                        Text("完成后由 iPhone 识别短语，再打开贾维斯开始对话。锁屏时可能需要先解锁。")
                            .foregroundStyle(.secondary)
                    }
                    #if os(iOS)
                    ShortcutsLink()
                        .shortcutsLinkStyle(.darkOutline)
                    #endif
                    Text("若系统暂未显示该动作，可添加「URL」和「打开 URL」两个操作，地址填写 jarvis-assistant-voice://start，然后保存为 Hi Jarvis。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Section("锁屏与耳机") {
                    DisclosureGroup("后台对话与音频中断") {
                        Text("先开始语音，再锁屏或切到其他应用。对话结束后会释放麦克风。")
                        Text("通话中可以使用蓝牙耳机。电话、Siri 或其他应用占用麦克风时，对话可能暂停；回到贾维斯可重新开始。")
                            .foregroundStyle(.secondary)
                    }
                }
                if let error { PanelError(message: error) }
            }
            .navigationTitle("设备连接")
            .toolbar { ClosePanel() }
            .confirmationDialog("取消手机配对？", isPresented: $confirmDisconnect, titleVisibility: .visible) {
                Button("取消配对", role: .destructive) {
                    do {
                        try state.disconnect()
                        dismiss()
                    } catch {
                        self.error = error.localizedDescription
                    }
                }
            } message: {
                Text("手机上的聊天记录和待发送任务会清除。你可以在 Mac 的连接管理中撤销这部手机的授权。")
            }
        }
    }
}

struct TasksPanel: View {
    @ObservedObject var state: JarvisState
    let taskID: String?

    var body: some View {
        NavigationStack {
            if let taskID {
                TaskDetail(state: state, id: taskID)
                    .toolbar { ClosePanel() }
            } else {
                List {
                    if state.pairing == nil {
                        ContentUnavailableView("配对后查看 Mac 任务", systemImage: "desktopcomputer")
                    } else if state.pending.isEmpty && state.tasks.isEmpty {
                        ContentUnavailableView("暂无 Mac 任务", systemImage: "tray",
                                               description: Text("在输入框选择「Mac 任务」，或在语音中让贾维斯交给 Mac 执行。"))
                    }
                    if !state.pending.isEmpty {
                        Section("手机发送队列") {
                            ForEach(state.pending) { pending in
                                PendingTaskRow(state: state, pending: pending)
                            }
                        }
                    }
                    let waiting = state.tasks.filter { $0.status == "approval" }
                    if !waiting.isEmpty {
                        Section("待确认") { rows(waiting) }
                    }
                    let other = state.tasks.filter { $0.status != "approval" }
                    if !other.isEmpty {
                        Section("任务记录") { rows(other) }
                    }
                }
                .navigationTitle("Mac 任务")
                .navigationDestination(for: String.self) { id in TaskDetail(state: state, id: id) }
                .toolbar { ClosePanel() }
                .refreshable { await state.refresh() }
                .task { await state.refresh() }
            }
        }
    }

    private func rows(_ values: [MacTask]) -> some View {
        ForEach(values) { task in
            NavigationLink(value: task.id) {
                VStack(alignment: .leading, spacing: 5) {
                    Text(task.title).font(.body.weight(.medium))
                    Label(task.statusTitle, systemImage: taskSymbol(task.status))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(taskTint(task.status))
                    if let message = task.progress?.message, task.inProgress {
                        Text(message).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
                .padding(.vertical, 6)
            }
        }
    }
}

private struct PendingTaskRow: View {
    @ObservedObject var state: JarvisState
    let pending: PendingMacTask
    @State private var confirmDiscard = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(pending.instruction).font(.body.weight(.medium))
            let submitting = state.submittingID == pending.id
            Label(submitting ? "正在发送" : pending.needsAttention ? "需要处理" : "等待发送",
                  systemImage: pending.needsAttention ? "exclamationmark.circle" : "clock")
                .font(.caption.weight(.semibold))
                .foregroundStyle(JarvisPalette.amber)
            if let error = pending.lastError {
                Text(error).font(.footnote).foregroundStyle(.secondary)
            }
            if !submitting {
                HStack(spacing: 18) {
                    Button("重试") { Task { await state.retryPending(pending.id) } }
                    Button("移除", role: .destructive) { confirmDiscard = true }
                }
                .buttonStyle(.borderless)
            }
        }
        .padding(.vertical, 4)
        .confirmationDialog("移出手机发送队列？", isPresented: $confirmDiscard, titleVisibility: .visible) {
            Button("移除任务", role: .destructive) { state.discardPending(pending.id) }
        } message: {
            Text("如果中转服务已经接收这项任务，Mac 仍可能执行。")
        }
    }
}

private struct TaskDetail: View {
    @ObservedObject var state: JarvisState
    let id: String
    @State private var error: String?
    @State private var loaded = false
    @State private var artifacts: [TaskArtifact] = []
    @State private var files: [String: URL] = [:]
    @State private var downloadID: String?
    @State private var preview: URL?

    private var task: MacTask? { state.tasks.first { $0.id == id } }

    var body: some View {
        Form {
            if let task {
                Section {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(task.title).font(.title2.weight(.semibold))
                        Label(task.statusTitle, systemImage: taskSymbol(task.status))
                            .foregroundStyle(taskTint(task.status))
                        if let updated = jarvisDate(task.updatedAt) {
                            Text(updated.formatted(date: .abbreviated, time: .shortened))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 5)
                }
                if let progress = task.progress, progress.message != nil || progress.percent != nil, task.inProgress {
                    Section("执行进度") {
                        if let percent = progress.percent {
                            ProgressView(value: min(100, max(0, percent)), total: 100)
                                .accessibilityLabel("任务进度")
                        }
                        if let message = progress.message { Text(message) }
                    }
                }
                if let approval = task.approval, task.status == "approval" {
                    Section("需要你确认") {
                        Text(approval.title).font(.headline)
                        Text(approval.description)
                        if let preview = approval.preview, !preview.isEmpty {
                            VStack(alignment: .leading, spacing: 7) {
                                Text("执行预览").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                                Text(preview)
                                    .font(.footnote)
                                    .textSelection(.enabled)
                            }
                        }
                        Button(approval.confirmLabel?.isEmpty == false ? (approval.confirmLabel ?? "确认") : "确认执行") {
                            decide(task, approval, allowed: true)
                        }
                        .disabled(state.decisionTaskID != nil)
                        Button("拒绝请求", role: .destructive) { decide(task, approval, allowed: false) }
                            .disabled(state.decisionTaskID != nil)
                        if state.decisionTaskID == task.id { ProgressView("正在提交") }
                    }
                }
                if let summary = task.summary, !summary.isEmpty {
                    Section("任务结果") { Text(summary).textSelection(.enabled) }
                }
                if !artifacts.isEmpty {
                    Section("生成的文件") {
                        ForEach(artifacts) { artifact in
                            VStack(alignment: .leading, spacing: 10) {
                                Label(artifact.filename, systemImage: "doc")
                                    .font(.body.weight(.medium))
                                Text(ByteCountFormatter.string(fromByteCount: artifact.size, countStyle: .file))
                                    .font(.caption).foregroundStyle(.secondary)
                                if let file = files[artifact.id] {
                                    HStack(spacing: 20) {
                                        Button("预览", systemImage: "eye") { preview = file }
                                        ShareLink(item: file) {
                                            Label("保存或分享", systemImage: "square.and.arrow.up")
                                        }
                                    }
                                    .buttonStyle(.borderless)
                                } else {
                                    Button {
                                        download(artifact)
                                    } label: {
                                        HStack {
                                            Label("下载文件", systemImage: "arrow.down.circle")
                                            if downloadID == artifact.id { ProgressView() }
                                        }
                                    }
                                    .buttonStyle(.borderless)
                                    .disabled(downloadID != nil)
                                }
                            }
                            .padding(.vertical, 5)
                        }
                    }
                }
                if let issue = task.error, !issue.isEmpty { PanelError(message: issue) }
            } else if !loaded {
                ProgressView("正在读取任务")
            } else if error == nil {
                ContentUnavailableView("找不到该任务", systemImage: "tray")
            }
            if let error { PanelError(message: error) }
        }
        .navigationTitle("任务详情")
        .refreshable { await reload() }
        .task(id: id) { await reload() }
        .task(id: task?.status) { await loadArtifacts() }
        .quickLookPreview($preview)
    }

    private func reload() async {
        defer { loaded = true }
        do {
            _ = try await state.loadTask(id: id)
            error = nil
            await loadArtifacts()
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
        } catch {}
    }

    private func decide(_ task: MacTask, _ approval: MacTask.Approval, allowed: Bool) {
        Task {
            do {
                try await state.decide(task: task, approval: approval, allowed: allowed)
                error = nil
            } catch { self.error = error.localizedDescription }
        }
    }

    private func loadArtifacts() async {
        guard let task, !task.inProgress, let relay = state.relay else { return }
        do { artifacts = try await relay.artifacts(taskID: id) }
        catch where !Task.isCancelled { self.error = error.localizedDescription }
        catch {}
    }

    private func download(_ artifact: TaskArtifact) {
        guard let relay = state.relay, downloadID == nil else { return }
        Task {
            downloadID = artifact.id
            defer { downloadID = nil }
            do {
                let url = try await relay.download(taskID: id, artifact: artifact)
                files[artifact.id] = url
                preview = url
                error = nil
            } catch { self.error = error.localizedDescription }
        }
    }
}

struct MemoryPanel: View {
    @ObservedObject var state: JarvisState
    @State private var input = ""
    @State private var error: String?
    @State private var busy = false
    @State private var selected: MemoryItem?

    var body: some View {
        NavigationStack {
            Form {
                if state.pairing == nil {
                    ContentUnavailableView("配对后使用记忆", systemImage: "book.closed")
                } else {
                    Section("从交谈中学到") {
                        Toggle("从日常对话学习偏好", isOn: Binding(get:{state.preferences.enabled},set:state.setLearning))
                        ForEach(state.preferences.entries) { item in
                            VStack(alignment:.leading,spacing:6) {
                                HStack {
                                    Text(item.topic).font(.caption.weight(.semibold))
                                    Spacer()
                                    Button("忘记", role:.destructive) { state.forgetPreference(item.topic) }.buttonStyle(.borderless)
                                }
                                Text(item.evidence)
                                Text(item.updated,style:.date).font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                        if state.preferences.entries.isEmpty {
                            Text("当你聊起平常的习惯，这里会显示你的原话。").font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                    Section {
                        TextField("添加一条偏好或长期信息", text: $input, axis: .vertical)
                            .lineLimit(2...5)
                        Button("保存记忆", systemImage: "bookmark") {
                            Task {
                                busy = true
                                defer { busy = false }
                                do {
                                    try await state.remember(input)
                                    input = ""
                                    error = nil
                                } catch { self.error = error.localizedDescription }
                            }
                        }
                        .disabled(busy || input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    } footer: {
                        Text("贾维斯可以在之后的对话中参考这些信息。")
                    }
                    Section("已保存") {
                        if state.memory.isEmpty { Text("暂无记忆").foregroundStyle(.secondary) }
                        ForEach(state.memory) { item in
                            HStack(alignment: .top, spacing: 12) {
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(item.text).textSelection(.enabled)
                                    if let createdAt = jarvisDate(item.createdAt) {
                                        Text(createdAt.formatted(date: .abbreviated, time: .omitted))
                                            .font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                Button {
                                    selected = item
                                } label: {
                                    Image(systemName: "trash")
                                }
                                .buttonStyle(.borderless)
                                .accessibilityLabel("删除这条记忆")
                            }
                            .padding(.vertical, 4)
                        }
                    }
                    if let error { PanelError(message: error) }
                }
            }
            .navigationTitle("记忆")
            .toolbar { ClosePanel() }
            .task { await load() }
            .refreshable { await load() }
            .confirmationDialog("删除这条记忆？", isPresented: Binding(
                get: { selected != nil }, set: { if !$0 { selected = nil } }
            ), titleVisibility: .visible, presenting: selected) { item in
                Button("删除记忆", role: .destructive) {
                    Task {
                        do { try await state.forget(item.id) }
                        catch { self.error = error.localizedDescription }
                    }
                }
            }
        }
    }

    private func load() async {
        guard state.pairing != nil else { return }
        do {
            try await state.refreshMemory()
            error = nil
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
        } catch {}
    }
}

struct RemindersPanel: View {
    @ObservedObject var store: ReminderStore
    var suggested: ReminderDraft?
    var onSave: (String) -> Void

    @State private var editing: ReminderDraft?
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                if store.access == .fullAccess {
                    Section("待办") {
                        if store.reminders.isEmpty {
                            Text("暂无待办提醒").foregroundStyle(.secondary)
                        }
                        ForEach(store.reminders) { reminder in
                            HStack(spacing: 13) {
                                Button {
                                    Task {
                                        do { try await store.complete(reminder.id) }
                                        catch { self.error = error.localizedDescription }
                                    }
                                } label: {
                                    Image(systemName: "circle").font(.title3)
                                }
                                .buttonStyle(.borderless)
                                .accessibilityLabel("完成\(reminder.title)")
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(reminder.title)
                                    if let due = reminder.due {
                                        Text(due.formatted(date: .abbreviated, time: .shortened))
                                            .foregroundStyle(.secondary).font(.caption)
                                    }
                                }
                            }
                        }
                    }
                } else {
                    Section {
                        Button("允许访问提醒事项", systemImage: "checklist") {
                            Task {
                                busy = true
                                defer { busy = false }
                                do {
                                    try await store.requestAccess()
                                    await store.refresh()
                                    error = nil
                                } catch { self.error = error.localizedDescription }
                            }
                        }
                        .disabled(busy)
                        #if os(iOS)
                        if store.access == .denied, let settings = URL(string: UIApplication.openSettingsURLString) {
                            Link("打开系统设置", destination: settings)
                        }
                        #endif
                    } footer: {
                        Text("通过 iPhone 的「提醒事项」保存和管理待办。")
                    }
                }
                Section {
                    Button("新建提醒", systemImage: "plus") { editing = ReminderDraft() }
                }
                if let error { PanelError(message: error) }
            }
            .navigationTitle("提醒事项")
            .toolbar { ClosePanel() }
            .task(id: suggested?.id) {
                if let suggested { editing = suggested }
                await store.refresh()
            }
            .refreshable { await store.refresh() }
            .sheet(item: $editing) { draft in
                ReminderEditor(store: store, draft: draft, onSave: onSave)
            }
        }
    }
}

private struct ReminderEditor: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var store: ReminderStore
    @State var draft: ReminderDraft
    var onSave: (String) -> Void

    @State private var saving = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                TextField("提醒内容", text: $draft.title)
                Toggle("选择日期和时间", isOn: Binding(get: { draft.date != nil }, set: { value in
                    draft.date = value ? Date().addingTimeInterval(3_600) : nil
                }))
                if draft.date != nil {
                    DatePicker("日期和时间", selection: Binding(
                        get: { draft.date ?? Date() },
                        set: { draft.date = $0 }
                    ), displayedComponents: [.date, .hourAndMinute])
                }
                if let error { PanelError(message: error) }
            }
            .navigationTitle("新建提醒")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        Task {
                            saving = true
                            defer { saving = false }
                            do {
                                try await store.save(draft)
                                onSave(draft.title)
                                dismiss()
                            } catch { self.error = error.localizedDescription }
                        }
                    }
                    .disabled(saving || draft.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}

private struct PanelError: View {
    let message: String
    var body: some View {
        Label(message, systemImage: "exclamationmark.circle")
            .font(.footnote).foregroundStyle(JarvisPalette.amber)
    }
}

private struct ClosePanel: ToolbarContent {
    @Environment(\.dismiss) private var dismiss
    var body: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button("关闭") { dismiss() }
        }
    }
}

private func taskSymbol(_ status: String) -> String {
    switch status {
    case "approval": "exclamationmark.shield"
    case "succeeded": "checkmark.circle"
    case "running": "gearshape"
    case "failed", "cancelled", "blocked", "interrupted": "exclamationmark.circle"
    default: "clock"
    }
}

private func taskTint(_ status: String) -> Color {
    switch status {
    case "succeeded", "running": JarvisPalette.aqua
    case "approval", "failed", "cancelled", "blocked", "interrupted": JarvisPalette.amber
    default: JarvisPalette.muted
    }
}

private extension View {
    @ViewBuilder func relayAddressInput() -> some View {
        #if os(iOS)
        self.keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
        #else
        self
        #endif
    }

    @ViewBuilder func pairingCodeInput() -> some View {
        #if os(iOS)
        self.keyboardType(.numberPad).textContentType(.oneTimeCode)
        #else
        self
        #endif
    }
}


struct DailyServicesPanel: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var state: JarvisState
    @ObservedObject var tools: PhoneDailyTools
    @State private var planDay = Date()
    @State private var topic = ""
    @State private var city = ""
    @State private var query = ""
    @State private var instruction = ""
    @State private var result: String?
    @State private var error: String?
    @State private var working: String?

    var body: some View {
        NavigationStack {
            Form {
                if let draft = tools.pending {
                    PhoneDraftReview(tools:tools,draft:draft) { message in result = message; state.notice = message }.id(draft.id)
                }
                Section("让管家统筹") {
                    DatePicker("日期",selection:$planDay,displayedComponents:.date)
                    TextField("会议关键词（可选）",text:$topic)
                    Button("准备会议资料",systemImage:"person.2") {
                        run("汇总会前资料") { try await tools.plan(.init(service:"meeting",args:["start":planDay.ISO8601Format(),"query":topic])) }
                    }
                    Button("检查冲突和空档",systemImage:"calendar.badge.clock") {
                        run("统筹日程") { try await tools.plan(.init(service:"agenda",args:["start":planDay.ISO8601Format()])) }
                    }
                    Button("找 30 分钟专注时间",systemImage:"timer") {
                        run("查找空档") { try await tools.plan(.init(service:"focus",args:["start":planDay.ISO8601Format(),"minutes":"30"])) }
                    }
                    Button(tools.conflictWatch.enabled ? "关闭冲突提醒" : "提前 15 分钟提醒冲突",systemImage:"bell") {
                        run("更新冲突提醒") { try await tools.conflictWatch.set(!tools.conflictWatch.enabled,store:tools.store) }
                    }
                    Button("汇总交接简报",systemImage:"list.bullet.clipboard") { run("汇总交接") { try await state.butlerHandover() } }
                    NavigationLink("回顾管家报告") { ButlerReportArchive(tools:tools) }
                }.disabled(working != nil)
                Section("在 iPhone 上处理") {
                    Button("今日简报",systemImage:"sun.horizon") {
                        run("整理简报") { try await tools.execute(.init(service:"briefing")) }
                    }.disabled(working != nil)
                    NavigationLink("查看和编辑手机日程") { PhoneCalendarList(tools:tools) }
                    Button("新建日程",systemImage:"calendar.badge.plus") { prepare(.event) }
                    Button("查看手机待办",systemImage:"checklist") {
                        run("读取待办") { try await tools.execute(.init(service:"reminders")) }
                    }
                    Button("拨打电话",systemImage:"phone") { prepare(.call) }
                    Button("写短信或 iMessage",systemImage:"message") { prepare(.sms) }
                    Button("写邮件",systemImage:"envelope") { prepare(.email) }
                    NavigationLink("收到的信息") { ReceivedMessagesView() }
                    NavigationLink("连接手机收件箱") { PhoneInboxSettings() }
                    Button("查看最近来信",systemImage:"tray") {
                        run("查询收件箱") { try await tools.execute(.init(service:"inbox")) }
                    }
                }
                Section {
                    Label(state.connection.title, systemImage: "desktopcomputer")
                    Text("以下电脑服务使用已配对 Mac 的应用与账号。")
                        .font(.footnote).foregroundStyle(.secondary)
                    action("检查服务连接", symbol: "checkmark.shield", service: "permissions")
                }
                Section("天气") {
                    TextField("城市，如上海、巴黎", text: $city)
                    Button("查询天气", systemImage: "cloud.sun") {
                        run("查询天气") { try await PhoneWeather.lookup(city: city) }
                    }.disabled(working != nil || city.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                Section("Mac 上的资料") {
                    Button("查看电脑日程", systemImage: "calendar") {
                        let start = Calendar.current.startOfDay(for: .now)
                        let end = Calendar.current.date(byAdding: .day, value: 1, to: start)!
                        run("读取日程") { try await state.dailyService("calendar", start: start.ISO8601Format(), end: end.ISO8601Format()) }
                    }.disabled(working != nil)
                    action("电脑上的待办", symbol: "checklist", service: "reminders")
                    action("电脑最近七天邮件", symbol: "envelope", service: "mail")
                    action("电脑实时状态", symbol: "desktopcomputer", service: "system")
                }
                Section("查询资料") {
                    TextField("关键词", text: $query)
                    action("搜索备忘录标题", symbol: "note.text", service: "notes", query: query)
                    Button("手机搜索网页",systemImage:"globe") {
                        run("搜索网页") { try await tools.execute(.init(service:"web",args:["query":query])) }
                    }.disabled(working != nil || query.isEmpty)
                }
                Section {
                    ForEach([("calendar", "日历"), ("reminders", "提醒事项"), ("notes", "备忘录"), ("mail", "邮件")], id: \.0) { resource, title in
                        Button("连接\(title)", systemImage: "link") {
                            run("正在连接\(title)，请留意 Mac 上的系统提示") { try await state.dailyService("connect", resource: resource) }
                        }.disabled(working != nil)
                    }
                } header: { Text("连接 Mac 服务") }
                footer: { Text("仅请求你点击的服务。Apple Mail 需先配置邮箱；支持其已添加的 iCloud、Gmail、Outlook 等账号。首次系统授权需要在 Mac 上确认。") }
                Section {
                    TextField("例如：在桌面生成一份本周计划 Word，或找一下下载文件夹的报告", text: $instruction, axis: .vertical)
                        .lineLimit(3...6)
                    Button("交给电脑执行", systemImage: "paperplane") {
                        run("提交电脑任务") {
                            try state.enqueue(instruction, includeUserMessage: true)
                            await state.flushPending()
                            return "已保存任务，请在任务页查看执行、确认和文件下载。"
                        }
                    }.disabled(working != nil || instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                } header: { Text("文件与电脑操作") }
                footer: { Text("支持文件检索与创作、Word / PPT / Excel、联网资料和应用操作。发送邮件等重要操作会提供确认预览。") }
                if let working {
                    Section { HStack { ProgressView(); Text(working) } }
                }
                if let error {
                    Section("需要处理") { Text(error).foregroundStyle(JarvisPalette.amber).textSelection(.enabled) }
                }
                if let result {
                    Section("实际结果") { Text(result).textSelection(.enabled) }
                }
            }
            .navigationTitle("日常服务")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
        }
    }

    private func prepare(_ kind: PhoneDraft.Kind) {
        do { _ = try tools.stage(PhoneDraft(kind:kind)); error = nil } catch { self.error = error.localizedDescription }
    }

    private func action(_ title: String, symbol: String, service: String, query: String = "", needsQuery: Bool = false) -> some View {
        Button(title, systemImage: symbol) {
            run(title) { try await state.dailyService(service, query: query) }
        }.disabled(working != nil || (needsQuery && query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
    }

    private func run(_ title: String, operation: @escaping @MainActor () async throws -> String) {
        guard working == nil else { return }
        working = title; error = nil; result = nil
        Task {
            defer { working = nil }
            do { result = try await operation() }
            catch { self.error = error.localizedDescription }
        }
    }
}
