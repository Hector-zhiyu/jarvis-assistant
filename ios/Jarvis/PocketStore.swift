import Foundation
import SQLite3
import CryptoKit

struct PocketProject: Identifiable, Equatable { let id: String; let title: String }
struct PocketCard: Identifiable {
    let id: String
    let kind: String
    let title: String
    let text: String
    let created: Date
    let currency: String
    let cents: Int
    let done: Bool
    let origin: String
}

struct PocketMoney {
    static let precision = ["CNY":2,"SGD":2,"USD":2,"EUR":2,"GBP":2,"HKD":2,"AUD":2,"CAD":2,"MYR":2,"JPY":0,"KRW":0]
    static func minor(_ input: String, code: String) throws -> Int {
        guard let power = precision[code] else { throw Notice("请选择支持的币种。") }
        let value = input.trimmingCharacters(in:.whitespacesAndNewlines)
        let pattern = power == 0 ? #"^[0-9]{1,9}$"# : #"^[0-9]{1,9}(?:\.[0-9]{1,2})?$"#
        guard value.range(of:pattern,options:.regularExpression) != nil else { throw Notice("请输入该币种的有效金额，例如 " + (power == 0 ? "1200。" : "12.50。")) }
        let parts = value.components(separatedBy:".")
        let number = (Int(parts[0]) ?? 0) * (power == 0 ? 1 : 100) +
            (parts.count == 2 ? Int((parts[1]+"0").prefix(2)) ?? 0 : 0)
        guard number > 0 else { throw Notice("金额必须大于零。") }
        return number
    }
    static func display(_ minor: Int, code: String) -> String {
        precision[code] == 0 ? String(minor) : String(minor/100)+"."+String(format:"%02d",minor%100)
    }
    static func totals(_ cards: [PocketCard]) -> String {
        let grouped = Dictionary(grouping:cards.filter { $0.kind == "expense" },by:\.currency)
        if grouped.isEmpty { return "尚无已确认支出。" }
        return grouped.keys.sorted().map { code in
            code + " " + display(grouped[code]!.reduce(0) { $0+$1.cents },code:code)
        }.joined(separator:" · ")
    }
}

// Each process opens SQLite in the same protected app container. Mutations and per-source deduplication
// happen inside SQLite; importing the same attachment twice cannot create a second expense.
@MainActor
final class PocketStore {
    private var db: OpaquePointer?
    private let transient = unsafeBitCast(-1,to:sqlite3_destructor_type.self)
    private let directory: URL
    init(directory: URL? = nil) {
        self.directory = directory ?? FileManager.default.urls(for:.applicationSupportDirectory,in:.userDomainMask)[0]
            .appendingPathComponent("PocketDesk",isDirectory:true)
    }
    deinit { sqlite3_close(db) }
    private func open() throws {
        if db != nil { return }
        var folder = directory
        try FileManager.default.createDirectory(at:folder,withIntermediateDirectories:true,attributes:[.protectionKey:FileProtectionType.complete])
        var attr = URLResourceValues(); attr.isExcludedFromBackup = true; try folder.setResourceValues(attr)
        var connection: OpaquePointer?
        guard sqlite3_open_v2(folder.appendingPathComponent("desk.sqlite").path,&connection,
                              SQLITE_OPEN_READWRITE|SQLITE_OPEN_CREATE|SQLITE_OPEN_FULLMUTEX,nil) == SQLITE_OK else {
            sqlite3_close(connection); throw Notice("资料库暂时无法打开。请先解锁手机，再重试。")
        }
        db = connection; sqlite3_busy_timeout(connection,2500)
        let schema = """
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, title TEXT COLLATE NOCASE UNIQUE NOT NULL);
        CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cards(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
            kind TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,created REAL NOT NULL,
            currency TEXT NOT NULL,minor INTEGER NOT NULL,done INTEGER NOT NULL DEFAULT 0,origin TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS cards_project ON cards(project,created);
        CREATE UNIQUE INDEX IF NOT EXISTS cards_origin ON cards(project,kind,origin) WHERE origin<>'';
        CREATE TABLE IF NOT EXISTS scenes(alias TEXT PRIMARY KEY COLLATE NOCASE, shortcut TEXT NOT NULL);
        INSERT OR IGNORE INTO projects(id,title) VALUES('personal','随手记');
        INSERT OR IGNORE INTO settings(k,v) VALUES('active','personal');
        """
        guard sqlite3_exec(connection,schema,nil,nil,nil) == SQLITE_OK else {
            sqlite3_close(db); db = nil; throw Notice("资料库无法初始化，请检查可用空间。")
        }
    }

    @discardableResult
    private func sql(_ query: String,_ args: [String] = []) throws -> [[String]] {
        try open()
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db,query,-1,&statement,nil) == SQLITE_OK else { throw Notice("资料库查询失败。") }
        defer { sqlite3_finalize(statement) }
        for (idx,arg) in args.enumerated() {
            guard !arg.contains("\0"), sqlite3_bind_text(statement,Int32(idx+1),arg,-1,transient) == SQLITE_OK else { throw Notice("资料包含无法保存的字符。") }
        }
        var rows = [[String]]()
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_DONE: return rows
            case SQLITE_ROW:
                rows.append((0..<sqlite3_column_count(statement)).map { sqlite3_column_text(statement,$0).map { String(cString:$0) } ?? "" })
            default: throw Notice("手机资料保存或读取失败，请解锁并检查空间后重试。")
            }
        }
    }
    func projects() throws -> [PocketProject] { try sql("SELECT id,title FROM projects ORDER BY rowid DESC").map { .init(id:$0[0],title:$0[1]) } }
    func current() throws -> PocketProject {
        guard let row = try sql("SELECT id,title FROM projects WHERE id=(SELECT v FROM settings WHERE k='active')").first else { throw Notice("请先选择一个行动档案。") }
        return .init(id:row[0],title:row[1])
    }
    @discardableResult func select(_ title: String) throws -> PocketProject {
        let name = title.trimmingCharacters(in:.whitespacesAndNewlines)
        guard (1...60).contains(name.count), !name.contains("\n") else { throw Notice("档案名需要 1–60 字。") }
        try sql("BEGIN IMMEDIATE")
        do {
            if try sql("SELECT 1 FROM projects WHERE title=?", [name]).isEmpty {
                guard try projects().count < 100 else { throw Notice("已达到 100 个档案上限。") }
                try sql("INSERT INTO projects(id,title) VALUES(?,?)",[UUID().uuidString,name])
            }
            try sql("UPDATE settings SET v=(SELECT id FROM projects WHERE title=?) WHERE k='active'",[name])
            let project = try current(); try sql("COMMIT"); return project
        } catch { _ = try? sql("ROLLBACK"); throw error }
    }
    func cards(_ project: String) throws -> [PocketCard] {
        try sql("SELECT id,kind,title,body,created,currency,minor,done,origin FROM cards WHERE project=? ORDER BY created DESC,rowid DESC",[project]).map {
            PocketCard(id:$0[0],kind:$0[1],title:$0[2],text:$0[3],created:Date(timeIntervalSince1970:Double($0[4]) ?? 0),
                       currency:$0[5],cents:Int($0[6]) ?? 0,done:$0[7]=="1",origin:$0[8])
        }
    }
    @discardableResult func save(project: String,kind: String,title: String,text: String = "",currency: String = "",cents: Int = 0,origin: String = "",id: String = UUID().uuidString) throws -> Bool {
        guard ["source","note","todo","expense","trip"].contains(kind), !title.isEmpty, title.count <= 200, text.count <= 20_000,
              kind != "expense" || (PocketMoney.precision[currency] != nil && (1...99_999_999_999).contains(cents)) else { throw Notice("资料内容或金额无效。") }
        try sql("BEGIN IMMEDIATE")
        do {
            if !(try sql("SELECT 1 FROM cards WHERE id=? OR (project=? AND kind=? AND origin<>'' AND origin=?) LIMIT 1",[id,project,kind,origin])).isEmpty {
                try sql("COMMIT"); return false
            }
            let count = try sql("SELECT COUNT(*) FROM cards WHERE project=?",[project])
            guard (Int(count[0][0]) ?? 0) < 500 else { throw Notice("每个档案最多 500 条，请另建一个档案。") }
            try sql("INSERT INTO cards(id,project,kind,title,body,created,currency,minor,origin) VALUES(?,?,?,?,?,?,?,?,?)",
                    [id,project,kind,title,text,String(Date.now.timeIntervalSince1970),currency,String(cents),origin])
            try sql("COMMIT"); return true
        } catch { _ = try? sql("ROLLBACK"); throw error }
    }
    func upsertVisit(project:String,key:String,title:String,body:String) throws {
        let origin="visit-"+SHA256.hash(data:Data(key.utf8)).map { String(format:"%02x",$0) }.joined()
        if try !save(project:project,kind:"trip",title:title,text:body,origin:origin) {
            try sql("UPDATE cards SET title=?,body=?,created=? WHERE project=? AND kind='trip' AND origin=?",[title,body,String(Date.now.timeIntervalSince1970),project,origin])
        }
    }
    func remove(_ id:String,project:String) throws { try sql("DELETE FROM cards WHERE id=? AND project=?",[id,project]) }
    func setDone(_ id: String, project: String, done: Bool) throws {
        try sql("UPDATE cards SET done=? WHERE id=? AND project=? AND kind='todo'",[done ? "1":"0",id,project])
        guard sqlite3_changes(db) == 1 else { throw Notice("待办已变化，请重新打开档案。") }
    }
    func scene(_ name: String) throws -> String? { try sql("SELECT shortcut FROM scenes WHERE alias=?",[name]).first?.first }
    func scenes() throws -> [(String,String)] { try sql("SELECT alias,shortcut FROM scenes ORDER BY alias").map { ($0[0],$0[1]) } }
    func bind(_ alias: String, shortcut: String) throws {
        let name = alias.trimmingCharacters(in:.whitespacesAndNewlines), target = shortcut.trimmingCharacters(in:.whitespacesAndNewlines)
        guard (1...40).contains(name.count), (1...80).contains(target.count),
              !(name+target).unicodeScalars.contains(where:CharacterSet.controlCharacters.contains) else { throw Notice("请填写场景名称和已安装的快捷指令名称。") }
        try sql("INSERT INTO scenes(alias,shortcut) VALUES(?,?) ON CONFLICT(alias) DO UPDATE SET shortcut=excluded.shortcut",[name,target])
    }
    func unbind(_ name:String) throws { try sql("DELETE FROM scenes WHERE alias=?",[name]) }
}
