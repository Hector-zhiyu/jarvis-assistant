import Foundation
import Security

enum AssistantMode: String, CaseIterable, Codable, Identifiable {
    case daily
    case focus
    case brief

    var id: String { rawValue }

    var title: String {
        switch self {
        case .daily: "日常"
        case .focus: "专注"
        case .brief: "简报"
        }
    }

    var symbol: String {
        switch self {
        case .daily: "sparkle"
        case .focus: "scope"
        case .brief: "list.bullet.rectangle"
        }
    }
}

struct PhoneDevice: Codable, Equatable {
    let id: String
    let name: String
}

struct PhonePairing: Codable, Equatable {
    let origin: URL
    let token: String
    let device: PhoneDevice

    var key: String { "\(origin.absoluteString)|\(device.id)" }
}

struct MacAvailability: Decodable, Equatable {
    let macOnline: Bool
    let lastSeenAt: String?
    let device: PhoneDevice
}

struct MacTask: Codable, Equatable, Identifiable {
    struct Progress: Codable, Equatable {
        let message: String?
        let percent: Double?
    }

    struct Approval: Codable, Equatable, Identifiable {
        let id: String
        let title: String
        let description: String
        let preview: String?
        let confirmLabel: String?
    }

    let id: String
    let title: String
    let status: String
    let updatedAt: String?
    let progress: Progress?
    let summary: String?
    let error: String?
    let approval: Approval?

    var inProgress: Bool {
        ["queued", "running", "approval"].contains(status)
    }

    var statusTitle: String {
        switch status {
        case "queued": "已排队"
        case "running": "执行中"
        case "approval": "待确认"
        case "succeeded": "已完成"
        case "failed": "失败"
        case "cancelled": "已取消"
        case "interrupted": "已中断"
        case "blocked": "受阻"
        default: "状态更新中"
        }
    }
}

struct MemoryItem: Codable, Equatable, Identifiable {
    let id: String
    let text: String
    let createdAt: String?
}

struct TaskArtifact: Decodable, Identifiable {
    let id: String
    let filename: String
    let mediaType: String
    let size: Int64
}

struct Notice: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

enum PhoneRelayError: LocalizedError {
    case invalidOrigin
    case invalidResponse
    case server(status: Int, code: String?, message: String?)
    case keychain
    case notPaired

    var errorDescription: String? {
        switch self {
        case .invalidOrigin:
            return "请输入完整的 HTTPS 服务地址，例如 https://jarvis.example.com。"
        case .invalidResponse:
            return "服务返回了无法识别的数据。请确认手机和中转服务版本一致。"
        case let .server(status, code, message):
            if status == 401 {
                return code?.lowercased() == "invalid_pair_code"
                    ? "配对码无效或已过期。请在 Mac 上重新生成。"
                    : "连接授权已失效。请检查设备配对。"
            }
            return message ?? "服务暂时无法处理请求（\(status)）。"
        case .keychain:
            return "系统钥匙串暂时不可访问。请解锁手机后重试。"
        case .notPaired:
            return "先配对贾维斯。"
        }
    }

    var shouldRetry: Bool {
        switch self {
        case .server(let status, _, _):
            status == 408 || status == 429 || (500...599).contains(status)
        case .invalidResponse:
            true
        default:
            false
        }
    }

    var requiresPairing: Bool {
        if case .server(401, _, _) = self { return true }
        return false
    }
}

enum PairingKeychain {
    private static var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: (Bundle.main.bundleIdentifier ?? "org.example.jarvisassistant") + ".Relay",
            kSecAttrAccount as String: "pairing"
        ]
    }

    static func load() throws -> PhonePairing? {
        var read = query
        read[kSecReturnData as String] = true
        read[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else {
            throw PhoneRelayError.keychain
        }
        return try JSONDecoder().decode(PhonePairing.self, from: data)
    }

    static func save(_ pairing: PhonePairing) throws {
        let data = try JSONEncoder().encode(pairing)
        let update = [kSecValueData as String: data]
        let status = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw PhoneRelayError.keychain }
        var add = query
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        guard SecItemAdd(add as CFDictionary, nil) == errSecSuccess else {
            throw PhoneRelayError.keychain
        }
    }

    static func remove() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw PhoneRelayError.keychain
        }
    }
}

private final class NoRelayRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

struct PhoneRelay {
    struct ChatTurn: Codable { let role: String; let text: String }
    struct RealtimeSecret: Decodable {
        let value: String
        let expiresAt: TimeInterval?
        let model: String
        let voice: String

        enum CodingKeys: String, CodingKey {
            case value, model, voice
            case expiresAt = "expires_at"
        }
    }
    private struct PairRequest: Encodable { let code: String; let name: String }
    private struct PairResponse: Decodable { let token: String; let device: PhoneDevice }
    private struct TaskRequest: Encodable { let requestId: UUID; let instruction: String }
    private struct TaskResponse: Decodable { let task: MacTask }
    private struct TaskList: Decodable { let tasks: [MacTask] }
    private struct Decision: Encodable { let approvalId: String; let allowed: Bool }
    private struct Chat: Encodable { let text: String; let mode: AssistantMode; let history: [ChatTurn]; let requestId: UUID }
    private struct ChatResponse: Decodable { let message: String }
    private struct RealtimeRequest: Encodable { let mode: String; let connectionId = UUID() }
    private struct MemoryRequest: Encodable { let text: String }
    private struct MemoryList: Decodable { let items: [MemoryItem] }
    private struct MemoryResponse: Decodable { let item: MemoryItem }
    private struct ArtifactList: Decodable { let artifacts: [TaskArtifact] }
    private struct PushToken: Encodable { let token: String }
    private struct OK: Decodable { let ok: Bool }
    private struct Failure: Decodable {
        struct Detail: Decodable { let code: String; let message: String }
        let error: Detail
    }

    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 25
        configuration.timeoutIntervalForResource = 100
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        return URLSession(configuration: configuration, delegate: NoRelayRedirect(), delegateQueue: nil)
    }()

    let origin: URL
    private let token: String?

    init(pairing: PhonePairing) {
        origin = pairing.origin
        token = pairing.token
    }

    private init(origin: URL, token: String? = nil) {
        self.origin = origin
        self.token = token
    }

    static func validOrigin(_ input: String) throws -> URL {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var components = URLComponents(string: text),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(), !host.isEmpty,
              components.user == nil, components.password == nil,
              components.percentEncodedQuery == nil, components.percentEncodedFragment == nil,
              components.percentEncodedPath.isEmpty || components.percentEncodedPath == "/",
              components.port.map({ (1...65535).contains($0) }) ?? true else {
            throw PhoneRelayError.invalidOrigin
        }
        #if targetEnvironment(simulator) || JARVIS_RELAY_TESTS
        let permitsDevelopmentHTTP = scheme == "http" && ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host)
        #else
        guard host != "localhost", !host.hasSuffix(".localhost"), !host.hasPrefix("127."),
              host != "::1", host != "[::1]", host != "0.0.0.0" else {
            throw PhoneRelayError.invalidOrigin
        }
        let permitsDevelopmentHTTP = false
        #endif
        guard scheme == "https" || permitsDevelopmentHTTP else {
            throw PhoneRelayError.invalidOrigin
        }
        components.scheme = scheme
        components.host = host
        components.path = ""
        guard let origin = components.url else { throw PhoneRelayError.invalidOrigin }
        return origin
    }

    static func pair(origin: String, code: String, name: String) async throws -> PhonePairing {
        let url = try validOrigin(origin)
        let relay = PhoneRelay(origin: url)
        let result: PairResponse = try await relay.post(PairRequest(code: code, name: name), to: ["pairs"])
        guard !result.token.isEmpty else { throw PhoneRelayError.invalidResponse }
        return PhonePairing(origin: url, token: result.token, device: result.device)
    }

    static func realtime(origin: URL, token: String, mode: String) async throws -> RealtimeSecret {
        let checked = try validOrigin(origin.absoluteString)
        return try await PhoneRelay(origin: checked, token: token).post(RealtimeRequest(mode: mode), to: ["realtime"])
    }

    func status() async throws -> MacAvailability {
        try await request(["status"])
    }

    func submit(id: UUID, instruction: String) async throws -> MacTask {
        let response: TaskResponse = try await post(TaskRequest(requestId: id, instruction: instruction), to: ["tasks"])
        return response.task
    }

    func tasks() async throws -> [MacTask] {
        let response: TaskList = try await request(["tasks"])
        return response.tasks
    }

    func task(id: String) async throws -> MacTask {
        let response: TaskResponse = try await request(["tasks", id])
        return response.task
    }

    func decide(task: String, approval: String, allowed: Bool) async throws {
        let response: OK = try await post(Decision(approvalId: approval, allowed: allowed), to: ["tasks", task, "decision"])
        guard response.ok else { throw PhoneRelayError.invalidResponse }
    }

    func chat(_ text: String, mode: AssistantMode, history: [ChatTurn], requestID: UUID) async throws -> String {
        let response: ChatResponse = try await post(Chat(text: text, mode: mode, history: history, requestId: requestID), to: ["chat"])
        return response.message
    }

    func memory() async throws -> [MemoryItem] {
        let response: MemoryList = try await request(["memory"])
        return response.items
    }

    func remember(_ text: String) async throws -> MemoryItem {
        let response: MemoryResponse = try await post(MemoryRequest(text: text), to: ["memory"])
        return response.item
    }

    func forget(id: String) async throws {
        let response: OK = try await request(["memory", id], method: "DELETE")
        guard response.ok else { throw PhoneRelayError.invalidResponse }
    }

    func registerPush(_ token: String) async throws {
        let response: OK = try await post(PushToken(token: token), to: ["push-token"])
        guard response.ok else { throw PhoneRelayError.invalidResponse }
    }

    func artifacts(taskID: String) async throws -> [TaskArtifact] {
        let response: ArtifactList = try await request(["tasks", taskID, "artifacts"])
        return response.artifacts
    }

    func download(taskID: String, artifact: TaskArtifact) async throws -> URL {
        guard artifact.size >= 0, artifact.size <= 10 * 1_024 * 1_024 else {
            throw Notice("文件超过手机可下载的大小。")
        }
        var request = try signedRequest(["tasks", taskID, "artifacts", artifact.id])
        request.setValue("application/octet-stream", forHTTPHeaderField: "Accept")
        let (temporary, response) = try await Self.session.download(for: request)
        defer { try? FileManager.default.removeItem(at: temporary) }
        guard let response = response as? HTTPURLResponse else { throw PhoneRelayError.invalidResponse }
        guard (200...299).contains(response.statusCode) else {
            let data = try? Data(contentsOf: temporary)
            let detail = data.flatMap { try? JSONDecoder().decode(Failure.self, from: $0) }?.error
            throw PhoneRelayError.server(status: response.statusCode, code: detail?.code, message: detail?.message)
        }
        let attributes = try FileManager.default.attributesOfItem(atPath: temporary.path)
        guard (attributes[.size] as? NSNumber)?.int64Value == artifact.size else {
            throw Notice("文件未完整下载，请重试。")
        }
        let manager = FileManager.default
        let cache = try manager.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let folder = cache.appendingPathComponent("JarvisFiles", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try manager.createDirectory(at: folder, withIntermediateDirectories: true)
        let title = String(artifact.filename.unicodeScalars.map { scalar -> Character in
            CharacterSet.controlCharacters.contains(scalar) || "/\\:".unicodeScalars.contains(scalar) ? "_" : Character(String(scalar))
        }.prefix(160))
        let destination = folder.appendingPathComponent(title.isEmpty || title == "." || title == ".." ? "文件" : title)
        try manager.moveItem(at: temporary, to: destination)
        #if os(iOS)
        try manager.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: destination.path)
        #endif
        return destination
    }

    private func post<Body: Encodable, Response: Decodable>(_ value: Body, to path: [String]) async throws -> Response {
        try await request(path, method: "POST", body: JSONEncoder().encode(value))
    }

    private func request<Response: Decodable>(
        _ path: [String], method: String = "GET", body: Data? = nil
    ) async throws -> Response {
        let request = try signedRequest(path, method: method, body: body)
        let (data, response) = try await Self.session.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw PhoneRelayError.invalidResponse }
        let decoder = JSONDecoder()
        guard (200...299).contains(response.statusCode) else {
            let detail = (try? decoder.decode(Failure.self, from: data))?.error
            throw PhoneRelayError.server(status: response.statusCode, code: detail?.code, message: detail?.message)
        }
        guard let value = try? decoder.decode(Response.self, from: data) else {
            throw PhoneRelayError.invalidResponse
        }
        return value
    }

    private func signedRequest(
        _ path: [String], method: String = "GET", body: Data? = nil
    ) throws -> URLRequest {
        guard path.allSatisfy({
            !$0.isEmpty && $0.utf8.allSatisfy {
                (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
            }
        }) else { throw PhoneRelayError.invalidResponse }
        var url = (["v1"] + path).reduce(origin) { $0.appendingPathComponent($1) }
        if path == ["realtime"] {
            var components = URLComponents(url: url, resolvingAgainstBaseURL: false)!
            components.queryItems = [URLQueryItem(name: "connection", value: UUID().uuidString)]
            url = components.url!
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData)
        request.httpMethod = method
        request.timeoutInterval = path == ["chat"] ? 90 : 25
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-store, no-cache", forHTTPHeaderField: "Cache-Control")
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }
}

func jarvisDate(_ text: String?) -> Date? {
    guard let text else { return nil }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions.insert(.withFractionalSeconds)
    if let date = formatter.date(from: text) { return date }
    formatter.formatOptions.remove(.withFractionalSeconds)
    return formatter.date(from: text)
}
