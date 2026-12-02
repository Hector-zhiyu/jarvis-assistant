import Combine
import EventKit
import Foundation
import UIKit

struct PhoneDraft: Identifiable, Equatable {
    enum Kind: String { case sms = "短信", email = "邮件", call = "电话", event = "日程" }
    let id = UUID()
    let kind: Kind
    var recipient = ""
    var title = ""
    var body = ""
    var start: Date = .now
    var end: Date = Date().addingTimeInterval(3600)
    var eventID: String?
}

@MainActor
final class PhoneDailyTools: ObservableObject {
    @Published var pending: PhoneDraft?
    @Published private(set) var events: [EKEvent] = []
    let store = EKEventStore()
    let apps = AppLibrary()
    let pocket = PocketDesk(store:PocketStore())
    let conflictWatch = CalendarConflictWatch()
    let reminders: ReminderStore

    init(reminders: ReminderStore) { self.reminders = reminders }

    func eventsBetween(start: String?, end: String?, matching: String = "", limit: Int? = 30) async throws -> [EKEvent] {
        let today = Calendar.current.startOfDay(for:.now)
        let from = start.flatMap { jarvisDate($0) } ?? today
        let to = end.flatMap { jarvisDate($0) } ?? Calendar.current.date(byAdding:.day,value:1,to:from)!
        guard (start == nil || jarvisDate(start) != nil), (end == nil || jarvisDate(end) != nil),
              to > from, to.timeIntervalSince(from) <= 33*86400 else { throw Notice("请指定最多 32 天的有效日程范围。") }
        if EKEventStore.authorizationStatus(for:.event) != .fullAccess {
            guard try await store.requestFullAccessToEvents() else { throw Notice("请在 iPhone 设置中允许 JARVIS 访问日历。") }
        }
        let rows = store.events(matching:store.predicateForEvents(withStart:from,end:to,calendars:nil))
            .filter { matching.isEmpty || ($0.title ?? "").localizedCaseInsensitiveContains(matching) }
            .sorted { $0.startDate < $1.startDate }
        events = limit.map { Array(rows.prefix($0)) } ?? rows
        return events
    }

    func stage(_ draft: PhoneDraft) throws -> String {
        guard pending == nil else { throw Notice("「日常服务」已有一份待确认内容，请先处理或取消。") }
        pending = draft
        return "已准备\(draft.kind.rawValue)，请在 iPhone 的「日常服务」检查并确认。"
    }

    func execute(_ request: PhoneCommand) async throws -> String {
        if AppLibrary.services.contains(request.service) { return try await apps.execute(request) }
        if PocketDesk.services.contains(request.service) { return try await pocket.execute(request,tools:self) }
        let args = request.args
        switch request.service {
        case "agenda","focus","meeting","reports": return try await plan(request)
        case "briefing":
            var sections: [String] = []
            for (kind,label) in [("calendar","今日日程"),("reminders","待办"),("inbox","最近来信")] {
                if kind == "calendar", EKEventStore.authorizationStatus(for:.event) != .fullAccess { sections.append(label + " · 尚未授权"); continue }
                if kind == "reminders", EKEventStore.authorizationStatus(for:.reminder) != .fullAccess { sections.append(label + " · 尚未授权"); continue }
                do {
                    if kind == "inbox", try InboxLogin.load() == nil { sections.append(label + " · 尚未连接手机邮箱"); continue }
                    let summary = try await execute(.init(service:kind))
                    sections.append(label + "\n" + summary.components(separatedBy:kind == "inbox" ? "\n\n" : "\n").prefix(3).joined(separator:"\n"))
                } catch { sections.append(label + " · " + error.localizedDescription) }
            }
            return sections.joined(separator:"\n\n")
        case "weather": return try await PhoneWeather.lookup(city:args["city"] ?? args["query"] ?? "")
        case "web": return try await PhoneSearchFeed.search(args["query"] ?? "")
        case "calendar":
            let rows = try await eventsBetween(start:args["start"],end:args["end"],matching:args["query"] ?? "")
            if rows.isEmpty { return "这段时间的手机日历没有匹配的日程。" }
            return rows.map { "\($0.startDate.formatted(date:.abbreviated,time:.shortened)) · \($0.title ?? "日程")" }.joined(separator:"\n")
        case "reminders":
            try await reminders.requestAccess()
            await reminders.refresh()
            return reminders.reminders.isEmpty ? "手机上没有未完成的提醒。" :
                reminders.reminders.prefix(30).map { r in r.title + (r.due.map { " · " + $0.formatted() } ?? "") }.joined(separator:"\n")
        case "messages":
            let keyword = args["query"] ?? ""
            let rows = try PhoneReceivedMessages.list().filter { keyword.isEmpty || ($0.sender + $0.text).localizedCaseInsensitiveContains(keyword) }
            guard !rows.isEmpty else { return "JARVIS 手机消息箱里没有匹配的信息。可手动添加，或连接系统信息自动化。" }
            return rows.prefix(8).map { "\($0.received.formatted()) \($0.sender)\n\($0.text.prefix(300))" }.joined(separator:"\n\n")
        case "inbox":
            guard let login = try InboxLogin.load() else { throw Notice("先在「日常服务 → 连接手机收件箱」授权邮箱，即可在 Mac 离线时查来信。") }
            return try await PhoneInbox.read(login:login,filter:args["query"] ?? "")
        case "event","sms","email","call":
            let kind: PhoneDraft.Kind = ["event":.event,"email":.email,"call":.call,"sms":.sms][request.service]!
            var draft = PhoneDraft(kind:kind,recipient:args["to"] ?? "",title:args["title"] ?? "",body:args["body"] ?? "")
            if let value = args["start"] {
                guard let date = jarvisDate(value) else { throw Notice("无法识别开始时间，请使用带时区的日期。") }
                draft.start = date; draft.end = date.addingTimeInterval(3600)
            }
            if let value = args["end"] {
                guard let date = jarvisDate(value), date > draft.start else { throw Notice("结束时间需要晚于开始时间。") }
                draft.end = date
            }
            return try stage(draft)
        default: throw Notice("手机不支持这项服务。")
        }
    }
}
