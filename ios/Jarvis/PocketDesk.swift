import Foundation
import Combine
import CoreText
import UIKit
import UserNotifications
import EventKit
import NaturalLanguage

struct PocketExpense {
    let project: PocketProject
    let merchant: String
    let code: String
    let cents: Int
    let origin: String
    let id = UUID().uuidString
    var label: String { "\(project.title)，\(merchant)，\(code) \(PocketMoney.display(cents,code:code))" }
}
struct PocketScene: Equatable {
    let name: String
    let shortcut: String
    var input = ""
    var readback: String {
        "运行场景「"+name+"」，快捷指令「"+shortcut+"」"+(input.isEmpty ? "" : "，传入原文「"+input+"」")
    }
}

@MainActor
final class PocketDesk: ObservableObject {
    let store: PocketStore
    @Published private(set) var revision = 0
    @Published private(set) var exports = [URL]()
    @Published var lastMap: URL?
    @Published private(set) var departure: PocketTravel.Departure?
    @Published var requestedScene: PocketScene?
    @Published var requestedExpense: PocketExpense?
    @Published var showDesk = false
    init(store: PocketStore) { self.store = store }

    // A reminder follows this exact destination when the user refreshes the estimate.
    func useRoute(_ journey:PocketTravel.Journey,project:PocketProject,destination:String) async -> String? {
        let center=UNUserNotificationCenter.current()
        let id=PocketTravel.Departure.identifier(projectID:project.id,destination:destination)
        let candidate=journey.leaveBy.flatMap { $0 > Date() ? PocketTravel.Departure(projectID:project.id,destination:destination,time:$0) : nil }
        lastMap=journey.link
        departure=candidate
        let requests=await center.pendingNotificationRequests()
        guard requests.contains(where:{$0.identifier==id}) else { return nil }
        guard let candidate else {
            center.removePendingNotificationRequests(withIdentifiers:[id])
            return "当前没有有效的未来估时，已移除这条路线的旧出发提醒。"
        }
        do { try await center.add(candidate.notification(now:.now)); return "已按新估时更新出发提醒。" }
        catch {
            center.removePendingNotificationRequests(withIdentifiers:[id])
            return "更新提醒失败，已撤下旧时间。"
        }
    }
    func scheduleDeparture() async throws -> String {
        guard let snapshot=departure, snapshot.projectID == (try store.current()).id else {
            throw Notice("请先指定到达时间并取得路线估时，再设置出发提醒。")
        }
        let center=UNUserNotificationCenter.current()
        guard try await center.requestAuthorization(options:[.alert]) else { throw Notice("请在 iPhone 设置里允许 JARVIS 通知。") }
        guard departure?.id == snapshot.id, departure?.time == snapshot.time else { throw Notice("路线已更新，请核对新的出发时间。") }
        try await center.add(snapshot.notification(now:.now))
        return "已设出发提醒 · "+snapshot.time.formatted()+" · "+snapshot.destination
    }
    func changed() { revision &+= 1 }
    @discardableResult func select(_ name:String) throws -> PocketProject {
        let project = try store.select(name); exports = []; lastMap = nil; departure = nil; requestedExpense=nil; changed(); return project
    }
    func addReading(_ reading:PocketReading, project:PocketProject) throws -> String {
        let saved = try store.save(project:project.id,kind:"source",title:reading.title,text:reading.body,origin:reading.digest)
        changed(); return saved ? "已存入「\(project.title)」：\(reading.title)" : "这份资料已在「\(project.title)」中。"
    }
    func expense(project:PocketProject,merchant:String,amount:String,code:String,source:String = "") throws -> PocketExpense {
        let title = merchant.trimmingCharacters(in:.whitespacesAndNewlines), currency = code.uppercased()
        guard !title.isEmpty,title.count <= 100 else { throw Notice("请填写不超过 100 字的支出用途。") }
        return .init(project:project,merchant:title,code:currency,cents:try PocketMoney.minor(amount,code:currency),origin:source)
    }
    func preparedExpense(_ args:[String:String],receipt:Bool) throws -> PocketExpense {
        let project=try store.current()
        guard receipt else {
            return try expense(project:project,merchant:args["title"] ?? "",amount:args["amount"] ?? "",code:args["currency"] ?? "")
        }
        guard let source=try store.cards(project.id).first(where:{$0.kind == "source"}) else { throw Notice("请先导入这张票据。") }
        let choices=PocketVision.clues(source.text).amounts
        let code=(args["currency"] ?? "").uppercased(), amount=args["amount"] ?? ""
        let selected=choices.filter { candidate in
            if code.isEmpty && amount.isEmpty { return true }
            guard code == candidate.0, let requested=try? PocketMoney.minor(amount,code:code) else { return false }
            return (try? PocketMoney.minor(candidate.1,code:code)) == requested
        }
        guard selected.count == 1, let candidate=selected.first else {
            let list=choices.prefix(8).map { $0.0+" "+$0.1 }.joined(separator:"、")
            throw Notice(list.isEmpty ? "「"+source.title+"」没有明确币种和金额，请手动记账。" : "请核对「"+source.title+"」要入账的金额和币种。原文候选："+list)
        }
        return try expense(project:project,merchant:String(source.title.prefix(100)),amount:candidate.1,code:candidate.0,source:source.id)
    }

    func record(_ expense:PocketExpense) throws -> String {
        let inserted = try store.save(project:expense.project.id,kind:"expense",title:expense.merchant,currency:expense.code,cents:expense.cents,origin:expense.origin,id:expense.id)
        changed()
        return inserted ? "已记入「\(expense.project.title)」：\(expense.merchant) · \(expense.code) \(PocketMoney.display(expense.cents,code:expense.code))。" : "这笔支出已经记过。"
    }

    static func terms(_ query:String) -> [String] {
        let input = query.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !input.isEmpty else { return [] }
        let tokenizer = NLTokenizer(unit:.word); tokenizer.string = input
        let ignore: Set<String> = ["请","帮","我","帮我","查","找","查找","一下","资料","档案","哪里","哪个","多少","什么","有","里","了","的","在","是","和","吗","请问","哪","the","is","what","of","in"]
        var words = [input]
        tokenizer.enumerateTokens(in:input.startIndex..<input.endIndex) { range,_ in
            let word = String(input[range])
            if !ignore.contains(word.lowercased()) && word.count > 1 && !words.contains(word) { words.append(word) }
            return words.count < 20
        }
        if input.contains("截止") || input.contains("交付") { words += ["deadline","due","截止","交付"] }
        if input.contains("地点") || input.contains("地址") { words += ["地址","地点","venue","location","address"] }
        return words
    }
    static func evidence(_ query:String,cards:[PocketCard]) -> String {
        let keys = terms(query)
        guard !keys.isEmpty else { return "请给出要查的主题，例如「交付截止」或「见面地址」。" }
        var hits = [(Int,Int,String)]()
        for (index,c) in cards.enumerated() where ["source","note","trip","todo"].contains(c.kind) {
            var page = ""
            for line in ([c.title]+c.text.components(separatedBy:.newlines)) where !line.isEmpty {
                if line.range(of:#"^第 \d+ 页$"#,options:.regularExpression) != nil { page=" · "+line; continue }
                let score = keys.reduce(0) { $0 + (line.localizedCaseInsensitiveContains($1) ? min(20,$1.count)+1 : 0) }
                if score > 0 { hits.append((score,index,"【\(c.title)\(page)】\(line.prefix(380))")) }
            }
        }
        let sorted = hits.sorted { $0.0 == $1.0 ? $0.1 < $1.1 : $0.0 > $1.0 }
        var seen = Set<String>()
        let best = sorted.filter { seen.insert($0.2).inserted }.prefix(7)
        return best.isEmpty ? "当前档案没有匹配原文。可以换个关键词，或先拍照、导入资料。" : best.map { $0.2 }.joined(separator:"\n")
    }
    static func packet(project:PocketProject,cards:[PocketCard],agenda:String? = nil) -> String {
        var lines = [project.title+" · 行动资料包",Date.now.formatted(),""]
        if let agenda { lines += ["关联日程",agenda,""] }
        let todos = cards.filter { $0.kind == "todo" }
        lines += ["行动清单"] + (todos.isEmpty ? ["暂无清单事项。"] : todos.map { ($0.done ? "☑ " : "□ ")+$0.title })
        let trips = cards.filter { $0.kind == "trip" }
        if !trips.isEmpty { lines += ["","出行方案"] + trips.map { $0.title+"\n"+$0.text } }
        lines += ["","费用小计",PocketMoney.totals(cards)]
        for c in cards where c.kind=="expense" { lines.append("\(c.title) · \(c.currency) \(PocketMoney.display(c.cents,code:c.currency))") }
        for c in cards where ["note","source"].contains(c.kind) {
            lines += ["","【"+c.title+"】",String(c.text.prefix(1400)) + (c.text.count > 1400 ? "\n（节选，完整内容保存在档案中）" : "")]
        }
        return lines.joined(separator:"\n")
    }
    static func csv(_ cards:[PocketCard]) -> String {
        func cell(_ value:String) -> String {
            let trimmed = value.trimmingCharacters(in:.whitespacesAndNewlines)
            let safe = trimmed.first.map { "=+-@".contains($0) } == true || value.hasPrefix("\t") || value.hasPrefix("\r") ? "'"+value : value
            return "\"" + safe.replacingOccurrences(of:"\"",with:"\"\"") + "\""
        }
        return "\u{feff}日期,用途,币种,金额\r\n" + cards.filter { $0.kind == "expense" }.map {
            [cell($0.created.ISO8601Format()),cell($0.title),cell($0.currency),PocketMoney.display($0.cents,code:$0.currency)].joined(separator:",")
        }.joined(separator:"\r\n")
    }
    static func pdf(_ value:String) throws -> Data {
        let rect = CGRect(x:0,y:0,width:595,height:842), content = CGRect(x:42,y:45,width:511,height:751)
        let bounded = value.count > 90_000 ? String(value.prefix(90_000))+"\n（资料较长，后续内容请在档案中查看）" : value
        let rich = NSAttributedString(string:bounded,attributes:[.font:UIFont.systemFont(ofSize:13)])
        let frames = CTFramesetterCreateWithAttributedString(rich)
        let path = CGPath(rect:content,transform:nil)
        var cursor = 0
        let data = UIGraphicsPDFRenderer(bounds:rect).pdfData { canvas in
            while cursor < rich.length {
                canvas.beginPage()
                let context = canvas.cgContext
                context.saveGState(); context.translateBy(x:0,y:rect.height); context.scaleBy(x:1,y:-1); context.textMatrix = .identity
                let frame = CTFramesetterCreateFrame(frames,CFRange(location:cursor,length:0),path,nil)
                CTFrameDraw(frame,context); context.restoreGState()
                let consumed = CTFrameGetVisibleStringRange(frame).length
                guard consumed > 0 else { break }; cursor += consumed
            }
        }
        guard cursor == rich.length else { throw Notice("PDF 排版失败，请缩短单条记录后重试。") }
        return data
    }
    func export(project:PocketProject,cards:[PocketCard],agenda:String? = nil) throws -> String {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("JarvisExports",isDirectory:true)
        try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true,attributes:[.protectionKey:FileProtectionType.complete])
        for folder in try FileManager.default.contentsOfDirectory(at:root,includingPropertiesForKeys:[.creationDateKey]) {
            if let at = try? folder.resourceValues(forKeys:[.creationDateKey]).creationDate, Date.now.timeIntervalSince(at)>86400 { try? FileManager.default.removeItem(at:folder) }
        }
        let dir = root.appendingPathComponent(UUID().uuidString,isDirectory:true)
        try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:true)
        let safe = project.title.components(separatedBy:CharacterSet(charactersIn:"/\\:.").union(.controlCharacters)).joined(separator:"-")
        let pdfURL = dir.appendingPathComponent(safe+"-行动资料.pdf"), csvURL = dir.appendingPathComponent(safe+"-费用.csv")
        try Self.pdf(Self.packet(project:project,cards:cards,agenda:agenda)).write(to:pdfURL,options:[.atomic,.completeFileProtection])
        try Data(Self.csv(cards).utf8).write(to:csvURL,options:[.atomic,.completeFileProtection])
        exports=[pdfURL,csvURL]; changed()
        return "已生成「\(pdfURL.lastPathComponent)」和「\(csvURL.lastPathComponent)」。到「随身行动台」可以预览或存到文件。"
    }

    func execute(_ command:PhoneCommand,tools:PhoneDailyTools) async throws -> String {
        let args = command.args, project = try store.current(), q = args["query"] ?? ""
        switch command.service {
        case "departure_notice": return try await scheduleDeparture()
        case "visit": return try await visit(args,tools:tools)
        case "analysis": return try await findings(store.cards(project.id),title:q)
        case "compare": return try Self.compare(store.cards(project.id))
        case "project":
            let next = try select(q); return "当前档案 · "+next.title
        case "note","checklist":
            let text = q.trimmingCharacters(in:.whitespacesAndNewlines)
            guard !text.isEmpty,text.count <= 2500, command.service != "checklist" || text.count <= 200 else { throw Notice("请说具体事项，清单单项最多 200 字。") }
            let kind = command.service == "note" ? "note" : "todo"
            try store.save(project:project.id,kind:kind,title:String(text.prefix(kind == "todo" ? 200 : 42)),text:kind == "note" ? text : "")
            changed(); return "已保存到「\(project.title)」。"
        case "lookup": return Self.evidence(q,cards:try store.cards(project.id))
        case "expenses": return "\(project.title) · 支出\n"+PocketMoney.totals(try store.cards(project.id))
        case "expense","receipt_expense":
            guard requestedExpense == nil else { throw Notice("还有一笔支出等待核对。") }
            requestedExpense = try preparedExpense(args,receipt:command.service == "receipt_expense")
            showDesk = true; return "已准备支出，请在行动台核对用途、币种和金额再入账。"
        case "packet","export":
            let cards = try store.cards(project.id)
            var agenda: String?
            if project.id != "personal", EKEventStore.authorizationStatus(for:.event) == .fullAccess {
                let now = Date(), end = Calendar.current.date(byAdding:.day,value:7,to:now)!
                let events = try await tools.eventsBetween(start:now.ISO8601Format(),end:end.ISO8601Format(),matching:project.title)
                agenda = events.isEmpty ? "未来七天暂无标题匹配的日程。" : events.prefix(6).map { "\($0.startDate.formatted()) · \($0.title ?? "") · \($0.location ?? "")" }.joined(separator:"\n")
            }
            if command.service == "export" { return try export(project:project,cards:cards,agenda:agenda) }
            return String(Self.packet(project:project,cards:cards,agenda:agenda).prefix(9000))
        case "trip","next_trip":
            var destination = args["destination"] ?? ""
            var arrival = args["start"].flatMap(jarvisDate)
            if args["start"] != nil && arrival == nil { throw Notice("到达时间无法识别。") }
            if command.service == "next_trip" {
                let now = Date(), end = Calendar.current.date(byAdding:.day,value:2,to:now)!
                let events = try await tools.eventsBetween(start:now.ISO8601Format(),end:end.ISO8601Format(),limit:nil)
                guard let event = events.first(where:{ !$0.isAllDay && $0.status != .canceled && $0.startDate >= now && !($0.location ?? "").trimmingCharacters(in:.whitespacesAndNewlines).isEmpty }) else {
                    throw Notice("未来两天没有带地点的待赴日程。可以直接提供目的地。")
                }
                destination=event.location ?? ""; arrival=event.startDate
            }
            let route = try await PocketTravel.journey(from:args["origin"] ?? PocketTravel.authorizedOrigin,to:destination,mode:args["mode"] ?? "步行",arrive:arrival)
            guard try store.current().id == project.id else { throw Notice("档案已切换，请在目标档案重新规划。") }
            try store.save(project:project.id,kind:"trip",title:String(destination.prefix(200)),text:route.text+"\n"+route.link.absoluteString)
            let reminder = await useRoute(route,project:project,destination:destination); changed()
            return [route.text,route.link.absoluteString,reminder].compactMap { $0 }.joined(separator:"\n")
        case "zones": return try PocketTravel.convert(args["time"] ?? "",from:args["origin"] ?? "",to:args["destination"] ?? "")
        case "device": return PocketTravel.device()
        case "scenes": return try store.scenes().map { $0.0+" → "+$0.1 }.joined(separator:"\n").nonempty ?? "尚未绑定生活场景。可在「随身行动台 → 生活场景」绑定自己的快捷指令。"
        case "scene":
            guard requestedScene == nil else { throw Notice("已有生活场景等待确认。") }
            requestedScene = try scene(q, input: args["input"] ?? ""); showDesk = true; return "请在行动台核对场景后运行。"
        default: throw Notice("当前手机技能不支持该请求。")
        }
    }
    func scene(_ name:String, input:String = "") throws -> PocketScene {
        guard input.count <= 400, !input.contains("\0") else { throw Notice("场景输入请控制在 400 字以内。") }
        guard let target = try store.scene(name) else { throw Notice("还没有绑定名为「\(name)」的生活场景。") }
        return .init(name:name,shortcut:target,input:input)
    }
    func sceneURL(_ saved:PocketScene) throws -> URL {
        guard try scene(saved.name, input:saved.input) == saved else { throw Notice("此场景的快捷指令已经变更，请重新确认。") }
        var url=URLComponents(string:"shortcuts://run-shortcut")!
        url.queryItems=[.init(name:"name",value:saved.shortcut)]
        if !saved.input.isEmpty {
            url.queryItems?.append(contentsOf:[.init(name:"input",value:"text"),.init(name:"text",value:saved.input)])
        }
        guard let result=url.url else { throw Notice("无法打开快捷指令。") }; return result
    }
    static let services: Set<String> = ["visit","departure_notice","analysis","compare","project","note","checklist","lookup","expenses","expense","receipt_expense","packet","export","trip","next_trip","zones","device","scenes","scene"]
}

private extension String { var nonempty:String? { isEmpty ? nil : self } }
