import SwiftUI
import ContactsUI
import EventKitUI
import MessageUI

struct ButlerReportArchive: View {
    let tools: PhoneDailyTools
    @State private var reports = [PhoneDailyTools.ButlerReport]()
    @State private var issue: String?
    var body: some View {
        List {
            if let issue { Text(issue) }
            else if reports.isEmpty { Text("还没有报告。可以先让 JARVIS 准备会议或规划日程。") }
            ForEach(reports) { report in
                NavigationLink {
                    ScrollView { Text(report.text).frame(maxWidth:.infinity,alignment:.leading).textSelection(.enabled).padding() }
                        .navigationTitle(report.title)
                } label: {
                    VStack(alignment:.leading) {
                        Text(report.title)
                        Text(report.created.formatted()).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }.navigationTitle("管家报告").task {
            do { reports = try tools.reports() } catch { issue = error.localizedDescription }
        }
    }
}

struct PhoneInboxSettings: View {
    @Environment(\.dismiss) var dismiss
    @State private var provider = InboxProvider.iCloud
    @State private var user = ""
    @State private var password = ""
    @State private var working = false
    @State private var status: String?
    @State private var connected = false

    var body: some View {
        Form {
            Section {
                Picker("邮箱服务",selection:$provider) {
                    ForEach(InboxProvider.allCases,id:\.self) { Text($0.rawValue) }
                }
                TextField("邮箱登录名",text:$user).textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.emailAddress)
                SecureField("应用专用密码或 IMAP 授权码",text:$password)
            } header: { Text("邮箱账号") } footer: {
                Text("在邮箱设置中启用 IMAP 并生成专用密码。凭据仅保存在这台 iPhone 的钥匙串。")
            }
            Button(working ? "正在验证…" : "验证并连接") {
                working = true
                let login = InboxLogin(provider:provider,user:user.trimmingCharacters(in:.whitespacesAndNewlines),password:password)
                Task {
                    defer { working = false }
                    do { _ = try await PhoneInbox.read(login:login); try login.save(); password = ""; dismiss() }
                    catch { status = error.localizedDescription }
                }
            }.disabled(working || user.isEmpty || password.isEmpty)
            if connected {
                Button("断开手机邮箱",role:.destructive) {
                    do { try InboxLogin.remove(); password = ""; dismiss() } catch { status = error.localizedDescription }
                }.disabled(working)
            }
            if let status { Text(status) }
        }
        .navigationTitle("连接手机收件箱")
        .task {
            if let login = try? InboxLogin.load() { connected = true; provider = login.provider; user = login.user }
        }
    }
}

struct PhoneCalendarList: View {
    @ObservedObject var tools: PhoneDailyTools
    @State private var selected = Date()
    @State private var rows = [EKEvent]()
    @State private var status = ""
    @Environment(\.dismiss) var dismiss
    var body: some View {
        List {
            DatePicker("日期",selection:$selected,displayedComponents:.date)
            if !status.isEmpty { Text(status) }
            ForEach(Array(rows.enumerated()),id:\.offset) { _,event in
                Button {
                    do {
                        var draft = PhoneDraft(kind:.event,title:event.title ?? "",start:event.startDate,end:event.endDate)
                        draft.eventID = event.eventIdentifier
                        guard draft.eventID != nil else { throw Notice("这条日程已不可用。") }
                        _ = try tools.stage(draft); dismiss()
                    } catch { status = error.localizedDescription }
                } label: {
                    VStack(alignment:.leading) {
                        Text(event.title ?? "未命名日程")
                        Text(event.isAllDay ? "全天" : event.startDate.formatted(date:.omitted,time:.shortened)).font(.caption)
                    }
                }
            }
        }.navigationTitle("手机日历")
        .task(id:selected) {
            rows = []; status = "查询中…"
            let start = Calendar.current.startOfDay(for:selected)
            do {
                let result = try await tools.eventsBetween(start:start.ISO8601Format(),end:nil)
                try Task.checkCancellation()
                rows = result; status = rows.isEmpty ? "当天没有日程。" : ""
            } catch { if !Task.isCancelled { status = error.localizedDescription } }
        }
    }
}

private struct ContactFieldPicker: UIViewControllerRepresentable {
    let email: Bool
    let finish: (String?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIViewController(context: Context) -> CNContactPickerViewController {
        let c = CNContactPickerViewController()
        let key = email ? CNContactEmailAddressesKey : CNContactPhoneNumbersKey
        c.displayedPropertyKeys = [key]
        c.predicateForEnablingContact = NSPredicate(format:"%K.@count > 0",key)
        c.predicateForSelectionOfContact = NSPredicate(value:false)
        c.predicateForSelectionOfProperty = NSPredicate(format:"key == %@",key)
        c.delegate = context.coordinator
        return c
    }
    func updateUIViewController(_ vc: CNContactPickerViewController,context:Context) {}
    final class Coordinator: NSObject, CNContactPickerDelegate {
        let parent: ContactFieldPicker
        init(_ parent: ContactFieldPicker) { self.parent = parent }
        func contactPickerDidCancel(_ picker: CNContactPickerViewController) { parent.finish(nil) }
        func contactPicker(_ picker: CNContactPickerViewController,didSelect property: CNContactProperty) {
            parent.finish((property.value as? CNPhoneNumber)?.stringValue ?? property.value as? String)
        }
    }
}

private struct NativeComposer: UIViewControllerRepresentable {
    let draft: PhoneDraft
    let eventStore: EKEventStore
    let existingEvent: EKEvent?
    let finish: (Bool,String) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIViewController(context: Context) -> UIViewController {
        switch draft.kind {
        case .sms:
            let vc = MFMessageComposeViewController()
            vc.recipients = [draft.recipient]; vc.body = draft.body; vc.messageComposeDelegate = context.coordinator
            return vc
        case .email:
            let vc = MFMailComposeViewController()
            vc.setToRecipients([draft.recipient]); vc.setSubject(draft.title); vc.setMessageBody(draft.body,isHTML:false)
            vc.mailComposeDelegate = context.coordinator
            return vc
        case .event:
            let vc = EKEventEditViewController()
            vc.eventStore = eventStore
            if let existingEvent { vc.event = existingEvent }
            else {
                let event = EKEvent(eventStore:eventStore)
                event.title = draft.title; event.startDate = draft.start; event.endDate = draft.end; event.notes = draft.body
                vc.event = event
            }
            vc.editViewDelegate = context.coordinator
            return vc
        case .call: preconditionFailure("Dialing uses the Phone app.")
        }
    }
    func updateUIViewController(_ vc: UIViewController,context:Context) {}
    final class Coordinator: NSObject, MFMessageComposeViewControllerDelegate, MFMailComposeViewControllerDelegate, EKEventEditViewDelegate {
        let parent: NativeComposer
        init(_ parent: NativeComposer) { self.parent = parent }
        func messageComposeViewController(_ controller: MFMessageComposeViewController,didFinishWith result: MessageComposeResult) {
            parent.finish(result == .sent,result == .sent ? "信息已提交发送。" : result == .failed ? "信息发送失败。" : "已取消发送。")
        }
        func mailComposeController(_ controller: MFMailComposeViewController,didFinishWith result: MFMailComposeResult,error: Error?) {
            parent.finish(error == nil && (result == .sent || result == .saved),error?.localizedDescription ?? (result == .sent ? "邮件已提交发送。" : result == .saved ? "已存入邮件草稿。" : result == .failed ? "发送失败。" : "已取消发送。"))
        }
        func eventEditViewController(_ controller: EKEventEditViewController,didCompleteWith action: EKEventEditViewAction) {
            parent.finish(action != .canceled,action == .saved ? "日程已保存。" : action == .deleted ? "日程已删除。" : "已取消编辑。")
        }
    }
}

struct PhoneDraftReview: View {
    @ObservedObject var tools: PhoneDailyTools
    @State var draft: PhoneDraft
    let report: (String) -> Void
    @State private var composer = false
    @State private var contact = false
    @State private var existingEvent: EKEvent?
    @State private var error: String?
    @Environment(\.openURL) var openURL
    var body: some View {
        Section("待确认 · \(draft.kind.rawValue)") {
            if draft.kind != .event {
                TextField("号码或邮箱",text:$draft.recipient).keyboardType(draft.kind == .email ? .emailAddress : .phonePad)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                Button("从通讯录选择",systemImage:"person.crop.circle") { contact = true }
            }
            if draft.kind == .email || draft.kind == .event {
                TextField("标题",text:$draft.title).disabled(draft.eventID != nil)
            }
            if draft.kind != .call && draft.eventID == nil { TextField("内容",text:$draft.body,axis:.vertical) }
            if draft.kind == .event && draft.eventID == nil {
                DatePicker("开始",selection:$draft.start)
                DatePicker("结束",selection:$draft.end)
                    .onChange(of:draft.start) { old,new in
                        draft.end = new.addingTimeInterval(max(60,draft.end.timeIntervalSince(old)))
                    }
            }
            Button(draft.kind == .call ? "前往系统拨号" : "打开系统编辑器") { openEditor() }
            Button("丢弃这份草稿",role:.destructive) { tools.pending = nil }
            if let error { Text(error).foregroundStyle(.orange) }
        }
        .sheet(isPresented:$contact) {
            ContactFieldPicker(email:draft.kind == .email) { value in
                if let value { draft.recipient = value }; contact = false
            }
        }
        .sheet(isPresented:$composer) {
            NativeComposer(draft:draft,eventStore:tools.store,existingEvent:existingEvent) { complete,message in
                composer = false; report(message)
                if complete { tools.pending = nil }
            }.interactiveDismissDisabled()
        }
        .onChange(of:draft) { _,value in
            error = nil
            if tools.pending?.id == value.id { tools.pending = value }
        }
    }

    private func openEditor() {
        error = nil
        switch draft.kind {
        case .call:
            guard let number = PhoneCommand.dialNumber(draft.recipient), let url = URL(string:"tel:"+number) else { error = "请选择联系人号码，或输入有效号码。"; return }
            openURL(url) { accepted in
                if accepted { tools.pending = nil; report("已交给系统电话，请在系统提示中确认拨号。") }
                else { error = "此设备当前无法打开系统电话。" }
            }
        case .sms:
            guard MFMessageComposeViewController.canSendText() else { error = "此设备当前无法发送系统信息。"; return }
            guard PhoneCommand.dialNumber(draft.recipient) != nil || isEmail else { error = "请选择收件号码或输入 iMessage 邮箱。"; return }
            composer = true
        case .email:
            guard MFMailComposeViewController.canSendMail() else { error = "请先在系统邮件 App 配置发件账号。"; return }
            guard isEmail else { error = "请选择或输入有效的收件邮箱。"; return }
            composer = true
        case .event:
            if let id = draft.eventID {
                guard let event = tools.store.event(withIdentifier:id), event.startDate == draft.start || event.hasRecurrenceRules else { error = "日程已变更，请重新查询。"; return }
                guard let occurrence = tools.events.first(where:{ $0.eventIdentifier == id && $0.startDate == draft.start }) else { error = "日程已更新，请重新查询。"; return }
                existingEvent = occurrence
            } else if draft.end <= draft.start { error = "请选择晚于开始时间的结束时间。"; return }
            composer = true
        }
    }
    private var isEmail: Bool { draft.recipient.range(of:#"^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$"#,options:.regularExpression) != nil }
}
