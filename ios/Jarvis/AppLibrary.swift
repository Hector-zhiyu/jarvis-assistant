import Foundation
import AppIntents
import CryptoKit
import UIKit

enum AppLane:String,CaseIterable,Identifiable {case photos="图库",files="文件",chats="聊天",music="音乐",shop="购物";var id:String{rawValue}}

enum SharedAppItem {
    static func directory(_ source:String) throws -> URL {
        guard ["微信","Telegram","其他"].contains(source) else {throw Notice("未知来源。")}
        var dir=FileManager.default.urls(for:.applicationSupportDirectory,in:.userDomainMask)[0].appendingPathComponent("SharedAppFiles").appendingPathComponent(source)
        try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:true,attributes:[.protectionKey:FileProtectionType.complete])
        var a=URLResourceValues();a.isExcludedFromBackup=true;try dir.setResourceValues(a)
        return dir
    }
    static func save(data:Data,name:String,source:String,chat:String) async throws -> String {
        guard data.count<=32*1024*1024,!data.isEmpty else {throw Notice("单份分享文件需在 32 MB 以内。")}
        let raw=(name as NSString).lastPathComponent.components(separatedBy:.controlCharacters).joined()
        guard !raw.isEmpty,raw != ".",raw != "..",!raw.hasPrefix("."),raw.utf8.count<=215 else {throw Notice("文件名无效或过长。")}
        let digest=SHA256.hash(data:data).map{String(format:"%02x",$0)}.joined()
        let dir=try directory(source).appendingPathComponent(digest)
        try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:true)
        let url=dir.appendingPathComponent(raw)
        if !FileManager.default.fileExists(atPath:url.path){try data.write(to:url,options:[.atomic,.completeFileProtection])}
        let label=chat.isEmpty ? "分享附件" : chat
        _=try await AppChatArchive.shared.saveText("附件 · "+raw,source:source,chat:label)
        return "已收存「\(raw)」。可在「\(source)」或「文件」按原文件名搜索。"
    }
    static func saveFile(_ url:URL,source:String,chat:String,name:String?=nil) async throws -> String {
        let scoped=url.startAccessingSecurityScopedResource();defer{if scoped{url.stopAccessingSecurityScopedResource()}}
        let info=try url.resourceValues(forKeys:[.isRegularFileKey,.fileSizeKey])
        guard info.isRegularFile==true,let size=info.fileSize,size<=32*1024*1024 else {throw Notice("请选择 32 MB 以内的文件。")}
        return try await save(data:Data(contentsOf:url,options:.mappedIfSafe),name:name ?? url.lastPathComponent,source:source,chat:chat)
    }
}
struct SaveChatFileToJarvisIntent:AppIntent {
    static let title:LocalizedStringResource="保存聊天附件到 JARVIS"
    static let openAppWhenRun=false
    @Parameter(title:"来源") var source:String
    @Parameter(title:"文件") var file:IntentFile
    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        if let url=file.fileURL {return .result(value:try await SharedAppItem.saveFile(url,source:source,chat:"",name:file.filename))}
        return .result(value:try await SharedAppItem.save(data:file.data,name:file.filename,source:source,chat:""))
    }
}
struct SaveChatTextToJarvisIntent:AppIntent {
    static let title:LocalizedStringResource="保存聊天原文到 JARVIS"
    static let openAppWhenRun=false
    @Parameter(title:"来源") var source:String
    @Parameter(title:"消息内容") var content:String
    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        let count=try await AppChatArchive.shared.saveText(content,source:source,chat:"分享消息")
        return .result(value:count>0 ? "已收存这条消息。" : "这条消息已收存。")
    }
}

@MainActor final class AppLibrary:ObservableObject {
    let shop=AppShopping()
    @Published var lane=AppLane.photos
    @Published var present=false
    @Published var folders=[AppFolder]()
    @Published var photos=[LibraryPhoto]()
    @Published var files=[AppFileHit]()
    @Published var chats=[AppChatLine]()
    @Published var tracks=[LibraryTrack]()
    @Published var source="其他"
    @Published var report=""
    @Published var cartDraft:CartChoice?
    @Published var selectedPhoto:LibraryPhoto?
    @Published var selectedFile:AppFileHit?
    private let storage:URL
    private var searchID=[AppLane:UUID]()
    private let openURL: @MainActor (URL) async -> Bool
    init(storage:URL?=nil, openURL: @escaping @MainActor (URL) async -> Bool = { await UIApplication.shared.open($0) }) {
        self.openURL = openURL
        self.storage=storage ?? FileManager.default.urls(for:.applicationSupportDirectory,in:.userDomainMask)[0].appendingPathComponent("JarvisAppLinks/folders.json")
        folders=(try? JSONDecoder().decode([AppFolder].self,from:Data(contentsOf:self.storage))) ?? []
    }
    static func archiveSearch(for source: String) -> String {
        switch source {
        case "微信": return "wechat_find"
        case "Telegram": return "telegram_find"
        default: return "archive_find"
        }
    }

    func updateFolders(_ next:[AppFolder]) throws {
        var dir=storage.deletingLastPathComponent()
        try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:true,attributes:[.protectionKey:FileProtectionType.complete])
        var a=URLResourceValues();a.isExcludedFromBackup=true;try dir.setResourceValues(a)
        try JSONEncoder().encode(next).write(to:storage,options:[.atomic,.completeFileProtection]);folders=next;files=[]
        searchID[.files]=UUID();searchID[.chats]=UUID()
    }
    func allFolders(source:String?=nil) throws -> [AppFolder] {
        var result=folders
        for label in ["微信","Telegram","其他"] where source==nil || label==source {
            let dir=try SharedAppItem.directory(label)
            result += try AppFiles.add(dir,source:label,to:[])
        }
        return result.filter{source==nil || $0.source==source}
    }
    func display(_ target:AppLane) {lane=target;present=true}
    static func providerLink(_ provider:String,_ query:String) throws -> URL {
        guard !query.isEmpty,query.count<=400 else {throw Notice("请输入搜索词。")}
        let endpoints=["youtube":("https://www.youtube.com/results","search_query"),"油管":("https://www.youtube.com/results","search_query"),"谷歌搜索":("https://www.google.com/search","q"),"谷歌地图":("https://www.google.com/maps/search/","query"),"google maps":("https://www.google.com/maps/search/","query")]
        if provider.lowercased()=="spotify" {
            let allowed=CharacterSet.alphanumerics.union(CharacterSet(charactersIn:"-._~"))
            guard let term=query.addingPercentEncoding(withAllowedCharacters:allowed),let url=URL(string:"https://open.spotify.com/search/"+term) else {throw Notice("歌名无法编码。")}
            return url
        }
        guard let (host,key)=endpoints[provider.lowercased()],var parts=URLComponents(string:host) else {throw Notice("暂未配置这个平台的搜索入口。")}
        parts.queryItems=(key == "query" ? [.init(name:"api",value:"1")] : [])+[.init(name:key,value:query)]
        guard let url=parts.formQueryURL else {throw Notice("商品名无法编码。")};return url
    }
    static let services:Set<String>=["directory_list","directory_info","directory_open","result_open","shop_links","provider_open","photo_find","file_find","archive_find","wechat_find","telegram_find","telegram_open","wechat_open","music_find","music_play","music_shuffle","music_pause","music_resume","music_next","music_now","shop_search","shop_open","shop_read","shop_save","shop_compare","shop_cart"]
    func execute(_ cmd:PhoneCommand) async throws -> String {
        let q=(cmd.args["query"] ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
        guard q.count<=2400 else {throw Notice("查询词过长。")}
        let directory = VoiceAppDirectory.current
        switch cmd.service {
        case "provider_open":
            let provider = cmd.args["provider"] ?? ""
            let url = try Self.providerLink(provider,q)
            guard await openURL(url) else { throw Notice("系统无法打开搜索入口。") }
            return "已交给 "+provider+" 的搜索链接，结果在该 App 或浏览器中显示。"
        case "directory_list": return directory.list(q)
        case "directory_info":
            let entry = try directory.resolve(q)
            return entry.name+"。"+entry.detail.trimmingCharacters(in: CharacterSet(charactersIn:"。"))+"。可以说「"+entry.example+"」。"
        case "directory_open":
            let entry = try directory.resolve(q)
            if entry.destination == .jarvis { return "你已经在 JARVIS 里。" }
            guard let link = directory.launchURL(for:entry), await openURL(link) else {
                throw Notice("系统未接收启动请求。请检查快捷指令是否可用。")
            }
            return "已向系统请求打开「" + entry.name + "」。"
        default: break
        }
        let target:AppLane
        switch cmd.service {
        case "result_open":target = cmd.args["kind"]=="photo" ? .photos : cmd.args["kind"]=="music" ? .music:.files
        case "photo_find":target = .photos
        case "file_find":target = .files
        case "archive_find","wechat_find","telegram_find","telegram_open","wechat_open":target = .chats
        case let s where s.hasPrefix("music_"):target = .music
        default:target = .shop
        }
        let id=UUID();searchID[target]=id
        if target == .files || target == .chats {searchID[.files]=id;searchID[.chats]=id}
        func check() throws {guard searchID[target]==id else {throw CancellationError()};try Task.checkCancellation()}
        display(target)
        let answer:String
        switch cmd.service {
        case "result_open":
            guard let n=Int(q), n>0 else {throw Notice("请给出结果序号，例如「打开第 2 张照片」。")}
            switch cmd.args["kind"] {
            case "photo" where n<=photos.count:selectedPhoto=photos[n-1];answer="已选中第 \(n) 张照片，可在屏幕上查看。"
            case "file" where n<=files.count:selectedFile=files[n-1];answer="已请求预览「"+(files[n-1].path as NSString).lastPathComponent+"」。"
            case "music" where n<=tracks.count:answer=try await PhoneMusic.play(tracks[n-1])
            default:throw Notice("当前列表没有这个序号，请先搜索。")
            }
        case "shop_links":answer=try await AppShopping.twoLinks(q)
        case "photo_find":
            photos=[]
            let result=try await PhonePhotos.search(q);try check();photos=result.rows
            answer=result.note+"\n"+photos.prefix(5).map{$0.filename}.joined(separator:"、")
        case "file_find","archive_find","wechat_find","telegram_find":
            let chat=cmd.service != "file_find"
            let label = cmd.service == "wechat_find" ? "微信" : cmd.service == "telegram_find" ? "Telegram" : "其他"
            if chat {source=label;chats=[]};files=[]
            let scope=try allFolders(source:chat ? label:nil)
            let rows=chat ? try await AppChatArchive.shared.query(source:label,needle:q) : []
            let result=q.isEmpty && chat ? AppFileResults() : try await Task.detached(priority:.userInitiated){try AppFiles.search(q,folders:scope)}.value
            try check()
            if chat {chats=rows};files=result.hits
            var lines=[chat ? "\(label) · 已收存或导入的消息 \(rows.count) 条（最多展示 40 条）" : "已连接的文件夹"]
            lines+=rows.prefix(6).map{String($0.display.prefix(240))}
            lines.append("文件命中 \(files.count) 项")
            lines+=files.prefix(8).map{$0.root.name+" / "+$0.path}
            if result.incomplete{lines.append("部分目录或结果达到扫描上限，可缩小范围。")}
            if !result.unavailable.isEmpty{lines.append("需要重新连接："+result.unavailable.joined(separator:"、"))}
            if !chat && folders.isEmpty{lines.append("可在「文件」选择要搜索的其他文件夹。")}
            answer=lines.joined(separator:"\n")
        case "telegram_open","wechat_open":
            let tg=cmd.service=="telegram_open"
            guard await openURL(URL(string:tg ? "tg://chats/search":"weixin://")!) else {throw Notice("未能打开目标 App，请检查是否安装。")}
            answer=tg ? "已请求 Telegram 打开搜索，请在原 App 中查看实时结果。" : "已请求打开微信。可在微信中搜索聊天或文件。"
        case "music_shuffle":answer=try await PhoneMusic.shuffle()
        case "music_find","music_play":
            tracks=[]
            let list=try await PhoneMusic.find(q);try check();tracks=list
            if cmd.service=="music_play",list.count==1 {answer=try await PhoneMusic.play(list[0])}
            else {answer=list.isEmpty ? "系统音乐资料库没有匹配曲目。" : "匹配曲目（可点选播放）\n"+list.prefix(12).map(\.label).joined(separator:"\n")}
        case "music_pause","music_resume","music_next","music_now":answer=try await PhoneMusic.transport(cmd.service)
        case "shop_search":try shop.search(q);answer="已在购物页打开商品搜索，可进入商家详情页读取报价。"
        case "shop_open":shop.open(try AppShopping.address(q));answer="已打开商品网页，载入后可读价格或选择规格。"
        case "shop_read":let rows=try await shop.read();answer=rows.prefix(25).map(\.label).joined(separator:"\n")
        case "shop_save":
            let options=shop.current.filter{q.isEmpty || $0.variant.caseInsensitiveCompare(q) == .orderedSame || $0.shopID==q}
            guard options.count==1,let row=options.first else {throw Notice("请在商品页选择一种规格加入比价单。")}
            try shop.keep(row);answer="已加入比价单："+row.label
        case "shop_compare":answer=try shop.compare()
        case "shop_cart":cartDraft=try shop.choice(q);answer="请核对商品、规格、数量和价格，再确认加入购物车。"
        default:throw Notice("未知应用操作。")
        }
        report=answer;return answer
    }
}

extension PhoneCommand {
    static func appsCommand(_ raw:String) -> PhoneCommand? {
        var text=raw.trimmingCharacters(in:.whitespacesAndNewlines)
        text=text.replacingOccurrences(of:#"^(?:请|麻烦)?(?:帮我|给我)?\s*"#,with:"",options:.regularExpression)
        text=text.trimmingCharacters(in:CharacterSet(charactersIn:"。！？!?"))
        func field(_ regex:String) -> String? {
            guard let match=text.range(of:regex,options:[.regularExpression,.caseInsensitive]),match.lowerBound==text.startIndex else{return nil}
            return String(text[match.upperBound...]).trimmingCharacters(in:CharacterSet(charactersIn:" ：:，,"))
        }
        if let topic=field("^(?:忘记|忘掉)(?:我的)?"),PreferenceProfile.topics.contains(topic) {
            return .init(service:"preference_forget",args:["topic":topic])
        }
        let directory = VoiceAppDirectory.current
        if ["列出手机应用","手机有哪些应用","列出所有应用","查看应用目录","列出应用目录"].contains(text) {
            return .init(service:"directory_list")
        }
        if let name=field("^(?:打开|启动|切换到)"), !name.isEmpty, !directory.matches(name).isEmpty {
            return .init(service:"directory_open",args:["query":name])
        }
        if let range=text.range(of:"有哪些应用$",options:.regularExpression) {
            let category=String(text[..<range.lowerBound])
            if !category.isEmpty { return .init(service:"directory_list",args:["query":category]) }
        }
        if let suffix=text.range(of:"(?:可以做什么|能做什么|有哪些语音功能)$",options:.regularExpression) {
            let name=String(text[..<suffix.lowerBound])
            if !name.isEmpty, !directory.matches(name).isEmpty {return .init(service:"directory_info",args:["query":name])}
        }
        if ["比价","比较","对比"].contains(where:text.hasPrefix),text.contains("https://"){return .init(service:"shop_links",args:["query":text])}
        let numberWords=["一":"1","二":"2","三":"3","四":"4","五":"5","六":"6","七":"7","八":"8","九":"9","十":"10"]
        if let re=try? NSRegularExpression(pattern:#"^(?:打开|播放|预览|看)第\s*([0-9]{1,2}|[一二三四五六七八九十])\s*(张(?:照片|图)?|个文件|份文件|首(?:歌)?)$"#),
           let m=re.firstMatch(in:text,range:NSRange(text.startIndex...,in:text)),let i=Range(m.range(at:1),in:text),let k=Range(m.range(at:2),in:text){
            let num=String(text[i]),kind=text[k].hasPrefix("张") ? "photo":text[k].hasPrefix("首") ? "music":"file"
            return .init(service:"result_open",args:["kind":kind,"query":numberWords[num] ?? num])
        }
        let plain=["放点音乐":"music_shuffle","随机播放音乐":"music_shuffle","播放音乐":"music_shuffle","来点音乐":"music_shuffle","打开微信":"wechat_open","打开Telegram搜索":"telegram_open","打开 Telegram 搜索":"telegram_open","暂停音乐":"music_pause","继续播放音乐":"music_resume","下一首":"music_next","现在放的什么歌":"music_now","读取商品价格":"shop_read","读取报价":"shop_read","比较商品价格":"shop_compare","查看比价单":"shop_compare","加入购物车":"shop_cart","把这件商品加入购物车":"shop_cart","加入比价单":"shop_save"]
        if let s=plain[text]{return .init(service:s)}
        for provider in ["Spotify","YouTube","油管","谷歌地图","Google Maps","谷歌搜索"] {
            let escaped=NSRegularExpression.escapedPattern(for:provider)
            if let q=field("^(?:在|用|去)?\\s*"+escaped+#"\s*(?:里)?(?:查找|搜索|搜|找)\s*"#),!q.isEmpty{return .init(service:"provider_open",args:["provider":provider,"query":q])}
        }
        let patterns=[(#"^(?:在)?微信(?:里|中)?(?:查找|搜索|查|找|搜)(?:消息|文件|附件)?"#,"wechat_find"),(#"^(?:在)?\s*Telegram\s*(?:里|中)?(?:查找|搜索|查|找|搜)(?:消息|文件|附件)?"#,"telegram_find"),(#"^(?:在)?(?:文件App|文件里|文件中|文件夹里|手机文件里)(?:查找|搜索|找|搜)"#,"file_find"),(#"^(?:查找|搜索|找)(?:手机)?文件"#,"file_find"),(#"^(?:在)?(?:图库|照片App|相册)(?:里|中)?(?:查找|搜索|找|搜)"#,"photo_find"),(#"^(?:搜歌|查找音乐)"#,"music_find"),(#"^(?:播放音乐|放首|播放歌曲|我想听|放一首|播放)"#,"music_play"),(#"^(?:搜索商品|购物搜索|比价搜索)"#,"shop_search"),(#"^(?:浏览商品|打开商品链接)"#,"shop_open")]
        for (pattern,service) in patterns {if let q=field(pattern),!q.isEmpty{return .init(service:service,args:["query":q])}}
        if text.hasPrefix("找"),["截图","照片","图片","截屏"].contains(where:text.contains) {return .init(service:"photo_find",args:["query":String(text.dropFirst())])}
        return nil
    }
}
