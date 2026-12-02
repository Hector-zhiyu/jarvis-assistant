import Foundation
import EventKit
import CryptoKit
import UserNotifications

@MainActor
final class CalendarConflictWatch {
    private let center = UNUserNotificationCenter.current()
    static let prefix = "jarvis.conflict."
    private let preference = "jarvis.watch.calendar.conflicts.v1"
    private var queued: Task<String,Error>?
    private var revision = 0
    var enabled: Bool { UserDefaults.standard.bool(forKey:preference) }

    struct Alarm: Equatable { let id: String; let date: Date }
    static func alarms(_ sorted: [PhoneDailyTools.Slot], now: Date) -> [Alarm] {
        var results = [Alarm]()
        let events = sorted.sorted { $0.from < $1.from }
        for (index,a) in events.enumerated() {
            for b in events.dropFirst(index+1) {
                if b.from >= a.to { break }
                let when = b.from.addingTimeInterval(-900)
                guard when > now else { continue }
                let keys = [a.key,b.key].sorted().joined(separator:"|") + String(b.from.timeIntervalSince1970)
                let id = prefix + SHA256.hash(data:Data(keys.utf8)).prefix(12).map { String(format:"%02x",$0) }.joined()
                if !results.contains(where:{ $0.id == id }) { results.append(.init(id:id,date:when)) }
            }
        }
        return Array(results.sorted { $0.date < $1.date }.prefix(12))
    }

    func set(_ value: Bool, store: EKEventStore) async throws -> String {
        if value {
            if EKEventStore.authorizationStatus(for:.event) != .fullAccess {
                guard try await store.requestFullAccessToEvents() else { throw Notice("需要手机日历授权。") }
            }
            guard try await center.requestAuthorization(options:[.alert]) else { throw Notice("请在系统设置中允许 JARVIS 显示通知。") }
        }
        UserDefaults.standard.set(value,forKey:preference)
        return try await refresh(store)
    }

    func refresh(_ store: EKEventStore) async throws -> String {
        let previous = queued
        revision += 1
        let tag = revision
        let job = Task { @MainActor in
            _ = try? await previous?.value
            guard tag == revision else { return "更新已合并。" }
            let old = await center.pendingNotificationRequests().filter { $0.identifier.hasPrefix(Self.prefix) }
            guard enabled, EKEventStore.authorizationStatus(for:.event) == .fullAccess else {
                center.removePendingNotificationRequests(withIdentifiers:old.map(\.identifier))
                return enabled ? "日历权限已改变，已清理旧提醒。" : "已关闭日程冲突提醒。"
            }
            let now = Date()
            let end = Calendar.current.date(byAdding:.day,value:7,to:now) ?? now
            let events = store.events(matching:store.predicateForEvents(withStart:now,end:end,calendars:nil))
                .filter { !$0.isAllDay && PhoneDailyTools.blocksTime($0) }
                .map { PhoneDailyTools.Slot(title:"",from:$0.startDate,to:$0.endDate,location:"",key:$0.calendarItemIdentifier) }
            let desired = Self.alarms(events,now:now)
            let ids = Set(desired.map(\.id))
            center.removePendingNotificationRequests(withIdentifiers:old.map(\.identifier).filter { !ids.contains($0) })
            let existing = Set(old.map(\.identifier))
            for alarm in desired where !existing.contains(alarm.id) {
                let message = UNMutableNotificationContent()
                message.title = "15 分钟后有重叠日程"
                message.body = "打开 JARVIS 的「检查冲突和空档」查看安排。"
                let date = Calendar.current.dateComponents([.calendar,.timeZone,.year,.month,.day,.hour,.minute,.second],from:alarm.date)
                try await center.add(.init(identifier:alarm.id,content:message,trigger:UNCalendarNotificationTrigger(dateMatching:date,repeats:false)))
            }
            return "已检查未来七天，安排了 \(desired.count) 条静默冲突提醒。"
        }
        queued = job
        defer { if tag == revision { queued = nil } }
        return try await job.value
    }
}



extension PhoneCommand {
    static func butlerCommand(_ text: String, now: Date, calendar: Calendar) -> PhoneCommand? {
        let input = text.trimmingCharacters(in:.whitespacesAndNewlines)
        let prefix = #"^(?:请)?(?:帮我|给我)?(?:把)?\s*"#
        func capture(_ pattern: String) -> [String]? {
            guard let regex = try? NSRegularExpression(pattern:prefix+pattern+#"[。？！?！]*$"#),
                  let match = regex.firstMatch(in:input,range:NSRange(input.startIndex...,in:input)) else { return nil }
            return (1..<match.numberOfRanges).map { Range(match.range(at:$0),in:input).map { String(input[$0]) } ?? "" }
        }
        func date(_ word: String) -> String {
            let day = calendar.date(byAdding:.day,value:["明天":1,"后天":2][word] ?? 0,to:now) ?? now
            return calendar.startOfDay(for:day).ISO8601Format()
        }
        if capture(#"(?:做个|做一次|查看|看看)?(?:交接简报|工作交接|任务复盘|任务进展|哪些事等我决定)"#) != nil { return .init(service:"handover") }
        if capture(#"(?:查看|打开|看看)?(?:最近的|上次的|最近|上次)?管家报告"#) != nil { return .init(service:"reports") }
        if let p = capture(#"(?:统筹|规划|安排一下|梳理)(今天|明天|后天)?(?:的)?(?:日程|一天|安排|行程)?"#)
            ?? capture(#"(今天|明天|后天)(?:的)?(?:日程有冲突吗|哪些时间有空|什么时候有空)"#) {
            return .init(service:"agenda",args:["start":date(p[0])])
        }
        if let p = capture(#"(?:准备|整理)(今天|明天|后天)?(?:的)?(.*?)(?:会议|会前资料|会前简报)(?:资料)?"#)
            ?? capture(#"做(今天|明天|后天)?(?:的)?(.*?)会前准备"#) {
            return .init(service:"meeting",args:["start":date(p[0]),"query":p[1]])
        }
        if let p = capture(#"(?:在)?(今天|明天|后天)?(?:找|留|安排|腾出)(?:一段|出)?\s*(\d{1,3})\s*分钟(?:的)?(?:专注时间|专注|空档)"#) {
            return .init(service:"focus",args:["start":date(p[0]),"minutes":p[1]])
        }
        return nil
    }
}

@MainActor
extension PhoneDailyTools {
    struct ButlerReport: Codable, Identifiable {
        var id = UUID()
        let created: Date
        let title: String
        let text: String
    }

    static func archiveURL() throws -> URL {
        var root = try FileManager.default.url(for:.applicationSupportDirectory, in:.userDomainMask, appropriateFor:nil, create:true)
            .appendingPathComponent("JarvisButler",isDirectory:true)
        try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true)
        var attrs = URLResourceValues(); attrs.isExcludedFromBackup = true
        try root.setResourceValues(attrs)
        return root.appendingPathComponent("reports.json")
    }

    static func blocksTime(_ event: EKEvent) -> Bool {
        guard event.status != .canceled, event.availability != .free else { return false }
        if event.isAllDay {
            // Subscribed holidays, birthdays and informational all-day entries must not reserve the working day.
            return event.calendar.type != .birthday && event.calendar.type != .subscription &&
                [.busy,.tentative,.unavailable].contains(event.availability)
        }
        return true
    }

    func commit(_ proposal: ButlerProposal) async throws -> String {
        guard proposal.kind == .event, let start = proposal.start, let end = proposal.end,
              start > .now, end > start, !proposal.title.isEmpty else { throw Notice("日程已失效，请重新安排。") }
        if EKEventStore.authorizationStatus(for:.event) != .fullAccess {
            guard try await store.requestFullAccessToEvents() else { throw Notice("请先允许 JARVIS 访问日历。") }
        }
        guard let target = store.defaultCalendarForNewEvents else { throw Notice("没有可写入的默认日历。") }
        if proposal.needsFreeSlot {
            let collisions = store.events(matching:store.predicateForEvents(withStart:start,end:end,calendars:nil))
                .contains { Self.blocksTime($0) && $0.startDate < end && $0.endDate > start }
            if collisions { throw Notice("这个空档刚被占用。请重新查找专注时段。") }
        }
        let event = EKEvent(eventStore:store)
        event.title = proposal.title; event.startDate = start; event.endDate = end
        event.notes = proposal.body.isEmpty ? nil : proposal.body; event.calendar = target
        try store.save(event,span:.thisEvent)
        return "已保存到手机日历「\(event.title ?? proposal.title)」，\(start.formatted())。"
    }

    func reports() throws -> [ButlerReport] {
        let url = try Self.archiveURL()
        guard FileManager.default.fileExists(atPath:url.path) else { return [] }
        return try JSONDecoder().decode([ButlerReport].self,from:Data(contentsOf:url))
    }

    private func keep(_ title: String, sections: [String]) throws -> String {
        let text = sections.joined(separator:"\n\n")
        var records = try reports()
        records.insert(.init(created:.now,title:title,text:text),at:0)
        try JSONEncoder().encode(Array(records.prefix(16))).write(to:Self.archiveURL(), options:[.atomic,.completeFileProtection])
        return text
    }

    struct Slot {
        let title: String
        let from: Date
        let to: Date
        let location: String
        var key = ""
    }

    static func time(_ date: Date) -> String { date.formatted(date:.omitted,time:.shortened) }
    static func freeTime(_ slots: [Slot], from: Date, to: Date, minutes: Int) -> [DateInterval] {
        guard to > from else { return [] }
        var cursor = from
        var gaps = [DateInterval]()
        for slot in slots.sorted(by:{ $0.from < $1.from }) where slot.to > cursor && slot.from < to {
            if slot.from > cursor { gaps.append(DateInterval(start:cursor,end:slot.from)) }
            cursor = max(cursor,slot.to)
        }
        if cursor < to { gaps.append(DateInterval(start:cursor,end:to)) }
        return gaps.filter { $0.duration >= Double(minutes*60) }
    }

    static func overlaps(_ slots: [Slot]) -> [String] {
        let sorted = slots.sorted { $0.from < $1.from }
        var conflicts = [String]()
        for (i,first) in sorted.enumerated() {
            for second in sorted.dropFirst(i+1) {
                if second.from >= first.to { break }
                conflicts.append("\(time(max(first.from,second.from)))　\(first.title) / \(second.title)")
                if conflicts.count == 8 { return conflicts }
            }
        }
        return conflicts
    }

    func plan(_ request: PhoneCommand, propose: ((PhoneDraft) throws -> String)? = nil) async throws -> String {
        if request.service == "reports" {
            let list = try reports().prefix(3)
            return list.isEmpty ? "还没有已保存的管家报告。" : list.map { "\($0.created.formatted()) · \($0.title)\n\($0.text)" }.joined(separator:"\n\n")
        }
        let cal = Calendar.current
        let from: Date
        if let raw = request.args["start"] {
            guard let date = jarvisDate(raw) else { throw Notice("请指定可识别的日期。") }
            from = cal.startOfDay(for:date)
        } else { from = cal.startOfDay(for:.now) }
        guard let to = cal.date(byAdding:.day,value:1,to:from) else { throw Notice("无法读取日期。") }
        let events = try await eventsBetween(start:from.ISO8601Format(),end:to.ISO8601Format(),limit:nil)
        let slots = events.filter { !$0.isAllDay && Self.blocksTime($0) }
            .map { Slot(title:$0.title ?? "日程",from:$0.startDate,to:$0.endDate,location:$0.location ?? "") }
        let date = from.formatted(date:.abbreviated,time:.omitted)
        let topic = (request.args["query"] ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
        if request.service == "meeting" {
            let relevant = events.filter { $0.status != .canceled && (topic.isEmpty ? (!$0.isAllDay || Self.blocksTime($0)) : ($0.title ?? "").localizedCaseInsensitiveContains(topic)) }
            guard !relevant.isEmpty else { return "\(date) 的手机日历中没有\(topic.isEmpty ? "" : "与「\(topic)」相关的")日程。" }
            let chosen = Array(relevant.prefix(4))
            var sections = ["\(date) 会前准备"]
            var keywords = Set<String>()
            for event in chosen {
                let title = event.title ?? "未命名会议"
                let details = [String(Self.time(event.startDate) + "–" + Self.time(event.endDate)),event.location,event.notes.map { String($0.prefix(240)) }].compactMap { $0 }.filter { !$0.isEmpty }
                sections.append("日历 · \(title)\n" + details.joined(separator:" · "))
                for k in [title] + title.components(separatedBy:CharacterSet(charactersIn:" ·/｜：:、，-")) where k.count >= 2 { keywords.insert(k) }
            }
            if !topic.isEmpty { keywords.insert(topic) }
            func matches(_ s: String) -> Bool { keywords.contains(where:s.localizedCaseInsensitiveContains) }
            let imported = try PhoneReceivedMessages.list().filter { matches($0.sender+" "+$0.text) }
            sections.append("已导入的相关消息\n" + (imported.isEmpty ? "暂无匹配。" : imported.prefix(4).map { "\($0.sender) · \($0.text.prefix(220))" }.joined(separator:"\n")))
            if EKEventStore.authorizationStatus(for:.reminder) == .fullAccess {
                await reminders.refresh()
                let related = reminders.reminders.filter { matches($0.title) }
                sections.append("相关待办\n" + (related.isEmpty ? "暂无匹配。" : related.prefix(4).map(\.title).joined(separator:"\n")))
            } else { sections.append("相关待办 · 尚未授权") }
            do {
                if let login = try InboxLogin.load() {
                    let headers = try await InboxReader(login.provider.host).read(login).filter { matches($0.from+" "+$0.subject) }
                    sections.append("相关邮件标题\n" + (headers.isEmpty ? "最近 15 封没有匹配。" : headers.prefix(4).map { "\($0.from) · \($0.subject)" }.joined(separator:"\n")))
                } else { sections.append("相关邮件 · 尚未连接手机邮箱") }
            } catch { sections.append("相关邮件 · " + error.localizedDescription) }
            return try keep("会前准备",sections:sections)
        }
        let begin = cal.date(bySettingHour:9,minute:0,second:0,of:from) ?? from
        let end = cal.date(bySettingHour:18,minute:0,second:0,of:from) ?? to
        let floor = Date(timeIntervalSince1970:ceil(max(begin,Date.now).timeIntervalSince1970/60)*60)
        let allDayBusy = events.contains { $0.isAllDay && Self.blocksTime($0) }
        let minutes = Int(request.args["minutes"] ?? "30") ?? 30
        guard (5...240).contains(minutes) else { throw Notice("专注时长可设为 5 至 240 分钟。") }
        let gaps = allDayBusy ? [] : Self.freeTime(slots,from:floor,to:end,minutes:minutes)
        if request.service == "focus" {
            guard let first = gaps.first else { return "\(date) 的 09:00–18:00 没有 \(minutes) 分钟可用时段。" }
            var draft = PhoneDraft(kind:.event,title:topic.isEmpty ? "专注时间" : topic)
            // Align to the next full minute so the spoken preview matches the saved range.
            let slotStart = Date(timeIntervalSince1970:ceil(first.start.timeIntervalSince1970/60)*60)
            let slotEnd = slotStart.addingTimeInterval(Double(minutes)*60)
            guard slotEnd <= first.end else { return "这段空档不足完整的 \(minutes) 分钟，请调整时长。" }
            draft.start = slotStart; draft.end = slotEnd
            if let propose { return try propose(draft) }
            return try stage(draft)
        }
        var sections = ["\(date) 日程统筹"]
        let conflicts = Self.overlaps(slots)
        sections.append("时间冲突\n" + (conflicts.isEmpty ? "已排定时段没有重叠。" : conflicts.joined(separator:"\n")))
        sections.append("当天安排\n" + (events.isEmpty ? "暂无日程。" : events.prefix(12).map { ($0.isAllDay ? "全天" : Self.time($0.startDate)) + " · " + ($0.title ?? "日程") }.joined(separator:"\n")))
        sections.append("09:00–18:00 可用时段（至少 \(minutes) 分钟）\n" + (gaps.isEmpty ? "暂无可用时段。" : gaps.prefix(5).map { Self.time($0.start)+"–"+Self.time($0.end) }.joined(separator:"、")))
        if EKEventStore.authorizationStatus(for:.reminder) == .fullAccess {
            await reminders.refresh()
            let due = reminders.reminders.filter { $0.due.map { $0 < to } ?? false }
            sections.append("到期或逾期待办\n" + (due.isEmpty ? "暂无。" : due.prefix(6).map { $0.title }.joined(separator:"\n")))
        } else { sections.append("待办 · 尚未授权") }
        return try keep("日程统筹",sections:sections)
    }
}
