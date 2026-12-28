import Foundation
import Combine

func jsLiteral(_ text: String) -> String {
    guard let data = try? JSONEncoder().encode(text), let json = String(data: data, encoding: .utf8) else {
        return "\"\""
    }
    return json
}

enum HostKind: String, Codable {
    case local
    case remote
}

struct HostProfile: Codable, Equatable {
    // 旧版启动前就会写入 "local"，不能据此判断用户选过本机。
    // 换用只在本机服务就绪后才保存的 ID，已保存的远程 UUID 继续有效。
    static let localId = "local-ready"
    static let localDefault = HostProfile(id: localId, name: "本机", kind: .local, urlString: "")

    var id: String
    var name: String
    var kind: HostKind
    var urlString: String

    var isLocal: Bool { kind == .local }
    var remoteURL: URL? { kind == .remote ? HostStore.normalizeURL(urlString) : nil }

    var displayAddress: String {
        guard let url = remoteURL, let hostname = url.host else { return urlString }
        if let port = url.port, !((url.scheme == "http" && port == 80) || (url.scheme == "https" && port == 443)) {
            return "\(hostname):\(port)"
        }
        return hostname
    }
}

enum HostValidationError: LocalizedError {
    case emptyName
    case invalidURL

    var errorDescription: String? {
        switch self {
        case .emptyName:
            return "请填写连接名称。"
        case .invalidURL:
            return "请只填写服务地址和端口，如 http://192.168.1.10:8899。密码请在登录页输入。"
        }
    }
}

/// 保留原有的远程列表和 ID。本机单独开关，始终排在远程连接之后。
final class HostStore: ObservableObject {
    static let hostsKey = "easyTellShellHostsV1"
    static let activeHostIdKey = "easyTellShellActiveHostIdV1"
    private static let localEnabledKey = "easyTellShellLocalEnabled"

    private let defaults: UserDefaults
    @Published private(set) var remotes: [HostProfile] = []
    @Published private(set) var localEnabled = false

    var hosts: [HostProfile] {
        localEnabled ? remotes + [.localDefault] : remotes
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        if let data = defaults.data(forKey: Self.hostsKey),
           let decoded = try? JSONDecoder().decode([HostProfile].self, from: data) {
            remotes = decoded.filter(Self.isValidRemote)
        }
        localEnabled = defaults.bool(forKey: Self.localEnabledKey)
        if !localEnabled { forgetIfActive(HostProfile.localId) }
    }

    func setLocalEnabled(_ enabled: Bool) {
        localEnabled = enabled
        defaults.set(enabled, forKey: Self.localEnabledKey)
        if !enabled { forgetIfActive(HostProfile.localId) }
    }

    private static func isValidRemote(_ host: HostProfile) -> Bool {
        host.kind == .remote && !host.id.isEmpty && host.remoteURL != nil
    }

    private static func validate(name: String, rawURL: String) -> Result<(String, URL), HostValidationError> {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .failure(.emptyName) }
        guard let normalized = normalizeURL(rawURL) else { return .failure(.invalidURL) }
        return .success((trimmed, normalized))
    }

    func saveRemotes(_ remotes: [HostProfile]) {
        let clean = remotes.filter(Self.isValidRemote)
        if let data = try? JSONEncoder().encode(clean) {
            defaults.set(data, forKey: Self.hostsKey)
            self.remotes = clean
        }
    }

    func activeHost() -> HostProfile? {
        let savedId = defaults.string(forKey: Self.activeHostIdKey)
        return hosts.first { $0.id == savedId }
    }

    func setActiveHostId(_ id: String) {
        defaults.set(id, forKey: Self.activeHostIdKey)
    }

    func addRemote(name: String, rawURL: String) -> Result<HostProfile, HostValidationError> {
        switch Self.validate(name: name, rawURL: rawURL) {
        case .failure(let error):
            return .failure(error)
        case .success(let (trimmedName, normalized)):
            let profile = HostProfile(id: UUID().uuidString, name: trimmedName, kind: .remote, urlString: normalized.absoluteString)
            saveRemotes(remotes + [profile])
            return .success(profile)
        }
    }

    func updateRemote(id: String, name: String, rawURL: String) -> Result<HostProfile, HostValidationError> {
        switch Self.validate(name: name, rawURL: rawURL) {
        case .failure(let error):
            return .failure(error)
        case .success(let (trimmedName, normalized)):
            var remotes = self.remotes
            guard let index = remotes.firstIndex(where: { $0.id == id }) else {
                return addRemote(name: trimmedName, rawURL: normalized.absoluteString)
            }
            remotes[index].name = trimmedName
            remotes[index].urlString = normalized.absoluteString
            saveRemotes(remotes)
            return .success(remotes[index])
        }
    }

    func removeRemote(id: String) {
        saveRemotes(remotes.filter { $0.id != id })
        forgetIfActive(id)
    }

    private func forgetIfActive(_ id: String) {
        if defaults.string(forKey: Self.activeHostIdKey) == id {
            defaults.removeObject(forKey: Self.activeHostIdKey)
        }
    }

    /// 规范化 http/https URL：未写协议时 .ts.net 补 https://，其余补 http://。
    static func normalizeURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains(where: { $0.isWhitespace }) else { return nil }

        let candidate: String
        if trimmed.contains("://") {
            candidate = trimmed
        } else {
            let hostPart = trimmed.split(separator: "/", maxSplits: 1).first.map(String.init) ?? trimmed
            let hostOnly = hostPart.split(separator: ":", maxSplits: 1).first.map(String.init)?.lowercased() ?? ""
            candidate = (hostOnly.hasSuffix(".ts.net") ? "https://" : "http://") + trimmed
        }

        guard var components = URLComponents(string: candidate),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              components.path.isEmpty || components.path == "/",
              (1...65535).contains(components.port ?? 80),
              let host = components.host, !host.isEmpty else {
            return nil
        }
        components.scheme = scheme
        if components.path.isEmpty { components.path = "/" }
        return components.url
    }
}
