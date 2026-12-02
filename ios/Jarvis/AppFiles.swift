import Foundation
import SQLite3
import CryptoKit

struct AppFolder: Identifiable, Codable {
    let id: UUID
    let name: String
    let source: String
    var bookmark: Data
}
struct AppFileHit: Identifiable {
    let root: AppFolder
    let path: String
    var id: String { root.id.uuidString + "/" + path }
}
struct AppFileResults { var hits=[AppFileHit](); var incomplete=false; var unavailable=[String]() }

enum AppFiles {
    static func add(_ url: URL, source:String, to existing:[AppFolder]) throws -> [AppFolder] {
        let scope=url.startAccessingSecurityScopedResource()
        defer { if scope { url.stopAccessingSecurityScopedResource() } }
        guard try url.resourceValues(forKeys:[.isDirectoryKey]).isDirectory == true else { throw Notice("请选择一个文件夹。") }
        let data=try url.bookmarkData(options:.minimalBookmark,includingResourceValuesForKeys:nil,relativeTo:nil)
        let prior=existing.first { (try? resolve($0).standardizedFileURL)==url.standardizedFileURL }
        guard existing.count < 16 || prior != nil else { throw Notice("最多可连接 16 个文件夹。") }
        return existing.filter { $0.id != prior?.id } + [.init(id:prior?.id ?? UUID(),name:url.lastPathComponent,source:source,bookmark:data)]
    }
    static func resolve(_ folder:AppFolder) throws -> URL {
        var stale=false
        let url=try URL(resolvingBookmarkData:folder.bookmark,options:.withoutUI,relativeTo:nil,bookmarkDataIsStale:&stale)
        guard !stale else { throw Notice("请重新选择「"+folder.name+"」以恢复授权。") }
        return url
    }
    static func search(_ query:String,folders:[AppFolder]) throws -> AppFileResults {
        var found=AppFileResults()
        let tokens=query.split(whereSeparator:\.isWhitespace).map(String.init)
        guard !tokens.isEmpty else { throw Notice("请输入文件名的一部分或扩展名。") }
        for folder in folders {
            try Task.checkCancellation()
            do {
                let root=try resolve(folder)
                let scoped=root.startAccessingSecurityScopedResource()
                defer { if scoped {root.stopAccessingSecurityScopedResource()} }
                let keys:Set<URLResourceKey>=[.isRegularFileKey,.isSymbolicLinkKey,.isDirectoryKey,.isPackageKey]
                var directories=[root]
                var visited=0
                // Walk explicit children so encountering a file symlink cannot skip its next sibling.
                walk: while let directory=directories.popLast() {
                    try Task.checkCancellation()
                    let children:[URL]
                    do {children=try FileManager.default.contentsOfDirectory(at:directory,includingPropertiesForKeys:Array(keys),options:.skipsHiddenFiles)}
                    catch {found.incomplete=true;if directory==root{found.unavailable.append(folder.name)};continue}
                    for file in children {
                        visited+=1
                        if visited>10000 || found.hits.count>=80 {found.incomplete=true;break walk}
                        guard let meta=try? file.resourceValues(forKeys:keys) else {found.incomplete=true;continue}
                        if meta.isSymbolicLink==true {continue}
                        if meta.isDirectory==true {
                            if meta.isPackage != true {directories.append(file)}
                        } else if meta.isRegularFile==true && tokens.allSatisfy({file.lastPathComponent.localizedCaseInsensitiveContains($0)}) {
                            let path=file.pathComponents.dropFirst(root.pathComponents.count).joined(separator:"/")
                            found.hits.append(.init(root:folder,path:path))
                        }
                    }
                }
            } catch { if error is CancellationError { throw error }; found.unavailable.append(folder.name) }
        }
        return found
    }
    static func preview(_ hit:AppFileHit) throws -> URL {
        let root=try resolve(hit.root)
        let scoped=root.startAccessingSecurityScopedResource()
        defer {if scoped {root.stopAccessingSecurityScopedResource()} }
        let url=root.appendingPathComponent(hit.path).resolvingSymlinksInPath().standardizedFileURL
        let prefix=root.resolvingSymlinksInPath().standardizedFileURL.path+"/"
        guard url.path.hasPrefix(prefix) else { throw Notice("该文件已移动，请重新搜索。") }
        let dir=FileManager.default.temporaryDirectory.appendingPathComponent("AppPreview-"+UUID().uuidString)
        var coordination:NSError?
        var result:Result<URL,Error>?
        NSFileCoordinator().coordinate(readingItemAt:url,options:[],error:&coordination) { file in
            result=Result {
                let meta=try file.resourceValues(forKeys:[.isRegularFileKey,.fileSizeKey])
                guard meta.isRegularFile==true, let size=meta.fileSize,size<=64*1024*1024 else {throw Notice("内置预览支持 64 MB 以内的文件。")}
                try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:true,attributes:[.protectionKey:FileProtectionType.complete])
                let copy=dir.appendingPathComponent(file.lastPathComponent)
                try FileManager.default.copyItem(at:file,to:copy)
                return copy
            }
        }
        if let coordination {throw coordination}
        guard let result else {throw Notice("文件提供方暂时无法读取。")};return try result.get()
    }
}

struct AppChatLine: Identifiable {
    let id:String, source:String, chat:String, sender:String, date:String, body:String, file:String
    var telegramLink:URL? {
        let parts=id.split(separator:"|").map(String.init)
        guard source=="Telegram",parts.count==4,parts[0]=="tg",
              ["public_channel","private_channel","public_supergroup","private_supergroup"].contains(parts[1]),
              let m=Int64(parts[3]),m>0 else {return nil}
        let raw=parts[2].hasPrefix("-100") ? String(parts[2].dropFirst(4)) : parts[2]
        guard let c=Int64(raw),c>0 else {return nil}
        return URL(string:"https://t.me/c/\(c)/\(m)")
    }
    var display:String { [chat,sender,date,body,file].filter{!$0.isEmpty}.joined(separator:" · ") }
}

actor AppChatArchive {
    static let shared=AppChatArchive()
    private let folder:URL
    private var database:OpaquePointer?
    init(folder:URL?=nil) {
        self.folder=folder ?? FileManager.default.urls(for:.applicationSupportDirectory,in:.userDomainMask)[0].appendingPathComponent("AppChatArchive")
    }
    deinit { sqlite3_close(database) }
    private func db() throws -> OpaquePointer {
        if let database { return database }
        var url=folder
        try FileManager.default.createDirectory(at:url,withIntermediateDirectories:true,attributes:[.protectionKey:FileProtectionType.complete])
        var attrs=URLResourceValues();attrs.isExcludedFromBackup=true; try url.setResourceValues(attrs)
        var p:OpaquePointer?
        guard sqlite3_open_v2(url.appendingPathComponent("messages.sqlite").path,&p,SQLITE_OPEN_READWRITE|SQLITE_OPEN_CREATE|SQLITE_OPEN_FULLMUTEX,nil)==SQLITE_OK,let p else {sqlite3_close(p);throw Notice("暂时无法打开消息档案。")}
        sqlite3_busy_timeout(p,3000)
        guard sqlite3_exec(p,"CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, source TEXT NOT NULL, chat TEXT NOT NULL,sender TEXT NOT NULL,date TEXT NOT NULL,body TEXT NOT NULL,file TEXT NOT NULL); CREATE INDEX IF NOT EXISTS message_date ON messages(source,date DESC);",nil,nil,nil)==SQLITE_OK else {sqlite3_close(p);throw Notice("消息档案初始化失败。")}
        database=p;return p
    }
    private func put(_ lines:[AppChatLine]) throws -> Int {
        let db=try db()
        guard sqlite3_exec(db,"BEGIN IMMEDIATE",nil,nil,nil)==SQLITE_OK else {throw Notice("消息档案正在使用。")}
        var committed=false
        defer { if !committed {sqlite3_exec(db,"ROLLBACK",nil,nil,nil)} }
        var stmt:OpaquePointer?
        let q="INSERT INTO messages VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET chat=excluded.chat,sender=excluded.sender,date=excluded.date,body=excluded.body,file=excluded.file WHERE chat<>excluded.chat OR sender<>excluded.sender OR date<>excluded.date OR body<>excluded.body OR file<>excluded.file"
        guard sqlite3_prepare_v2(db,q,-1,&stmt,nil)==SQLITE_OK else {throw Notice("无法准备导入。")}
        defer {sqlite3_finalize(stmt)}
        var changed=0
        for line in lines {
            try Task.checkCancellation()
            for (i,arg) in [line.id,line.source,line.chat,line.sender,line.date,line.body,line.file].enumerated() {
                guard !arg.contains("\0"),sqlite3_bind_text(stmt,Int32(i+1),arg,-1,unsafeBitCast(-1,to:sqlite3_destructor_type.self))==SQLITE_OK else {throw Notice("消息含有无效字段。")}
            }
            guard sqlite3_step(stmt)==SQLITE_DONE else {throw Notice("保存失败，本次导入已撤回。")}
            changed+=Int(sqlite3_changes(db));sqlite3_reset(stmt)
        }
        guard sqlite3_exec(db,"COMMIT",nil,nil,nil)==SQLITE_OK else {throw Notice("导入未能保存。")}
        committed=true; return changed
    }
    func saveText(_ body:String,source:String,chat:String) throws -> Int {
        let s=body.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !s.isEmpty,s.count<=12000,["微信","Telegram","其他"].contains(source),chat.count<=160 else {throw Notice("请选择来源，并提供 1–12000 字的消息。")}
        let digest=SHA256.hash(data:Data([source,chat,s].joined(separator:"\u{1f}").utf8)).map{String(format:"%02x",$0)}.joined()
        let id="share-"+digest
        if !(try query(source:source,needle:"",id:id)).isEmpty { return 0 }
        return try put([.init(id:id,source:source,chat:chat,sender:"",date:Date().ISO8601Format(),body:s,file:"")])
    }
    func importTelegram(_ url:URL) throws -> Int {
        let scope=url.startAccessingSecurityScopedResource()
        defer {if scope {url.stopAccessingSecurityScopedResource()}}
        guard let size=try url.resourceValues(forKeys:[.fileSizeKey]).fileSize,size<=32*1024*1024 else {throw Notice("请选择 32 MB 以内的 Telegram JSON 导出。")}
        let data=try Data(contentsOf:url,options:.mappedIfSafe)
        guard let root=try JSONSerialization.jsonObject(with:data) as? [String:Any] else {throw Notice("Telegram JSON 格式无法读取。")}
        let chats=(root["chats"] as? [String:Any])?["list"] as? [[String:Any]] ?? [root]
        var lines=[AppChatLine]()
        for c in chats {
            guard let messages=c["messages"] as? [[String:Any]],let cid=c["id"],let chat=c["name"] as? String else {continue}
            for m in messages where m["type"] as? String == "message" {
                guard let mid=m["id"] else {continue}
                let rich=m["text"] as? [Any] ?? []
                let body=m["text"] as? String ?? rich.compactMap { ($0 as? String) ?? ($0 as? [String:Any])?["text"] as? String }.joined()
                let file=m["file_name"] as? String ?? m["file"] as? String ?? m["photo"] as? String ?? ""
                if !body.isEmpty || !file.isEmpty {
                    let key="tg|\(c["type"] ?? "")|\(cid)|\(mid)"
                    lines.append(.init(id:key,source:"Telegram",chat:chat,sender:m["from"] as? String ?? "",date:m["date"] as? String ?? "",body:body,file:file))
                }
            }
        }
        guard !lines.isEmpty else {throw Notice("文件中没有可导入的消息或附件名。")}
        return try put(lines)
    }
    func query(source:String,needle:String,id:String="") throws -> [AppChatLine] {
        let db=try db()
        let sql="SELECT * FROM messages WHERE source=? AND (?='' OR id=?) AND instr(lower(chat||' '||sender||' '||body||' '||file),lower(?))>0 ORDER BY date DESC,rowid DESC LIMIT 40"
        var stmt:OpaquePointer?
        guard sqlite3_prepare_v2(db,sql,-1,&stmt,nil)==SQLITE_OK else {throw Notice("无法搜索档案。")}
        defer {sqlite3_finalize(stmt)}
        for (i,v) in [source,id,id,needle].enumerated(){sqlite3_bind_text(stmt,Int32(i+1),v,-1,unsafeBitCast(-1,to:sqlite3_destructor_type.self))}
        var rows=[AppChatLine]()
        while true {
            switch sqlite3_step(stmt) {
            case SQLITE_DONE:return rows
            case SQLITE_ROW:
                let v=(0..<7).map { sqlite3_column_text(stmt,Int32($0)).map{String(cString:$0)} ?? "" }
                rows.append(.init(id:v[0],source:v[1],chat:v[2],sender:v[3],date:v[4],body:v[5],file:v[6]))
            default:throw Notice("档案读取中断。")
            }
        }
    }
    func clear(source:String) throws {
        guard ["微信","Telegram","其他"].contains(source) else {throw Notice("未知来源。")}
        let db=try db();var stmt:OpaquePointer?
        guard sqlite3_prepare_v2(db,"DELETE FROM messages WHERE source=?",-1,&stmt,nil)==SQLITE_OK else {throw Notice("无法清理档案。")}
        defer{sqlite3_finalize(stmt)};sqlite3_bind_text(stmt,1,source,-1,unsafeBitCast(-1,to:sqlite3_destructor_type.self))
        guard sqlite3_step(stmt)==SQLITE_DONE else {throw Notice("清理失败。")}
    }
}
