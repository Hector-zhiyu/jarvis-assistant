import Foundation
import AppIntents
import Contacts
import EventKit
import UIKit

struct ButlerProposal {
    enum Kind: String, Codable { case sms, email, call, reminder, event, watch, scene, expense, cart }
    let kind: Kind
    var to = ""
    var contact = ""
    var title = ""
    var body = ""
    var start: Date?
    var end: Date?
    var needsFreeSlot = false
    var expense: PocketExpense?
    var scene: PocketScene?
    var cart: CartChoice?

    var confirmation: String { kind == .cart ? "确认加购" : kind == .scene ? "确认运行" : kind == .expense ? "确认入账" : kind == .call ? "确认拨打" : kind == .sms || kind == .email ? "确认发送" : "确认保存" }
    static func spokenTime(_ date: Date) -> String {
        let parts = Calendar.current.dateComponents([.year,.month,.day,.hour,.minute],from:date)
        return "\(parts.year!)年\(parts.month!)月\(parts.day!)日\(parts.hour!)点" + (parts.minute == 0 ? "整" : "\(parts.minute!)分")
    }
    var summary: String {
        let address = contact.isEmpty ? to : "\(contact)，\(to)"
        switch kind {
        case .scene,.expense,.watch,.cart: return title
        case .call: return "拨电话给\(address)"
        case .sms: return "发短信给\(address)，内容是\(body)"
        case .email: return "发邮件给\(address)，主题是\(title)，内容是\(body)"
        case .reminder: return "添加提醒「\(title)」" + (start.map{"，\(Self.spokenTime($0))"} ?? "，无到期时间")
        case .event: return "保存日程「\(title)」，\(start.map(Self.spokenTime) ?? "") 至 \(end.map(Self.spokenTime) ?? "")" + (body.isEmpty ? "" : "，备注是\(body)")
        }
    }
    var isCommunication: Bool { [.call, .sms, .email].contains(kind) }

    var preview: String {
        if isCommunication {
            // End on the material field so an immediate spoken answer does not cut off a trailing prompt.
            let address = contact.isEmpty ? to : "\(contact)，\(to)"
            let words: String
            switch kind {
            case .call: words = contact.isEmpty ? "要拨这个号码吗？\(to)。" : "要打给\(contact)吗？号码是\(to)。"
            case .sms: words = "要给\(address)发这条短信吗？\(body)。"
            default: words = "要给\(address)发这封邮件吗？主题是\(title)，正文是\(body)。"
            }
            return "只读这一遍：“\(words)”号码逐位读，读完即停，等待用户答复。"
        }
        return "请逐字读回下列内容，然后问是否\(confirmation)，等用户下一轮回答。\n\(summary)。要\(confirmation)吗？也可以说取消。"
    }
}

@MainActor
final class ButlerApproval {
    private struct Pending {
        let value: ButlerProposal
        let turn: LiveUserTurn
        let expires: TimeInterval
        var readBack = false
    }
    private var pending: Pending?
    private var canceledTurn: (UUID,Int)?
    private var lastConfirmed: (value: ButlerProposal, turn: LiveUserTurn, expires: TimeInterval)?
    func clear() { pending = nil; canceledTurn = nil; lastConfirmed = nil }
    private let cancellations = ["取消","算了","不要发","别发","别发了","不要打","别打了","别拨了","不打了","不发了","先不发","先别打","取消发送","取消保存","取消拨打","不用了"]
    enum CommunicationReply {
        case execute(ButlerProposal)
        case say(String)
    }
    func hasCommunication(session: UUID, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
        if let p = pending { return p.turn.session == session && p.value.isCommunication && now < p.expires }
        return lastConfirmed.map { $0.turn.session == session && now < $0.expires } ?? false
    }
    /// Only the final transcript of a later user turn can claim the frozen proposal.
    func communicationReply(to turn: LiveUserTurn, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> CommunicationReply? {
        if pending == nil, let previous = lastConfirmed {
            guard previous.turn.session == turn.session, now < previous.expires,
                  accepts(turn.text,for:previous.value,allowAcknowledgement:false) else { lastConfirmed = nil; return nil }
            return .say("刚才的确认已经处理，请以系统回执为准。")
        }
        guard let p = pending, p.value.isCommunication, p.turn.session == turn.session,
              turn.index > p.turn.index else { return nil }
        guard now < p.expires else { clear(); return nil }
        let answer = normalize(turn.text)
        if cancellations.contains(answer) { clear(); return .say("已取消。") }
        guard accepts(turn.text, for:p.value) else { return nil }
        guard p.readBack else { return .say("刚才的核对还没读完。" + p.value.preview) }
        clear()
        lastConfirmed = (p.value,turn,now+30)
        return .execute(p.value)
    }

    private func accepts(_ text: String, for proposal: ButlerProposal, allowAcknowledgement: Bool = true) -> Bool {
        let words = normalize(text)
        guard proposal.isCommunication else { return allowed(proposal).contains(words) }
        // Keep the entire utterance anchored. Quoting, negating, or changing the target is a new request.
        guard text.rangeOfCharacter(from:CharacterSet(charactersIn:"？?“”‘’「」『』")) == nil else { return false }
        if ["对","对的","好","好的","是的","可以","行","没错","嗯对","嗯好","没问题","确认"].contains(words) { return allowAcknowledgement }
        let reply = words.replacingOccurrences(of:#"^(?:嗯|好的|好|对的|对|是的|可以|行|那就|就|请|现在|帮我|你)*"#,
                                                with:"",options:.regularExpression)
        return allowed(proposal).contains(reply)
    }
    private func allowed(_ p: ButlerProposal) -> [String] {
        let extra: [String]
        switch p.kind {
        case .sms,.email:
            extra = ["发","发送","发吧","发出去","发出去吧","发这条","发送吧","发给他吧","发给她吧","给他发吧","给她发吧",
                     p.kind == .sms ? "发短信吧" : "发邮件吧"]
        case .cart: extra = ["加到购物车吧","确认加入购物车"]
        case .scene: extra = ["运行吧","执行吧"]
        case .expense: extra = ["记上吧","入账吧"]
        case .call: extra = ["打","拨","拨打","打吧","拨吧","拨打吧","打过去","打过去吧","拨过去","拨过去吧","拨出去","拨出去吧","打给他吧","打给她吧","给他打吧","给她打吧"]
        case .event,.reminder,.watch: extra = ["存吧","保存吧","就这样保存"]
        }
        return [p.confirmation,"请"+p.confirmation]+extra
    }
    func observeUser(_ turn: LiveUserTurn) {
        guard let p = pending, turn.session == p.turn.session, turn.index > p.turn.index else { return }
        let words = normalize(turn.text)
        if cancellations.contains(words) {
            clear(); canceledTurn = (turn.session,turn.index)
        } else if !accepts(turn.text, for:p.value) {
            // A correction starts a new proposal; even a later yes cannot approve the old version.
            clear()
        }
    }
    private func normalize(_ text: String) -> String {
        text.lowercased().components(separatedBy:CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters)).joined()
    }
    func prepare(_ value: ButlerProposal, turn: LiveUserTurn, now: TimeInterval = ProcessInfo.processInfo.systemUptime) throws -> String {
        if let p = pending, now < p.expires, p.turn.session == turn.session {
            if turn.index == p.turn.index, value.kind == p.value.kind, value.summary == p.value.summary { return p.value.preview }
            throw Notice("已有一项等待确认。说「取消」可丢弃，然后再提出新请求。" + p.value.preview)
        }
        lastConfirmed = nil
        pending = Pending(value:value,turn:turn,expires:now+120)
        return value.preview
    }
    private func readbackContainsAddress(_ text: String, value: ButlerProposal) -> Bool {
        var spoken = text.folding(options:[.widthInsensitive,.caseInsensitive],locale:Locale(identifier:"en_US_POSIX"))
        if value.kind == .email {
            for (word, token) in [("艾特","@"),(" at ","@"),("点","."),
                                  (" dot ","."),("下划线","_"),("加号","+"),("连字符","-")] {
                spoken = spoken.replacingOccurrences(of:word,with:token)
            }
            let address = NSRegularExpression.escapedPattern(for:value.to.lowercased())
            return spoken.replacingOccurrences(of:" ",with:"")
                .range(of:"(?<![a-z0-9._%+@-])" + address + "(?![a-z0-9_@-]|\\.[a-z0-9])",options:.regularExpression) != nil
        }
        let digits = ["零":"0","〇":"0","一":"1","幺":"1","二":"2","两":"2","三":"3","四":"4",
                      "五":"5","六":"6","七":"7","八":"8","九":"9","加号":"+","加":"+","plus ":"+"]
        for (word, digit) in digits.sorted(by:{ $0.key.count > $1.key.count }) {
            spoken = spoken.replacingOccurrences(of:word,with:digit)
        }
        // Ignore pauses between digits, while rejecting numbers with an extra leading/trailing digit.
        let separator = #"[\s()（）,，、.。·\-]*"#
        let pattern = #"[+]?[0-9](?:"# + separator + #"[0-9])*"#
        guard let regex = try? NSRegularExpression(pattern:pattern) else { return false }
        return regex.matches(in:spoken,range:NSRange(spoken.startIndex...,in:spoken)).contains { match in
            guard let range = Range(match.range,in:spoken) else { return false }
            return spoken[range].filter { $0.isNumber || $0 == "+" } == value.to
        }
    }

    func heardReadback(_ text: String, session: UUID) {
        guard let p = pending, p.turn.session == session else { return }
        let heard = normalize(text)
        if p.value.isCommunication {
            let value = p.value
            let fields = [value.contact,value.title,value.body].filter { !$0.isEmpty }
            if readbackContainsAddress(text,value:value),
               fields.allSatisfy({ heard.contains(normalize($0)) }) { pending?.readBack = true }
            return
        }
        let fields = [p.value.to,p.value.contact,p.value.title,p.value.body].filter { !$0.isEmpty }
        let times = [p.value.start,p.value.end].compactMap { $0 }.map(ButlerProposal.spokenTime)
        if (fields + times).allSatisfy({ heard.contains(normalize($0)) }), heard.contains(p.value.confirmation) {
            pending?.readBack = true
        }
    }
    func decide(turn: LiveUserTurn, now: TimeInterval = ProcessInfo.processInfo.systemUptime) throws -> ButlerProposal? {
        if let canceledTurn, canceledTurn.0 == turn.session, canceledTurn.1 == turn.index { clear(); return nil }
        guard let p = pending, p.turn.session == turn.session, now < p.expires else {
            clear(); throw Notice("当前没有有效的待确认操作，请重新提出请求。")
        }
        guard turn.index > p.turn.index else { throw Notice("等用户在下一轮明确确认。") }
        let answer = normalize(turn.text)
        if cancellations.contains(answer) { clear(); return nil }
        guard p.readBack, accepts(turn.text, for:p.value) else {
            throw Notice("还未执行。"+p.value.preview)
        }
        clear()
        return p.value
    }
}

struct ConfirmedCommunication: Codable {
    let ticket: UUID
    let kind: ButlerProposal.Kind
    let expires: Date
    let to: String
    let title: String
    let body: String
}

@MainActor
enum CommunicationHandoff {
    static func folder() throws -> URL {
        var root = try FileManager.default.url(for:.applicationSupportDirectory,in:.userDomainMask,appropriateFor:nil,create:true)
            .appendingPathComponent("JarvisConfirmed",isDirectory:true)
        try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true)
        var attributes = URLResourceValues(); attributes.isExcludedFromBackup = true
        try root.setResourceValues(attributes); return root
    }
    private static func file(_ ticket: UUID) throws -> URL { try folder().appendingPathComponent(ticket.uuidString) }
    static func issue(_ p: ButlerProposal, now: Date = .now) throws -> ConfirmedCommunication {
        guard [.sms,.email,.call].contains(p.kind) else { throw Notice("不支持的通信方式。") }
        let root = try folder()
        for url in try FileManager.default.contentsOfDirectory(at:root,includingPropertiesForKeys:[.contentModificationDateKey]) {
            if let date = try? url.resourceValues(forKeys:[.contentModificationDateKey]).contentModificationDate, now.timeIntervalSince(date)>180 {
                try? FileManager.default.removeItem(at:url)
            }
        }
        let item = ConfirmedCommunication(ticket:UUID(),kind:p.kind,expires:now.addingTimeInterval(75),to:p.to,title:p.title,body:p.body)
        try JSONEncoder().encode(item).write(to:file(item.ticket),options:[.atomic,.completeFileProtection])
        return item
    }
    static func wasClaimed(_ ticket: UUID) -> Bool {
        guard let path = try? file(ticket).appendingPathExtension("used") else { return false }; return FileManager.default.fileExists(atPath:path.path)
    }
    static func discard(_ ticket: UUID) { if let f = try? file(ticket) { try? FileManager.default.removeItem(at:f); try? FileManager.default.removeItem(at:f.appendingPathExtension("used")) } }
    static func take(_ raw: String, kind: ButlerProposal.Kind, now: Date = .now) throws -> String {
        guard let ticket = UUID(uuidString:raw) else { throw Notice("没有有效的语音授权。") }
        let url = try file(ticket)
        guard let data = try? Data(contentsOf:url), let item = try? JSONDecoder().decode(ConfirmedCommunication.self,from:data),
              item.ticket == ticket, item.kind == kind, now < item.expires else { throw Notice("授权无效或已过期。") }
        // Removal must succeed before returning any payload, including across processes.
        let used = url.appendingPathExtension("used")
        try FileManager.default.moveItem(at:url,to:used)
        try Data().write(to:used,options:[.atomic,.completeFileProtection])
        let payload = ["to":item.to,"title":item.title,"body":item.body]
        return String(decoding:try JSONEncoder().encode(payload),as:UTF8.self)
    }
    static func url(_ item: ConfirmedCommunication, receipt: UUID) throws -> URL {
        var parts = URLComponents(string:"shortcuts://x-callback-url/run-shortcut")!
        let name = item.kind == .call ? "JARVIS 拨打电话" : item.kind == .sms ? "JARVIS 发送短信" : "JARVIS 发送邮件"
        parts.queryItems = [.init(name:"name",value:name),.init(name:"input",value:"text"),.init(name:"text",value:item.ticket.uuidString)]
        for status in ["success","cancel","error"] {
            parts.queryItems?.append(.init(name:"x-"+status,value:"jarvis-assistant-voice://receipt/\(receipt.uuidString)/\(status)"))
        }
        guard let url = parts.url else { throw Notice("无法打开通信快捷指令。") }; return url
    }
}

struct TakeJarvisSMSIntent: AppIntent {
    static let title: LocalizedStringResource = "领取 JARVIS 已确认的短信"
    @Parameter(title:"授权编号") var ticket: String
    @MainActor func perform() async throws -> some IntentResult & ReturnsValue<String> {
        .result(value:try CommunicationHandoff.take(ticket,kind:.sms))
    }
}
struct TakeJarvisCallIntent: AppIntent {
    static let title: LocalizedStringResource = "领取 JARVIS 已确认的电话"
    @Parameter(title:"授权编号") var ticket: String
    @MainActor func perform() async throws -> some IntentResult & ReturnsValue<String> {
        .result(value:try CommunicationHandoff.take(ticket,kind:.call))
    }
}
struct TakeJarvisMailIntent: AppIntent {
    static let title: LocalizedStringResource = "领取 JARVIS 已确认的邮件"
    @Parameter(title:"授权编号") var ticket: String
    @MainActor func perform() async throws -> some IntentResult & ReturnsValue<String> {
        .result(value:try CommunicationHandoff.take(ticket,kind:.email))
    }
}

enum SpokenAddress {
    static func isEmail(_ text: String) -> Bool {
        text.range(of:#"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,63}$"#,options:.regularExpression) != nil
    }
    static func resolve(_ raw: String, email: Bool) async throws -> (String,String) {
        let name = raw.trimmingCharacters(in:.whitespacesAndNewlines)
        if email, isEmail(name) { return (name,"") }
        if !email, let number = PhoneCommand.dialNumber(name) ?? PhoneCommand.labeledDialNumber(name) { return (number,"") }
        if !email, name.contains("号码"), name.rangeOfCharacter(from:.decimalDigits) != nil {
            throw Notice("没有识别到唯一、完整的号码。请只说一个号码，国际号码从加号和国家代码开始。")
        }
        guard !name.isEmpty, name.count <= 64 else { throw Notice("请说一个完整的联系人姓名、号码或邮件地址。") }
        let store = CNContactStore()
        guard try await store.requestAccess(for:.contacts) else { throw Notice("无法访问通讯录，请直接说号码或邮箱。") }
        let props: [CNKeyDescriptor] = [CNContactFormatter.descriptorForRequiredKeys(for:.fullName),
            CNContactNicknameKey as CNKeyDescriptor, CNContactEmailAddressesKey as CNKeyDescriptor, CNContactPhoneNumbersKey as CNKeyDescriptor]
        // A Contacts name-predicate can omit a nickname or a name under a different display order.
        // Match across all contacts visible under the user's permission, counting every exact alias.
        func key(_ value: String) -> String {
            value.folding(options:[.caseInsensitive,.widthInsensitive],locale:.current)
                .components(separatedBy:.whitespacesAndNewlines).joined()
        }
        let requested = key(name)
        var matches = [CNContact]()
        try store.enumerateContacts(with:CNContactFetchRequest(keysToFetch:props)) { person, stop in
            let aliases = [person.nickname,person.givenName,person.givenName+person.familyName,
                           person.familyName+person.givenName,CNContactFormatter.string(from:person,style:.fullName) ?? ""]
            if aliases.contains(where:{ key($0) == requested }) {
                matches.append(person)
                if matches.count == 2 { stop.pointee = true }
            }
        }
        guard let person = matches.first else { throw Notice("通讯录中没有找到「\(name)」。请说完整姓名、号码或邮箱。") }
        guard matches.count == 1 else { throw Notice("通讯录有多个「\(name)」。请说完整姓名、号码或邮箱。") }
        let values = email ? person.emailAddresses.map { String($0.value) }.filter(isEmail) :
            person.phoneNumbers.compactMap { PhoneCommand.dialNumber($0.value.stringValue) }
        let distinct = Set(values)
        guard let value = distinct.first else { throw Notice("「\(name)」没有可用的\(email ? "邮件地址" : "号码")。请直接说地址或号码。") }
        guard distinct.count == 1 else {
            throw Notice("「\(name)」有多个\(email ? "邮箱" : "号码")：\(distinct.sorted().prefix(4).joined(separator:"、"))。请指明想用哪一个。")
        }
        return (value,name)
    }
}
