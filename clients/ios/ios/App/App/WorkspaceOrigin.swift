import Foundation

struct WorkspaceOrigin {
    let url: URL

    init?(_ value: String) {
        guard var components = URLComponents(string: value),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(), !host.isEmpty,
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              ["", "/"].contains(components.percentEncodedPath),
              components.port.map({ (1...65535).contains($0) }) ?? true
        else { return nil }

        #if DEBUG
        let isLocalDemo = scheme == "http" && ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host)
        #else
        let isLocalDemo = false
        #endif

        guard scheme == "https" || isLocalDemo else { return nil }
        components.scheme = scheme
        components.host = host
        components.path = ""
        if components.port == Self.defaultPort(scheme) { components.port = nil }
        guard let url = components.url else { return nil }
        self.url = url
    }

    func contains(_ other: URL) -> Bool {
        guard let scheme = url.scheme, other.scheme?.lowercased() == scheme,
              let host = url.host, other.host?.lowercased() == host.lowercased(),
              other.user == nil, other.password == nil else { return false }
        let defaultPort = Self.defaultPort(scheme)
        return (url.port ?? defaultPort) == (other.port ?? defaultPort)
    }

    func messageURL(_ path: String) -> URL? {
        guard path.range(
            of: #"^/messages/[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$"#,
            options: .regularExpression
        ) != nil else { return nil }
        return url.appending(path: path)
    }

    func notificationURL(_ path: String) -> URL? {
        if Self.relayReference(path) != nil { return url.appending(path: path) }
        return messageURL(path)
    }

    static func relayReference(_ path: String) -> UUID? {
        let prefix = "/native-notifications/"
        guard path.hasPrefix(prefix) else { return nil }
        let reference = String(path.dropFirst(prefix.count))
        guard reference.utf8.count == 36 else { return nil }
        return UUID(uuidString: reference)
    }

    private static func defaultPort(_ scheme: String) -> Int {
        scheme == "https" ? 443 : 80
    }
}
