import Combine
import EventKit
import Foundation

struct ReminderDraft: Identifiable {
    let id = UUID()
    var title = ""
    var date: Date?
}

struct PhoneReminder: Identifiable {
    let id: String
    let title: String
    let due: Date?
}

@MainActor
final class ReminderStore: ObservableObject {
    @Published private(set) var reminders: [PhoneReminder] = []
    @Published private(set) var access = EKEventStore.authorizationStatus(for: .reminder)

    private let store = EKEventStore()

    func requestAccess() async throws {
        access = EKEventStore.authorizationStatus(for: .reminder)
        if access == .fullAccess { return }
        guard try await store.requestFullAccessToReminders() else {
            access = EKEventStore.authorizationStatus(for: .reminder)
            throw Notice("请在系统设置中允许贾维斯访问提醒事项。")
        }
        access = EKEventStore.authorizationStatus(for: .reminder)
    }

    func refresh() async {
        access = EKEventStore.authorizationStatus(for: .reminder)
        guard access == .fullAccess else {
            reminders = []
            return
        }
        let predicate = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: nil)
        let rows: [PhoneReminder] = await withCheckedContinuation { continuation in
            store.fetchReminders(matching: predicate) { reminders in
                let rows = (reminders ?? []).map { reminder in
                    PhoneReminder(id: reminder.calendarItemIdentifier, title: reminder.title ?? "",
                                  due: reminder.dueDateComponents?.date)
                }
                continuation.resume(returning: rows)
            }
        }
        reminders = rows.sorted {
            ($0.due ?? .distantFuture, $0.title) < ($1.due ?? .distantFuture, $1.title)
        }
    }

    func save(_ draft: ReminderDraft) async throws {
        let title = draft.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { throw Notice("请输入提醒内容。") }
        if let date = draft.date, date <= .now { throw Notice("请选择未来的时间。") }
        try await requestAccess()
        guard let calendar = store.defaultCalendarForNewReminders() else {
            throw Notice("系统提醒事项还没有可写入的默认列表。")
        }
        let reminder = EKReminder(eventStore: store)
        reminder.title = title
        reminder.calendar = calendar
        if let date = draft.date {
            reminder.dueDateComponents = Calendar.current.dateComponents(
                [.calendar, .timeZone, .year, .month, .day, .hour, .minute], from: date
            )
            reminder.addAlarm(EKAlarm(absoluteDate: date))
        }
        try store.save(reminder, commit: true)
        await refresh()
    }

    func complete(_ id: String) async throws {
        try await requestAccess()
        guard let reminder = store.calendarItem(withIdentifier: id) as? EKReminder else {
            await refresh()
            throw Notice("这条提醒已在系统提醒事项中更新。")
        }
        reminder.isCompleted = true
        try store.save(reminder, commit: true)
        await refresh()
    }
}
