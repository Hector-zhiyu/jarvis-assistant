import Foundation
import Network
import Security

enum InboxProvider: String, CaseIterable, Codable {
    case iCloud, Gmail, QQ
    var host: String {
        switch self {
        case .iCloud: "imap.mail.me.com"
        case .Gmail: "imap.gmail.com"
        case .QQ: "imap.qq.com"
        }
    }
}

struct InboxLogin: Codable {
    let provider: InboxProvider
    let user: String
    let password: String

    private static var key: [String:Any] {
        [kSecClass as String:kSecClassGenericPassword, kSecAttrService as String:(Bundle.main.bundleIdentifier ?? "org.example.jarvisassistant") + ".Inbox",
         kSecAttrAccount as String:"imap"]
    }
    static func load() throws -> Self? {
        var query = key
        query[kSecReturnData as String] = true
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        if status == errSecItemNotFound { return nil }
        if status == errSecInteractionNotAllowed { throw Notice("请解锁以访问手机邮箱凭据。") }
        guard status == errSecSuccess, let data = value as? Data else {
            throw Notice("无法读取手机邮箱钥匙串（\(status)）。请检查安装签名及钥匙串权限。")
        }
        return try JSONDecoder().decode(Self.self, from:data)
    }
    func save() throws {
        let data = try JSONEncoder().encode(self)
        var fields: [String:Any] = [kSecValueData as String:data,kSecAttrAccessible as String:kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        let status = SecItemUpdate(Self.key as CFDictionary, fields as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw Notice("无法保存邮箱授权。") }
        fields.merge(Self.key) { old,_ in old }
        guard SecItemAdd(fields as CFDictionary, nil) == errSecSuccess else { throw Notice("无法保存邮箱授权。") }
    }
    static func remove() throws {
        let status = SecItemDelete(key as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Notice("无法移除邮箱授权。") }
    }
}

struct InboxHeader {
    let from: String
    let subject: String
    let date: String

    init(_ bytes: Data) {
        let text = String(decoding:bytes,as:UTF8.self).replacingOccurrences(of:#"\r?\n[ \t]+"#,with:" ",options:.regularExpression)
        var fields = [String:String]()
        for line in text.components(separatedBy:"\r\n") {
            let parts = line.split(separator:":",maxSplits:1)
            if parts.count == 2 {
                fields[parts[0].lowercased()] = Self.decode(String(parts[1]).trimmingCharacters(in:.whitespaces))
            }
        }
        from = fields["from"] ?? "未知发件人"
        subject = fields["subject"] ?? "无主题"
        date = fields["date"] ?? ""
    }

    private static func decode(_ text: String) -> String {
        let regex = try! NSRegularExpression(pattern:#"=\?([^? ]+)\?([BbQq])\?([^?]*)\?="#)
        var out = text as NSString
        for m in regex.matches(in:text,range:NSRange(location:0,length:out.length)).reversed() {
            let encoding = out.substring(with:m.range(at:1)).lowercased()
            let token = out.substring(with:m.range(at:3))
            var data: Data?
            if out.substring(with:m.range(at:2)).lowercased() == "b" {
                data = Data(base64Encoded:token)
            } else {
                let bytes = Array(token.utf8)
                var decoded = Data(), i = 0
                while i < bytes.count {
                    if bytes[i] == 61, i+2 < bytes.count, let b = UInt8(String(decoding:bytes[i+1...i+2],as:UTF8.self),radix:16) {
                        decoded.append(b); i += 3
                    } else { decoded.append(bytes[i] == 95 ? 32 : bytes[i]); i += 1 }
                }
                data = decoded
            }
            let charset = CFStringConvertIANACharSetNameToEncoding(encoding as CFString)
            if let data, charset != kCFStringEncodingInvalidId,
               let value = String(data:data,encoding:String.Encoding(rawValue:CFStringConvertEncodingToNSStringEncoding(charset))) {
                out = out.replacingCharacters(in:m.range,with:value) as NSString
            }
        }
        return String((out as String).prefix(300))
    }
}

final class InboxReader {
    private let connection: NWConnection
    private var buffer = Data()
    private let crlf = Data([13,10])
    init(connection: NWConnection) { self.connection = connection }
    convenience init(_ host: String) { self.init(connection:NWConnection(host:.init(host),port:993,using:.tls)) }

    private func fill() async throws {
        let chunk: Data = try await withCheckedThrowingContinuation { continuation in
            connection.receive(minimumIncompleteLength:1,maximumLength:16_384) { bytes,_,_,error in
                if let bytes, !bytes.isEmpty { continuation.resume(returning:bytes) }
                else { continuation.resume(throwing:error ?? Notice("邮箱连接已关闭。") as Error) }
            }
        }
        buffer.append(chunk)
    }
    private func line() async throws -> String {
        while buffer.range(of:crlf) == nil {
            guard buffer.count < 32_768 else { throw Notice("邮箱响应格式无效。") }
            try await fill()
        }
        let end = buffer.range(of:crlf)!
        let line = String(decoding:buffer[..<end.lowerBound],as:UTF8.self)
        buffer.removeSubrange(buffer.startIndex..<end.upperBound)
        return line
    }
    private func literal(_ count: Int) async throws -> Data {
        guard (0...32_768).contains(count) else { throw Notice("邮件标题数据过大。") }
        while buffer.count < count { try await fill() }
        let data = Data(buffer.prefix(count))
        buffer.removeFirst(count)
        return data
    }
    private func command(_ tag: String, _ body: String) async throws -> ([String],[InboxHeader]) {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void,Error>) in
            connection.send(content:Data("\(tag) \(body)\r\n".utf8),completion:.contentProcessed { error in
                if let error { continuation.resume(throwing:error) } else { continuation.resume() }
            })
        }
        var lines = [String](), headers = [InboxHeader]()
        for _ in 0..<500 {
            let text = try await line()
            if text.hasPrefix(tag + " ") {
                guard text.split(separator:" ").dropFirst().first?.uppercased() == "OK" else {
                    throw Notice(tag == "A1" ? "邮箱拒绝登录。请检查邮箱、应用专用密码和 IMAP 设置。" : "邮箱未允许本次收件箱查询。")
                }
                return (lines,headers)
            }
            if text.uppercased().hasPrefix("* BYE") { throw Notice("邮箱已结束连接。") }
            if text.hasSuffix("}"), let mark = text.lastIndex(of:"{"),
               let size = Int(text[text.index(after:mark)..<text.index(before:text.endIndex)]) {
                let data = try await literal(size)
                if tag == "A3", text.uppercased().contains("BODY[HEADER.FIELDS") { if headers.count < 15 { headers.append(InboxHeader(data)) } }
            } else if tag == "A2", text.uppercased().hasSuffix(" EXISTS") { lines.append(text) }
        }
        throw Notice("邮箱响应超过本次查询范围。")
    }
    static func quote(_ text: String) throws -> String {
        guard !text.isEmpty, text.utf8.count <= 255, text.utf8.allSatisfy({ (32...126).contains($0) }) else {
            throw Notice("邮箱登录名或专用密码的格式无效。")
        }
        return "\"" + text.replacingOccurrences(of:"\\",with:"\\\\").replacingOccurrences(of:"\"",with:"\\\"") + "\""
    }

    func read(_ login: InboxLogin) async throws -> [InboxHeader] {
        let user = try Self.quote(login.user), password = try Self.quote(login.password)
        let queue = DispatchQueue(label:"jarvis.inbox")
        let timeout = DispatchWorkItem { [connection] in connection.cancel() }
        queue.asyncAfter(deadline:.now()+20,execute:timeout)
        defer { timeout.cancel(); connection.cancel() }
        connection.start(queue:queue)
        return try await withTaskCancellationHandler {
            let greeting = try await line()
            guard greeting.uppercased().hasPrefix("* OK") else { throw Notice("无法建立邮箱连接。") }
            _ = try await command("A1","LOGIN \(user) \(password)")
            let (lines,_) = try await command("A2","EXAMINE INBOX")
            guard let last = lines.last, let count = Int(last.split(separator:" ").dropFirst().first ?? ""), count >= 0 else { throw Notice("无法读取邮箱状态。") }
            if count == 0 { return [] }
            let (_,headers) = try await command("A3","FETCH \(max(1,count-14)):\(count) (BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)]<0.8192>)")
            return headers.reversed()
        } onCancel: { [connection] in connection.cancel() }
    }
}

enum PhoneInbox {
    static func read(login: InboxLogin, filter: String = "") async throws -> String {
        let rows = try await InboxReader(login.provider.host).read(login)
        let result = rows.filter { filter.isEmpty || ($0.subject + " " + $0.from).localizedCaseInsensitiveContains(filter) }
        guard !result.isEmpty else { return "最近 15 封来信中没有匹配邮件。" }
        return result.map { "\($0.subject)\n\($0.from) · \($0.date)" }.joined(separator:"\n\n")
    }
}
