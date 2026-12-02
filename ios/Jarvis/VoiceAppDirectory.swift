import Foundation

struct VoiceAppEntry: Identifiable, Codable {
    enum Destination: String, Codable { case jarvis, maps, shortcuts, userShortcut }
    let name: String
    let destination: Destination
    var aliases: [String] = []
    var shortcut: String?

    var id: String { VoiceAppDirectory.key(name) }
    var category: String { destination == .userShortcut ? "我的快捷指令" : "系统入口" }
    var detail: String {
        switch destination {
        case .jarvis: return "返回当前助理。"
        case .maps: return "打开系统地图。"
        case .shortcuts: return "打开系统快捷指令。"
        case .userShortcut: return "运行本机快捷指令「" + (shortcut ?? name) + "」。"
        }
    }
    var example: String { "打开" + name }
}

struct VoiceAppDirectory {
    private static let storageKey = "jarvis.userShortcuts"
    private static let standard = [
        VoiceAppEntry(name: "JARVIS", destination: .jarvis, aliases: ["贾维斯"]),
        VoiceAppEntry(name: "地图", destination: .maps, aliases: ["Maps", "Apple Maps"]),
        VoiceAppEntry(name: "快捷指令", destination: .shortcuts, aliases: ["Shortcuts"])
    ]

    let entries: [VoiceAppEntry]

    static var current: Self { load(from: .standard) }

    static func load(from defaults: UserDefaults) -> Self {
        let custom = defaults.data(forKey: storageKey)
            .flatMap { try? JSONDecoder().decode([VoiceAppEntry].self, from: $0) } ?? []
        return Self(entries: standard + custom.filter { $0.destination == .userShortcut })
    }

    static func add(name: String, shortcut: String, defaults: UserDefaults = .standard) throws {
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let action = shortcut.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...64).contains(label.count), !key(label).isEmpty, (1...100).contains(action.count) else {
            throw Notice("请输入应用名称（1–64 字）和已建好的快捷指令名称（1–100 字）。")
        }
        let directory = load(from: defaults)
        guard directory.matches(label).isEmpty else { throw Notice("这个名称已在目录中使用。") }
        let entries = directory.entries.filter { $0.destination == .userShortcut }
            + [VoiceAppEntry(name: label, destination: .userShortcut, shortcut: action)]
        defaults.set(try JSONEncoder().encode(entries), forKey: storageKey)
    }

    static func remove(_ id: String, defaults: UserDefaults = .standard) throws {
        let kept = load(from: defaults).entries.filter { $0.destination == .userShortcut && $0.id != id }
        defaults.set(try JSONEncoder().encode(kept), forKey: storageKey)
    }

    static func key(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: Locale(identifier: "zh_CN"))
            .components(separatedBy: CharacterSet.alphanumerics.inverted).joined().lowercased()
    }

    func matches(_ input: String) -> [VoiceAppEntry] {
        let key = Self.key(input)
        guard !key.isEmpty else { return [] }
        return entries.filter { Self.key($0.name) == key || $0.aliases.contains { Self.key($0) == key } }
    }

    func list(_ category: String) -> String {
        let key = Self.key(category)
        let all = key.isEmpty || ["全部","全部应用","所有应用"].contains(key)
        let rows = entries.filter { all || Self.key($0.category).contains(key) }
        if rows.isEmpty { return "当前目录没有这一类入口。可在「应用 → 手机应用目录」添加自己的快捷指令。" }
        return rows.map(\.name).joined(separator:"、") + "。可在「应用 → 手机应用目录」管理入口。"
    }

    func resolve(_ input: String) throws -> VoiceAppEntry {
        guard let selected = matches(input).first else { throw Notice("请在「应用 → 手机应用目录」添加这个入口。") }
        return selected
    }

    func launchURL(for entry: VoiceAppEntry) -> URL? {
        switch entry.destination {
        case .jarvis: return nil
        case .maps: return URL(string: "maps://")
        case .shortcuts: return URL(string: "shortcuts://")
        case .userShortcut:
            guard let name = entry.shortcut else { return nil }
            var parts = URLComponents()
            parts.scheme = "shortcuts"
            parts.host = "run-shortcut"
            parts.queryItems = [URLQueryItem(name: "name", value: name)]
            return parts.formQueryURL
        }
    }
}

extension URLComponents {
    var formQueryURL: URL? {
        var encoded = self
        encoded.percentEncodedQuery = percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return encoded.url
    }
}
