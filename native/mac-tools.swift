import Foundation
import AppKit
import EventKit
import CoreServices

struct MacFailure: Error {
    let code: String
    let message: String
    init(_ code: String, _ message: String) { self.code = code; self.message = message }
}
func fail(_ code: String, _ message: String) throws -> Never { throw MacFailure(code, message) }
func output(_ object: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]), let string = String(data: data, encoding: .utf8) { print(string) }
}
func string(_ args: [String: Any], _ key: String) throws -> String {
    guard let value = args[key] as? String, !value.isEmpty, !value.contains("\0"), value.utf8.count <= 100000 else { try fail("INVALID_ARGUMENT", "Missing or invalid \(key).") }
    return value
}
func parseDate(_ value: String) throws -> Date {
    let format = ISO8601DateFormatter()
    format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = format.date(from: value) { return date }
    format.formatOptions = [.withInternetDateTime]
    guard let date = format.date(from: value) else { try fail("INVALID_ARGUMENT", "Dates must be RFC3339 with a timezone.") }
    return date
}
func iso(_ date: Date?) -> String {
    guard let date else { return "" }
    let format = ISO8601DateFormatter(); format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return format.string(from: date)
}
func cap(_ value: String?, _ maximum: Int = 20000) -> String { String((value ?? "").prefix(maximum)) }
func boundedDates(_ args: [String: Any]) throws -> (Date, Date) {
    let start = try parseDate(string(args, "start")), end = try parseDate(string(args, "end"))
    guard end > start, end.timeIntervalSince(start) <= 366 * 86400 else { try fail("INVALID_ARGUMENT", "Date range must be positive and at most 366 days.") }
    return (start, end)
}
func authorization(_ entity: EKEntityType) -> String {
    let value = EKEventStore.authorizationStatus(for: entity)
    switch value {
    case .notDetermined: return "notDetermined"
    case .restricted: return "restricted"
    case .denied: return "denied"
    case .fullAccess: return "fullAccess"
    case .writeOnly: return "writeOnly"
    @unknown default: return "unknown"
    }
}
func automationStatus(_ bundleID: String) -> [String: Any] {
    let target = NSAppleEventDescriptor(bundleIdentifier: bundleID)
    let code = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false)
    let state: String
    switch code {
    case noErr: state = "granted"
    case OSStatus(errAEEventNotPermitted): state = "denied"
    case OSStatus(errAEEventWouldRequireUserConsent): state = "notDetermined"
    case OSStatus(procNotFound): state = "appNotRunning"
    default: state = "unknown"
    }
    return ["status": state, "code": code, "bundleId": bundleID]
}
func permissions() -> [String: Any] {
    ["calendar": authorization(.event), "reminders": authorization(.reminder),
     "notes": automationStatus("com.apple.Notes"), "mail": automationStatus("com.apple.mail"), "prompted": false]
}

@MainActor final class EventTools {
    let store = EKEventStore()
    var writeStarted = false
    func access(_ type: EKEntityType, requestIfMissing: Bool = true) async throws {
        let status = EKEventStore.authorizationStatus(for: type)
        if status == .fullAccess { return }
        if !requestIfMissing { try fail("PERMISSION_DENIED", "Calendar access has not been granted.") }
        if status == .denied || status == .restricted { try fail("PERMISSION_DENIED", "Allow JARVIS in System Settings → Privacy & Security, then retry this feature.") }
        let key = type == .event ? "NSCalendarsFullAccessUsageDescription" : "NSRemindersFullAccessUsageDescription"
        guard Bundle.main.object(forInfoDictionaryKey: key) is String else { try fail("MISSING_USAGE_DESCRIPTION", "The helper/app must include \(key) before it can request access.") }
        let granted: Bool
        if type == .event { granted = try await store.requestFullAccessToEvents() }
        else { granted = try await store.requestFullAccessToReminders() }
        guard granted else { try fail("PERMISSION_DENIED", "The requested feature was not authorized.") }
    }
    func calendar(_ identifier: String?, type: EKEntityType, writable: Bool = false) throws -> EKCalendar {
        let calendar: EKCalendar?
        if let identifier { calendar = store.calendars(for: type).first { $0.calendarIdentifier == identifier } }
        else { calendar = type == .event ? store.defaultCalendarForNewEvents : store.defaultCalendarForNewReminders() }
        guard let calendar else { try fail("NOT_FOUND", "The exact calendar/list was not found, or no default is configured.") }
        if writable && !calendar.allowsContentModifications { try fail("READ_ONLY", "The selected calendar/list is read-only.") }
        return calendar
    }
    func selectedCalendars(_ args: [String: Any], key: String, type: EKEntityType) throws -> [EKCalendar]? {
        guard let identifiers = args[key] as? [String] else { return nil }
        guard !identifiers.isEmpty, identifiers.count <= 20 else { try fail("INVALID_ARGUMENT", "Select 1–20 calendars/lists.") }
        return try identifiers.map { try calendar($0, type: type) }
    }
    func calendarValue(_ item: EKCalendar) -> [String: Any] {
        ["id": item.calendarIdentifier, "title": item.title, "writable": item.allowsContentModifications, "source": item.source.title, "subscribed": item.isSubscribed]
    }
    func eventValue(_ item: EKEvent) -> [String: Any] {
        ["eventId": item.eventIdentifier ?? "", "calendarId": item.calendar.calendarIdentifier, "title": cap(item.title, 1000),
         "start": iso(item.startDate), "occurrenceStart": iso(item.startDate), "end": iso(item.endDate), "allDay": item.isAllDay,
         "timeZone": item.timeZone?.identifier ?? "", "location": cap(item.location, 2000), "notes": cap(item.notes),
         "modifiedAt": iso(item.lastModifiedDate), "recurring": item.hasRecurrenceRules,
         "hasInvitees": !(item.attendees ?? []).isEmpty, "writable": item.calendar.allowsContentModifications,
         "contentTruncated": (item.notes?.count ?? 0) > 20000]
    }
    func selectedEvent(_ args: [String: Any]) throws -> EKEvent {
        let identifier = try string(args, "eventId"), start = try parseDate(string(args, "occurrenceStart"))
        // Resolve the exact occurrence; event(withIdentifier:) may resolve the first occurrence of a series.
        let predicate = store.predicateForEvents(withStart: start.addingTimeInterval(-1), end: start.addingTimeInterval(1), calendars: nil)
        let matches = store.events(matching: predicate).filter { $0.eventIdentifier == identifier && abs($0.startDate.timeIntervalSince(start)) < 0.001 }
        guard matches.count == 1 else { try fail("NOT_FOUND", "The exact event occurrence is missing or ambiguous. Query it again.") }
        let event = matches[0]
        guard event.calendar.allowsContentModifications, !event.calendar.isSubscribed else { try fail("READ_ONLY", "This calendar cannot be modified.") }
        guard (event.attendees ?? []).isEmpty, event.organizer == nil || event.organizer?.isCurrentUser == true else { try fail("INVITATION_UNSUPPORTED", "Events with invitees or another organizer must be edited in Calendar.") }
        guard let expected = args["expectedModifiedAt"] as? String, expected == iso(event.lastModifiedDate) else { try fail("STALE_OBJECT", "This event changed. Read it again before updating.") }
        return event
    }
    func reminderValue(_ item: EKReminder) -> [String: Any] {
        let due = item.dueDateComponents.flatMap { ( $0.calendar ?? Calendar.current).date(from: $0) }
        return ["reminderId": item.calendarItemIdentifier, "listId": item.calendar.calendarIdentifier, "title": cap(item.title, 1000),
                "notes": cap(item.notes), "completed": item.isCompleted, "due": iso(due), "dueHasTime": item.dueDateComponents?.hour != nil,
                "timeZone": item.dueDateComponents?.timeZone?.identifier ?? "", "modifiedAt": iso(item.lastModifiedDate),
                "recurring": item.hasRecurrenceRules, "writable": item.calendar.allowsContentModifications, "contentTruncated": (item.notes?.count ?? 0) > 20000]
    }
    func selectedReminder(_ args: [String: Any]) throws -> EKReminder {
        guard let item = store.calendarItem(withIdentifier: try string(args, "reminderId")) as? EKReminder else { try fail("NOT_FOUND", "The exact reminder was not found.") }
        guard item.calendar.allowsContentModifications else { try fail("READ_ONLY", "This reminder list is read-only.") }
        guard !item.hasRecurrenceRules else { try fail("RECURRENCE_UNSUPPORTED", "Complete recurring reminders in the Reminders app.") }
        guard let expected = args["expectedModifiedAt"] as? String, expected == iso(item.lastModifiedDate) else { try fail("STALE_OBJECT", "This reminder changed. Read it again before completing it.") }
        return item
    }
    func requireGuard(_ args: [String: Any], current: [String: Any]) throws {
        guard let previous = args["_guard"] as? NSDictionary, previous.isEqual(to: current) else { try fail("APPROVAL_REQUIRED", "A fresh human-reviewed snapshot is required.") }
    }
    func prepare(_ tool: String, _ args: [String: Any]) async throws -> [String: Any] {
        if tool == "mac_calendar_update" {
            try await access(.event); let event = try selectedEvent(args), value = eventValue(event)
            var changes = args; changes.removeValue(forKey: "expectedModifiedAt")
            return ["preview": ["current": value, "changes": changes, "scope": "this occurrence only"], "guard": value]
        }
        if tool == "mac_reminders_complete" {
            try await access(.reminder); let value = reminderValue(try selectedReminder(args))
            return ["preview": ["current": value, "setCompleted": true], "guard": value]
        }
        try fail("UNKNOWN_TOOL", "Unsupported approval preparation.")
    }
    func execute(_ name: String, _ args: [String: Any]) async throws -> [String: Any] {
        let reminder = name.hasPrefix("mac_reminders_")
        let mayRequest = name != "mac_calendar_events" || args["readWithoutPrompt"] as? Bool != true
        try await access(reminder ? .reminder : .event, requestIfMissing: mayRequest)
        let maximum = min(100, max(1, args["limit"] as? Int ?? 30))
        switch name {
        case "mac_calendar_list", "mac_reminders_lists":
            let type: EKEntityType = reminder ? .reminder : .event
            let calendars = store.calendars(for: type)
            return ["items": calendars.map(calendarValue), "defaultId": (type == .event ? store.defaultCalendarForNewEvents : store.defaultCalendarForNewReminders())?.calendarIdentifier ?? ""]
        case "mac_calendar_events":
            let (start, end) = try boundedDates(args)
            let predicate = store.predicateForEvents(withStart: start, end: end, calendars: try selectedCalendars(args, key: "calendarIds", type: .event))
            let events = store.events(matching: predicate).sorted { $0.startDate < $1.startDate }
            return ["items": events.prefix(maximum).map(eventValue), "truncated": events.count > maximum, "matched": events.count, "start": iso(start), "end": iso(end)]
        case "mac_calendar_create":
            let event = EKEvent(eventStore: store), (start, end) = try boundedDates(args)
            event.calendar = try calendar(args["calendarId"] as? String, type: .event, writable: true)
            event.title = try string(args, "title"); event.startDate = start; event.endDate = end
            event.notes = args["notes"] as? String; event.location = args["location"] as? String; event.isAllDay = args["allDay"] as? Bool ?? false
            if let zone = args["timeZone"] as? String { guard let tz = TimeZone(identifier: zone) else { try fail("INVALID_ARGUMENT", "Unknown timezone.") }; event.timeZone = tz }
            writeStarted = true; try store.save(event, span: .thisEvent, commit: true)
            return ["created": true, "event": eventValue(event)]
        case "mac_calendar_update":
            let event = try selectedEvent(args); try requireGuard(args, current: eventValue(event))
            if let value = args["title"] as? String { event.title = value }
            if let value = args["notes"] as? String { event.notes = value }
            if let value = args["location"] as? String { event.location = value }
            if let value = args["start"] as? String { event.startDate = try parseDate(value) }
            if let value = args["end"] as? String { event.endDate = try parseDate(value) }
            guard event.endDate > event.startDate, event.endDate.timeIntervalSince(event.startDate) <= 366 * 86400 else { try fail("INVALID_ARGUMENT", "The resulting event interval is invalid.") }
            writeStarted = true; try store.save(event, span: .thisEvent, commit: true)
            return ["updated": true, "scope": "thisEvent", "event": eventValue(event)]
        case "mac_reminders_list":
            let calendars = try selectedCalendars(args, key: "listIds", type: .reminder)
            let completed = args["completed"] as? Bool ?? false
            let predicate = completed ? store.predicateForCompletedReminders(withCompletionDateStarting: nil, ending: nil, calendars: calendars) : store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: calendars)
            let reminders: [EKReminder] = await withCheckedContinuation { continuation in store.fetchReminders(matching: predicate) { continuation.resume(returning: $0 ?? []) } }
            let query = args["query"] as? String ?? ""
            let filtered = reminders.filter { query.isEmpty || ($0.title ?? "").localizedCaseInsensitiveContains(query) }.sorted { ($0.title ?? "") < ($1.title ?? "") }
            return ["items": filtered.prefix(maximum).map(reminderValue), "truncated": filtered.count > maximum, "matched": filtered.count]
        case "mac_reminders_create":
            let item = EKReminder(eventStore: store); item.calendar = try calendar(args["listId"] as? String, type: .reminder, writable: true)
            item.title = try string(args, "title"); item.notes = args["notes"] as? String
            if let due = args["due"] as? String {
                var calendar = Calendar(identifier: .gregorian)
                if let zone = args["timeZone"] as? String { guard let tz = TimeZone(identifier: zone) else { try fail("INVALID_ARGUMENT", "Unknown timezone.") }; calendar.timeZone = tz }
                item.dueDateComponents = calendar.dateComponents([.calendar, .timeZone, .year, .month, .day, .hour, .minute, .second], from: try parseDate(due))
            }
            writeStarted = true; try store.save(item, commit: true)
            return ["created": true, "reminder": reminderValue(item)]
        case "mac_reminders_complete":
            let item = try selectedReminder(args); try requireGuard(args, current: reminderValue(item))
            if item.isCompleted { return ["changed": false, "reminder": reminderValue(item)] }
            item.isCompleted = true; writeStarted = true; try store.save(item, commit: true)
            return ["changed": true, "reminder": reminderValue(item)]
        default: try fail("UNKNOWN_TOOL", "Unsupported EventKit operation.")
        }
    }
}

// Fixed program; every user-controlled value is decoded from stdin JSON, never interpolated into this source.
let automationScript = #"""
ObjC.import('Foundation');
function run() {
  var writeStarted = false;
  function die(code, message) { var e = new Error(message); e.code = code; throw e; }
  function text(v) { return v == null ? '' : String(v); }
  function iso(d) { return d ? new Date(d).toISOString() : ''; }
  function plainHTML(s) { return text(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\r\n|\r|\n/g, '<br>'); }
  function exact(collection, id) { var found = collection.byId(id); if (!found.exists()) die('NOT_FOUND', 'The exact object no longer exists.'); return found; }
  function stable(v) { if(Array.isArray(v))return v.map(stable); if(v&&typeof v==='object'){var o={};Object.keys(v).sort().forEach(function(k){o[k]=stable(v[k]);});return o;}return v; }
  function same(a, b) { return JSON.stringify(stable(a)) === JSON.stringify(stable(b)); }
  function bounded(s, max) { return text(s).slice(0, max || 20000); }
  function checkGuard(a, current) { if (!a._guard || !same(a._guard, current)) die('STALE_OBJECT', 'The approved content changed. Read it and ask for approval again.'); }
  function noteInfo(n, withBody) {
    var locked = n.passwordProtected();
    var value = {noteId:text(n.id()), title:bounded(n.name(),1000), modifiedAt:iso(n.modificationDate()), createdAt:iso(n.creationDate()), locked:locked, shared:n.shared()};
    if (withBody) {
      if (locked) die('LOCKED_NOTE', 'Unlock this note in Notes before reading it.');
      var body = text(n.plaintext()); value.body = bounded(body); value.contentTruncated = body.length > 20000;
    }
    return value;
  }
  function appendable(n,a) {
    var value = noteInfo(n,true);
    if (value.modifiedAt !== a.expectedModifiedAt) die('STALE_OBJECT','This note changed. Read it again.');
    if (value.shared) die('SHARED_NOTE_UNSUPPORTED','Append to shared notes in Notes itself.');
    var body = text(n.body());
    if (n.attachments.length || /<(?:table|object|img|audio|video)|Apple-dash-list|Apple-checklist|data-checked|checklist/i.test(body)) die('RICH_NOTE_UNSUPPORTED','This note contains attachments or complex rich content; append in Notes to preserve it.');
    if (body.length > 100000 || value.contentTruncated) die('CONTENT_TOO_LONG','This note is too long to review and append safely.');
    return {preview:{current:value, append:a.text}, guard:{noteId:value.noteId, modifiedAt:value.modifiedAt, body:body}};
  }
  function addresses(list) { var out=[]; for(var i=0;i<list.length;i++) out.push(text(list[i].address())); return out; }
  function draftInfo(app,d) {
    var content=text(d.content()), attachmentCount=d.content.attachments.length;
    if(content.length>20000) die('CONTENT_TOO_LONG','This draft is too long for complete review; send it in Mail.');
    return {draftId:text(d.id()), sender:text(d.sender()), to:addresses(d.toRecipients), cc:addresses(d.ccRecipients), bcc:addresses(d.bccRecipients), subject:text(d.subject()), body:content, attachmentCount:attachmentCount, automaticCcSelf:app.alwaysCcMyself(), automaticBccSelf:app.alwaysBccMyself()};
  }
  function box(app,name) { if(name==='sent')return app.sentMailbox; if(name==='drafts')return app.draftsMailbox; return app.inbox; }
  function messageInfo(m,mailbox,withBody) {
    var value={messageId:text(m.id()), mailbox:mailbox, subject:bounded(m.subject(),1000), sender:bounded(m.sender(),1000), receivedAt:iso(m.dateReceived()), sentAt:iso(m.dateSent()), internetMessageId:text(m.messageId()), read:m.readStatus()};
    if(withBody){var body=text(m.content());value.body=bounded(body);value.contentTruncated=body.length>20000;value.to=addresses(m.toRecipients);value.cc=addresses(m.ccRecipients);}
    return value;
  }
  try {
    var data=$.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    var raw=ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data,$.NSUTF8StringEncoding));
    var request=JSON.parse(raw), name=request.name, a=request.args || {}, result;
    if(name==='__selftest') return JSON.stringify({ok:true,result:{text:a.text,html:plainHTML(a.text)}});
    var tool=name==='_prepare'?a.tool:name;
    var p=name==='_prepare'?a.arguments:a;
    if(tool.indexOf('mac_notes_')===0 || (name==='mac_request_access'&&a.resource==='notes')) {
      var notes=Application('com.apple.Notes');
      if(name==='mac_request_access') result={resource:'notes',granted:true,application:notes.name()};
      else if(name==='_prepare') result=appendable(exact(notes.notes,p.noteId),p);
      else if(name==='mac_notes_search') {
        var items=[], total=notes.notes.length, count=Math.min(total,1000), needle=text(a.query).toLocaleLowerCase(), maximum=a.limit||30;
        for(var i=0;i<count;i++){var n=notes.notes[i];if(!needle||text(n.name()).toLocaleLowerCase().indexOf(needle)!==-1){items.push(noteInfo(n,false));if(items.length>=maximum)break;}}
        result={items:items,scanned:Math.min(i+1,count),truncated:i+1<total,scanLimit:1000};
      } else if(name==='mac_notes_read') result={note:noteInfo(exact(notes.notes,a.noteId),true)};
      else if(name==='mac_notes_create') {
        var folder=notes.defaultAccount().defaultFolder();
        var note=notes.Note({body:'<div><b>'+plainHTML(a.title)+'</b></div><div>'+plainHTML(a.body)+'</div>'});
        writeStarted=true;folder.notes.push(note);result={created:true,note:noteInfo(note,true)};
      } else if(name==='mac_notes_append') {
        var n=exact(notes.notes,a.noteId), prepared=appendable(n,a);checkGuard(a,prepared.guard);
        writeStarted=true;n.body=prepared.guard.body+'<div>'+plainHTML(a.text)+'</div>';
        result={appended:true,note:noteInfo(n,true)};
      } else die('UNKNOWN_TOOL','Unsupported Notes operation.');
    } else if(tool.indexOf('mac_mail_')===0 || name==='_mail_inbox_metadata' || (name==='mac_request_access'&&a.resource==='mail')) {
      var mail=Application('com.apple.mail');
      if(name==='mac_request_access') result={resource:'mail',granted:true,application:mail.name()};
      else if(name==='_prepare') {
        if(tool!=='mac_mail_send_draft')die('UNKNOWN_TOOL','Unsupported Mail preparation.');
        var d=exact(mail.outgoingMessages,Number(p.draftId)), snapshot=draftInfo(mail,d);
        if(!snapshot.to.length)die('INVALID_DRAFT','Draft has no To recipients.');
        if(snapshot.attachmentCount)die('ATTACHMENTS_UNSUPPORTED','Send drafts with attachments in Mail itself.');
        result={preview:snapshot,guard:snapshot};
      } else if(name==='_mail_inbox_metadata') {
        var start=new Date(a.start),end=new Date(a.end);
        if(!(end>start)||end-start>366*86400000)die('INVALID_ARGUMENT','Invalid date range.');
        var matches=mail.inbox.messages.whose({_and:[{dateReceived:{_greaterThanEquals:start}},{dateReceived:{_lessThan:end}},{readStatus:false}]});
        var total=matches.length,count=Math.min(total,a.limit||30,100),items=[];
        for(var i=0;i<count;i++){
          var m=matches[i];
          items.push({messageId:text(m.id()),sender:bounded(m.sender(),1000),receivedAt:iso(m.dateReceived()),internetMessageId:bounded(m.messageId(),1000),read:false});
        }
        result={items:items,scanned:count,truncated:count<total,mailbox:'inbox'};
      } else if(name==='mac_mail_search') {
        var scope=a.mailbox||'inbox', start=new Date(a.start),end=new Date(a.end);
        if(!(end>start)||end-start>366*86400000)die('INVALID_ARGUMENT','Invalid date range.');
        var matches=box(mail,scope).messages.whose({_and:[{dateReceived:{_greaterThanEquals:start}},{dateReceived:{_lessThan:end}}]});
        var total=matches.length,count=Math.min(total,500),items=[],needle=text(a.query).toLocaleLowerCase(),maximum=a.limit||30;
        for(var i=0;i<count;i++){var m=matches[i],subject=text(m.subject()),sender=text(m.sender());if(!needle||(subject+'\n'+sender).toLocaleLowerCase().indexOf(needle)!==-1){items.push(messageInfo(m,scope,false));if(items.length>=maximum)break;}}
        result={items:items,scanned:Math.min(i+1,count),truncated:i+1<total,scanLimit:500,mailbox:scope};
      } else if(name==='mac_mail_read') {var scope=a.mailbox||'inbox';result={message:messageInfo(exact(box(mail,scope).messages,Number(a.messageId)),scope,true)};}
      else if(name==='mac_mail_create_draft') {
        var props={subject:a.subject,content:a.body,visible:false}; if(a.sender)props.sender=a.sender;
        var d=mail.OutgoingMessage(props);writeStarted=true;mail.outgoingMessages.push(d);
        a.to.forEach(function(address){d.toRecipients.push(mail.ToRecipient({address:address}));});
        (a.cc||[]).forEach(function(address){d.ccRecipients.push(mail.CcRecipient({address:address}));});
        (a.bcc||[]).forEach(function(address){d.bccRecipients.push(mail.BccRecipient({address:address}));});
        mail.save(d);result={created:true,saved:true,sent:false,draft:draftInfo(mail,d)};
      } else if(name==='mac_mail_read_draft') result={draft:draftInfo(mail,exact(mail.outgoingMessages,Number(a.draftId)))};
      else if(name==='mac_mail_send_draft') {
        var d=exact(mail.outgoingMessages,Number(a.draftId)),snapshot=draftInfo(mail,d);checkGuard(a,snapshot);
        if(!snapshot.to.length)die('INVALID_DRAFT','Draft has no To recipients.');
        if(snapshot.attachmentCount)die('ATTACHMENTS_UNSUPPORTED','Send drafts with attachments in Mail itself.');
        writeStarted=true;var submitted=mail.send(d);
        if(submitted!==true)die('SEND_NOT_CONFIRMED','Mail did not confirm submission; inspect Mail before retrying.');
        result={submitted:true,deliveryConfirmed:false,draftId:a.draftId,recipients:{to:snapshot.to,cc:snapshot.cc,bcc:snapshot.bcc},subject:snapshot.subject};
      } else die('UNKNOWN_TOOL','Unsupported Mail operation.');
    } else die('UNKNOWN_TOOL','Unsupported automation operation.');
    return JSON.stringify({ok:true,result:result});
  } catch(e) {
    var code=e.code||((e.errorNumber===-1743||e.number===-1743)?'PERMISSION_DENIED':'AUTOMATION_FAILED');
    return JSON.stringify({ok:false,error:{code:code,message:String(e.message||e),mayHaveChanged:writeStarted,outcome:writeStarted?'unknown':'failed'}});
  }
}
"""#

func runAutomation(_ request: [String: Any]) throws -> [String: Any] {
    let process = Process(), input = Pipe(), result = Pipe(), diagnostic = Pipe()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
    process.arguments = ["-l", "JavaScript", "-e", automationScript]
    process.standardInput = input; process.standardOutput = result; process.standardError = diagnostic
    try process.run()
    try input.fileHandleForWriting.write(contentsOf: JSONSerialization.data(withJSONObject: request, options: [.sortedKeys]))
    try input.fileHandleForWriting.close()
    let bytes = result.fileHandleForReading.readDataToEndOfFile()
    let errors = diagnostic.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationStatus == 0, let value = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else {
        try fail("AUTOMATION_FAILED", "Automation helper failed: \(cap(String(data: errors, encoding: .utf8), 1000))")
    }
    return value
}

@main struct MacToolsMain {
    @MainActor static func main() async {
        let tools = EventTools()
        var mutating = false
        do {
            let data = FileHandle.standardInput.readDataToEndOfFile()
            guard data.count <= 256000, let request = try JSONSerialization.jsonObject(with: data) as? [String: Any], let name = request["name"] as? String, let args = request["args"] as? [String: Any] else { try fail("INVALID_ARGUMENT", "Expected one bounded JSON request on stdin.") }
            if name == "mac_permissions" { output(["ok": true, "result": permissions()]); return }
            if name == "mac_request_access", let resource = args["resource"] as? String, ["notes", "mail"].contains(resource) {
                let bundleID = resource == "notes" ? "com.apple.Notes" : "com.apple.mail"
                // The parent has launched this application. Wait for its Apple Event endpoint.
                for _ in 0..<25 {
                    if !NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).isEmpty { break }
                    try await Task.sleep(for: .milliseconds(200))
                }
                let target = NSAppleEventDescriptor(bundleIdentifier: bundleID)
                let code = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, true)
                guard code == noErr else {
                    try fail(code == OSStatus(procNotFound) ? "APP_NOT_RUNNING" : "PERMISSION_DENIED",
                             "请在 Mac 完成应用启动并允许 JARVIS 自动化访问；系统返回 \(code)。")
                }
                output(["ok": true, "result": ["resource": resource, "granted": true]])
                return
            }
            if name == "mac_request_access", let resource = args["resource"] as? String, ["calendar", "reminders"].contains(resource) {
                try await tools.access(resource == "calendar" ? .event : .reminder)
                output(["ok": true, "result": ["resource": resource, "granted": true]]); return
            }
            if name == "_prepare", let tool = args["tool"] as? String, let arguments = args["arguments"] as? [String: Any], tool == "mac_calendar_update" || tool == "mac_reminders_complete" {
                output(["ok": true, "result": try await tools.prepare(tool, arguments)]); return
            }
            if name.hasPrefix("mac_calendar_") || name.hasPrefix("mac_reminders_") {
                let value = try await tools.execute(name, args); output(["ok": true, "result": value]); return
            }
            if name == "mac_wechat_files" {
                guard #available(macOS 14.0, *) else { try fail("UNSUPPORTED_OS", "微信窗口检索需要 macOS 14 或更新。") }
                _ = NSApplication.shared
                let rows = try await WeChatFiles.visible(day: try string(args, "day"), query: args["query"] as? String ?? "")
                output(["ok": true, "result": rows]); return
            }
            if name == "_mail_inbox_metadata" {
                let status = automationStatus("com.apple.mail")["status"] as? String
                if status == "appNotRunning" { try fail("MAIL_APP_NOT_RUNNING", "Open Mail to check for new messages.") }
                if status != "granted" { try fail("MAIL_PERMISSION_REQUIRED", "Mail automation access has not been granted.") }
            }
            mutating = ["mac_notes_create", "mac_notes_append", "mac_mail_create_draft", "mac_mail_send_draft"].contains(name)
            output(try runAutomation(request))
        } catch {
            let failure = error as? MacFailure
            output(["ok": false, "error": ["code": failure?.code ?? "MAC_FAILED", "message": failure?.message ?? error.localizedDescription,
                                              "mayHaveChanged": tools.writeStarted || mutating, "outcome": tools.writeStarted || mutating ? "unknown" : "failed"]])
        }
    }
}
