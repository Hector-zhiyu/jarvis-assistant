import Foundation
import FoundationModels

@available(iOS 26, macOS 26, *)
@Generable
private struct DailyRequestPlan {
    @Guide(.anyOf(["chat","photo_find","file_find","wechat_find","telegram_find","music_find","music_play","shop_search","shop_compare","project","lookup","analysis","compare","packet","export","expenses","expense","receipt_expense","note","checklist","visit","departure_notice","trip","next_trip","zones","device","scenes","scene","handover","agenda","focus","meeting","reports","briefing","calendar","event","reminders","inbox","messages","web","sms","email","call","weather"]))
    var service: String
    @Guide(description:"Query, city or subject filter, if explicitly requested.") var query: String?
    @Guide(description:"Explicit recipient verbatim. Never guess a phone number or email address.") var recipient: String?
    @Guide(description:"Requested focus duration in minutes, only for focus.") var minutes: Int?
    var origin: String?
    var destination: String?
    @Guide(description:"For trip and visit, one of 步行, 驾车, 公交.") var mode: String?
    @Guide(description:"Literal decimal expense amount if explicit; never infer a missing currency.") var amount: String?
    var currency: String?
    @Guide(description:"Original local date in yyyy-MM-dd HH:mm for timezone conversions.") var time: String?
    var title: String?
    var body: String?
    @Guide(description:"ISO8601 start including timezone, only when requested.") var start: String?
    @Guide(description:"ISO8601 end including timezone. Calendar reads end exclusively.") var end: String?
}

struct PhoneCommand: Equatable {
    static func resolve(_ text: String) async -> Self? {
        let lower = text.lowercased()
        if let app = Self.appsCommand(text) {return app}
        if let scoped = Self.pocketCommand(text) { return scoped }
        if ["mac", "电脑"].contains(where:lower.contains) { return nil }
        if let command = parse(text) { return command }
        let topics = ["图库","照片","相册","文件","微信","telegram","听歌","播放","音乐","购物","比价","拜访","票据","资料","收据","档案","费用","出行","路线","时区","场景","清单","会前","复盘","统筹","专注","冲突","日历","日程","安排","会议","待办","邮件","收件","来信","短信","消息","电话","联网","搜索","天气","email","calendar","schedule","call ","text ","search ","inbox","简报"]
        guard topics.contains(where:lower.contains),
              #available(iOS 26, macOS 26, *), SystemLanguageModel.default.availability == .available else { return nil }
        let planner = LanguageModelSession(instructions:"提取当前用户明确要求执行的一项手机操作。普通聊天、询问方法、引用消息、否定、明确指定 Mac 或多个冲突操作时选 chat。event 仅为系统日历草稿；涉及系统短信收件箱时不要假设可读取，messages 仅为 JARVIS 已导入消息。收件人必须原样取自用户输入。当前时间 \(Date().formatted(.iso8601))，本地时区 \(TimeZone.current.identifier)。")
        guard let plan = try? await planner.respond(to:text,generating:DailyRequestPlan.self).content,
              plan.service != "chat" else { return nil }
        var args: [String:String] = [:]
        if let recipient = plan.recipient {
            guard text.localizedCaseInsensitiveContains(recipient) else { return nil }
            args["to"] = recipient
        }
        args["title"] = plan.title
        args["body"] = plan.body
        args["query"] = plan.query
        if let minutes = plan.minutes { args["minutes"] = String(minutes) }
        args["origin"]=plan.origin; args["destination"]=plan.destination; args["mode"]=plan.mode
        args["amount"]=plan.amount; args["currency"]=plan.currency; args["time"]=plan.time
        args["start"] = plan.start
        args["end"] = plan.end
        return Self(service:plan.service,args:args)
    }

    var service: String
    var args: [String: String] = [:]

    // Only intercept complete requests. Everything else remains an ordinary chat.
    static func parse(_ input: String, now: Date = Date(), calendar: Calendar = .current) -> Self? {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        func parts(_ pattern: String) -> [String]? {
            guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
                  let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text))
            else { return nil }
            return (1..<match.numberOfRanges).map { i in
                Range(match.range(at: i), in: text).map { String(text[$0]).trimmingCharacters(in: .whitespacesAndNewlines) } ?? ""
            }
        }
        let lead = #"^(?:请|麻烦)?(?:帮我|给我)?\s*"#
        if let app = Self.appsCommand(text) {return app}
        if let phone = Self.pocketCommand(text) { return phone }
        if let plan = Self.butlerCommand(text, now:now, calendar:calendar) { return plan }
        if parts(lead + #"(?:生成|整理|给我一份|看看)?(?:今天的|今日|早间|晨间)简报[？?。]*$"#) != nil {
            return Self(service:"briefing")
        }
        if let p = parts(lead + #"(?:发|写)(?:条|一条|封|一封)?(短信|消息|邮件)给([^，,：:]+?)[，,：:]\s*(.*)$"#)
            ?? parts(lead + #"(?:发|写)(?:条|一条|封|一封)?(短信|消息|邮件)给([^，,：:\s]+)[，,：:\s]*(.*)$"#) {
            return Self(service:p[0] == "邮件" ? "email" : "sms",args:["to":p[1],"body":p[2]])
        }
        if let p = parts(lead + #"(?:联网查(?:一下|询)?|搜索(?:网页)?|上网查(?:一下)?|搜一下)[：:\s]*(.+)$"#) {
            return Self(service: "web", args: ["query":p[0]])
        }
        if let p = parts(lead + #"(?:查(?:一下|下|看)?|看看|列出)?(?:我(?:的)?)?(今天|明天|后天)?(?:我(?:的)?)?(?:的)?(?:日程|行程|日历|安排)(?:有(?:哪些|什么)|是什么)?[？?。！!]*$"#)
            ?? parts(lead + #"(今天|明天|后天)(?:我)?有(?:哪些|什么)(?:日程|安排|会议)[？?。！!]*$"#) {
            let base = calendar.startOfDay(for: now)
            let n = ["明天":1,"后天":2][p[0]] ?? 0
            guard let start = calendar.date(byAdding: .day, value: n, to: base),
                  let end = calendar.date(byAdding: .day, value: 1, to: start) else { return nil }
            return Self(service: "calendar", args: ["start":start.ISO8601Format(),"end":end.ISO8601Format()])
        }
        if let p = parts(lead + #"(?:打电话给|打给|拨给|拨打|拨号)[：:\s]*(.+)$"#)
            ?? parts(lead + #"给(.+?)打(?:个)?电话[。！!]*$"#) {
            return Self(service: "call", args:["to":p[0]])
        }
        if let p = parts(lead + #"给(.+?)(?:发|写)(?:一条|一封|个)?(短信|消息|邮件)[，,：:\s]*(.*)$"#) {
            return Self(service: p[1] == "邮件" ? "email" : "sms", args:["to":p[0], "body":p[2]])
        }
        if let p = parts(lead + #"(短信|发短信|写邮件|发邮件)[：:\s]+(\S+?)[：:\s]+(.+)$"#) {
            return Self(service: p[0].contains("邮件") ? "email" : "sms", args:["to":p[1], "body":p[2]])
        }
        if parts(lead + #"(?:查(?:看|一下|下)?|看看|列出|收取|读(?:一下)?)?(?:我的)?(?:最新|最近|新)?(?:来信|邮件|收件箱)[？?。]*$"#) != nil {
            return Self(service:"inbox")
        }
        if parts(lead + #"(?:查(?:看|一下)?|看看|列出)?(?:最近)?(?:收到的(?:短信|消息|信息)|消息箱)[？?。]*$"#) != nil {
            return Self(service:"messages")
        }
        if parts(lead + #"(?:查(?:看|一下)?|看看|列出)?(?:我的)?(?:待办|提醒事项)(?:列表)?[？?。]*$"#) != nil {
            return Self(service:"reminders")
        }
        if let p = parts(lead + #"(?:新建|创建|添加)(?:日程|会议|日历事件)[：:\s]*(.*)$"#) {
            var args = ["title":p[0]]
            if let detector = try? NSDataDetector(types:NSTextCheckingResult.CheckingType.date.rawValue),
               let match = detector.firstMatch(in:p[0],range:NSRange(p[0].startIndex...,in:p[0])), let date = match.date {
                args["start"] = date.ISO8601Format()
                if match.duration > 0 { args["end"] = date.addingTimeInterval(match.duration).ISO8601Format() }
            }
            return Self(service:"event",args:args)
        }
        if let p = parts(lead + #"(?:查(?:一下|看)?|看看)?([^，。？！?]{1,36}?)(?:今天的?|的)?天气(?:怎么样|如何)?[？?。]*$"#) {
            return Self(service:"weather",args:["city":p[0]])
        }
        return nil
    }

    /// Local fast path for a complete imperative; more complex language remains with the conversation model.
    static func directSpokenCommunication(_ input: String) -> Self? {
        let text = input.trimmingCharacters(in:.whitespacesAndNewlines)
        guard text.range(of:#"^(?:请|麻烦)?(?:帮我|给我)?(?:给|打电话给|打给|拨给|拨打|拨号|发|写)"#,options:.regularExpression) != nil,
              var command = parse(text), ["call","sms","email"].contains(command.service) else { return nil }
        let punctuation = CharacterSet(charactersIn:"。！!").union(.whitespacesAndNewlines)
        let original = (command.args["to"] ?? "").trimmingCharacters(in:punctuation)
        let recipient = command.service == "email" ? original : labeledDialNumber(original) ?? original
        let references = ["他","她","他们","她们","这个人","那个人","刚才那个人","刚才那个","这个号码","那个号码","上一个号码","联系人"]
        guard !recipient.isEmpty, recipient.count <= 64, !references.contains(recipient),
              recipient.range(of:#"[？?，,。；;：:“”「」]|(?:怎么|能不能|多少钱|是否|然后|还是|或者|如果|要不要|能否|为什么)|(?:吗|呢|么|之前|之后|的话)$"#,options:.regularExpression) == nil else { return nil }
        command.args["to"] = recipient
        if command.service != "call" {
            guard text.range(of:#"(?:短信|消息|邮件)(?:[，,：:\s]|(?:内容|正文)(?:是|为)|给[^，,：:\s]{1,64}[，,：:\s])"#,options:.regularExpression) != nil else { return nil }
            let body = (command.args["body"] ?? "").replacingOccurrences(of:#"^(?:内容|正文)(?:是|为|[：:])\s*"#,with:"",options:.regularExpression)
            guard !body.isEmpty, body.count <= 500 else { return nil }
            if command.service == "email", body.hasPrefix("主题") || body.hasPrefix("标题") {
                let pattern = #"^(?:主题|标题)(?:是|为|[：:])?([^，,。；;]+)[，,。；;]\s*(?:正文|内容)(?:是|为|[：:])?(.+)$"#
                guard let re = try? NSRegularExpression(pattern:pattern),
                      let match = re.firstMatch(in:body,range:NSRange(body.startIndex...,in:body)),
                      let title = Range(match.range(at:1),in:body), let message = Range(match.range(at:2),in:body) else { return nil }
                command.args["title"] = String(body[title])
                command.args["body"] = String(body[message])
            } else {
                command.args["body"] = body
            }
        }
        return command
    }

    /// A region label describes the number. Never infer a missing international prefix.
    static func labeledDialNumber(_ raw: String) -> String? {
        let pattern = #"^(?:(美国|加拿大|中国大陆|中国|新加坡|英国)(?:的)?)?(?:电话号码|手机号码|手机号|号码)(?:是|为)?[\s:：,，]*"#
        guard let expression = try? NSRegularExpression(pattern: pattern),
              let match = expression.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)),
              let prefix = Range(match.range, in: raw),
              let number = dialNumber(String(raw[prefix.upperBound...])),
              !number.isEmpty else { return nil }
        if let region = Range(match.range(at: 1), in: raw) {
            let codes = ["美国":"+1", "加拿大":"+1", "新加坡":"+65", "中国":"+86", "中国大陆":"+86", "英国":"+44"]
            guard let code = codes[String(raw[region])], number.hasPrefix(code), number.count > code.count else { return nil }
        }
        return number
    }

    static func dialNumber(_ raw: String) -> String? {
        let digits: [Character:Character] = ["零":"0","〇":"0","一":"1","幺":"1","二":"2","两":"2",
                                            "三":"3","四":"4","五":"5","六":"6","七":"7","八":"8","九":"9"]
        let spoken = raw.folding(options:.widthInsensitive,locale:.current)
            .replacingOccurrences(of:"加号",with:"+").replacingOccurrences(of:"加",with:"+")
        let stripped = spoken.components(separatedBy:CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn:"()-"))).joined()
        let number = String(stripped.map { digits[$0] ?? $0 })
        return number.range(of: #"^\+?[0-9]{3,15}$"#, options:.regularExpression) == nil ? nil : number
    }
}

final class PhoneSearchFeed: NSObject, XMLParserDelegate {
    private var inItem = false
    private var field = ""
    private var row = [String:String]()
    private(set) var results: [String] = []

    func parser(_ parser: XMLParser, didStartElement element: String, namespaceURI: String?, qualifiedName: String?, attributes: [String:String]) {
        if element == "item" { inItem = true; row = [:] }
        field = inItem && ["title","description","link"].contains(element) ? element : ""
    }
    func parser(_ parser: XMLParser, foundCharacters string: String) {
        if !field.isEmpty { row[field, default:""] += string }
    }
    func parser(_ parser: XMLParser, foundCDATA data: Data) {
        self.parser(parser, foundCharacters:String(decoding:data, as:UTF8.self))
    }
    func parser(_ parser: XMLParser, didEndElement element: String, namespaceURI: String?, qualifiedName: String?) {
        field = ""
        if element == "item" {
            inItem = false
            guard results.count < 5, let title = row["title"], let raw = row["link"], let url = URL(string: raw),
                  ["https","http"].contains(url.scheme?.lowercased() ?? ""), url.host != nil else { return }
            let snippet = (row["description"] ?? "").replacingOccurrences(of: "<[^>]+>", with:"",options:.regularExpression)
            results.append("\(title.prefix(140))\n\(snippet.prefix(240))\n\(url.absoluteString)")
        }
    }
    private static func download(_ url: URLComponents, accept: String) async throws -> Data {
        guard let endpoint = url.url else { throw Notice("搜索地址无效。") }
        var request = URLRequest(url:endpoint)
        request.timeoutInterval = 15
        request.setValue("JARVIS/0.1.9 (iOS; search reader)", forHTTPHeaderField:"User-Agent")
        request.setValue(accept, forHTTPHeaderField:"Accept")
        request.setValue(Locale.preferredLanguages.prefix(2).joined(separator:", "), forHTTPHeaderField:"Accept-Language")
        let (bytes,response) = try await URLSession.shared.bytes(for:request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw Notice("搜索服务暂时不可用。") }
        var data = Data()
        for try await byte in bytes {
            guard data.count < 512_000 else { throw Notice("搜索响应过大。") }
            data.append(byte)
        }
        return data
    }

    static func search(_ keyword: String) async throws -> String {
        let term = keyword.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !term.isEmpty, term.count <= 300 else { throw Notice("请输入 1–300 字的搜索词。") }
        var url = URLComponents(string:"https://www.bing.com/search")!
        url.queryItems = [.init(name:"format",value:"rss"), .init(name:"q",value:term),
                          .init(name:"cc",value:Locale.current.region?.identifier.lowercased() ?? "sg")]
        if let data = try? await download(url, accept:"application/rss+xml, application/xml;q=0.9") {
            let delegate = PhoneSearchFeed()
            let parser = XMLParser(data:data)
            parser.delegate = delegate
            if parser.parse(), !delegate.results.isEmpty { return delegate.results.joined(separator:"\n\n") }
        }
        try Task.checkCancellation()
        let chinese = term.range(of:#"[\p{Han}]"#, options:.regularExpression) != nil
        var wiki = URLComponents(string:chinese ? "https://zh.wikipedia.org/w/api.php" : "https://en.wikipedia.org/w/api.php")!
        wiki.queryItems = [.init(name:"action",value:"opensearch"), .init(name:"search",value:term),
                           .init(name:"format",value:"json"), .init(name:"limit",value:"5")]
        let data = try await download(wiki, accept:"application/json")
        guard let lists = try JSONSerialization.jsonObject(with:data) as? [Any], lists.count == 4,
              let titles = lists[1] as? [String], let links = lists[3] as? [String] else { throw Notice("搜索服务暂时不可用。") }
        let items = zip(titles,links).compactMap { title, link -> String? in
            guard let entry = URL(string:link), entry.scheme == "https", entry.host == wiki.host else { return nil }
            return "\(title.prefix(140))\n\(entry.absoluteString)"
        }
        guard !items.isEmpty else { throw Notice("没有找到相关网页，请换个搜索词。") }
        return "百科搜索 · 维基百科\n" + items.joined(separator:"\n\n")
    }
}
