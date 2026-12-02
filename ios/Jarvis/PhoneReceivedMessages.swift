import AppIntents
import Foundation
import SwiftUI

struct ReceivedMessage: Codable, Identifiable {
    var id = UUID()
    let received: Date
    let sender: String
    let text: String
}

@MainActor
enum PhoneReceivedMessages {
    private static func path() throws -> URL {
        let root = try FileManager.default.url(for:.applicationSupportDirectory,in:.userDomainMask,appropriateFor:nil,create:true)
        var directory = root.appendingPathComponent("JarvisReceived",isDirectory:true)
        try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true)
        var options = URLResourceValues()
        options.isExcludedFromBackup = true
        try directory.setResourceValues(options)
        return directory.appendingPathComponent("messages.json")
    }
    static func list() throws -> [ReceivedMessage] {
        let url = try path()
        do { return try JSONDecoder().decode([ReceivedMessage].self,from:Data(contentsOf:url)) }
        catch let e as CocoaError where e.code == .fileReadNoSuchFile { return [] }
    }
    private static func save(_ rows:[ReceivedMessage]) throws {
        try JSONEncoder().encode(Array(rows.prefix(100))).write(to:path(), options:[.atomic,.completeFileProtectionUntilFirstUserAuthentication])
    }
    static func receive(_ input:String,sender:String) throws {
        let text = input.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= 4000 else { throw Notice("请选择 1–4000 字的消息正文。") }
        var messages = try list()
        messages.insert(ReceivedMessage(received:.now,sender:String(sender.prefix(160)),text:text),at:0)
        try save(messages)
    }
    static func remove(_ ids:Set<UUID>) throws { try save(list().filter { !ids.contains($0.id) }) }
}

struct ReceiveJarvisMessageIntent: AppIntent {
    static let title: LocalizedStringResource = "把收到的信息存到 JARVIS"
    static let description = IntentDescription("把你选择的消息文本存入 iPhone 的 JARVIS 消息箱。可用于快捷指令的信息自动化。")
    static let openAppWhenRun = false
    @Parameter(title:"消息正文") var content: String
    @Parameter(title:"来源或发件人") var sender: String?
    @MainActor func perform() async throws -> some IntentResult {
        try PhoneReceivedMessages.receive(content,sender:sender ?? "")
        return .result()
    }
}

struct ReceivedMessagesView: View {
    @Environment(\.scenePhase) var phase
    @State private var messages = [ReceivedMessage]()
    @State private var status: String?
    @State private var input = ""
    var body: some View {
        List {
            Section {
                TextField("粘贴一条收到的信息",text:$input,axis:.vertical)
                Button("存入消息箱") {
                    do { try PhoneReceivedMessages.receive(input,sender:"手动添加"); input = ""; reload() }
                    catch { status = error.localizedDescription }
                }.disabled(input.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty)
            } footer: {
                Text("自动收取指定来信时，在快捷指令创建「信息」自动化，选择发件人或关键词，添加「把收到的信息存到 JARVIS」，将输入的正文传给它。这里保留最近 100 条。")
            }
            if let status { Text(status) }
            Section("已保存") {
                if messages.isEmpty { Text("暂无消息") }
                ForEach(messages) { item in
                    VStack(alignment:.leading,spacing:6) {
                        Text(item.sender.isEmpty ? "收到的信息" : item.sender).font(.headline)
                        Text(item.text).textSelection(.enabled)
                        Text(item.received.formatted()).font(.caption)
                    }
                }.onDelete { offsets in
                    do { try PhoneReceivedMessages.remove(Set(offsets.map {messages[$0].id})); reload() }
                    catch { status = error.localizedDescription }
                }
            }
        }.navigationTitle("手机消息箱").onAppear(perform:reload)
         .onChange(of:phase) { _,value in if value == .active { reload() } }
         .refreshable { reload() }
    }
    private func reload() {
        do { messages = try PhoneReceivedMessages.list(); status = nil } catch { status = error.localizedDescription }
    }
}
