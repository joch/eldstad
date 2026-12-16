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

extension WorkspaceOrigin {
    func invitationURL(_ path: String) -> URL? {
        guard path.range(of: #"^/join#eld_(link|inv)_[A-Za-z0-9_-]{43}\z"#, options: .regularExpression) != nil
        else { return nil }
        return URL(string: path, relativeTo: url)?.absoluteURL
    }

    static func validGoogleToken(_ value: String) -> Bool {
        value.range(of: #"^[A-Za-z0-9_-]{43}\z"#, options: .regularExpression) != nil
    }

    func googleBrowserURL(_ value: String) -> URL? {
        let prefix = url.absoluteString + "/api/auth/google/browser?ticket="
        guard value.hasPrefix(prefix), Self.validGoogleToken(String(value.dropFirst(prefix.count))) else { return nil }
        return URL(string: value)
    }

    static func googleResult(_ callback: URL?, state: String) -> [String: String] {
        let failure = ["error": "failed"]
        // A browser redirect can carry an empty fragment through to the app.
        // Match the exact endpoint and validate the two query items independently.
        guard let callback, callback.absoluteString.hasPrefix("cloud.eldstad.app://google/callback?"),
              let components = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              components.fragment?.isEmpty != false,
              let items = components.queryItems, items.count == 2,
              items.contains(URLQueryItem(name: "state", value: state)),
              let result = items.first(where: { $0.name != "state" }), let value = result.value
        else { return failure }

        if result.name == "code", validGoogleToken(value) { return ["code": value] }
        if result.name == "error", value.range(of: #"^[a-z0-9_]{1,64}\z"#, options: .regularExpression) != nil {
            return ["error": value]
        }
        return failure
    }
}
