import Foundation
import WebKit

@MainActor
final class WorkspaceAccountReadClient {
    private struct Summary: Decodable {
        let unreadCount: Int
    }

    private struct NotificationReadState: Decodable {
        let readReferences: Set<UUID>
    }

    private let session: URLSession

    init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 5
        configuration.timeoutIntervalForResource = 5
        session = URLSession(configuration: configuration, delegate: WorkspaceReadRedirectDelegate(), delegateQueue: nil)
    }

    deinit { session.invalidateAndCancel() }

    func unreadCount(origin: WorkspaceOrigin, store: WKHTTPCookieStore) async -> Int? {
        let url = origin.url.appending(path: "api/chat/activity/summary")
        let summary: Summary? = await read(url, origin: origin, store: store)
        return summary?.unreadCount
    }

    func readNotificationReferences(_ references: [UUID], origin: WorkspaceOrigin, store: WKHTTPCookieStore) async -> Set<UUID>? {
        let url = origin.url.appending(path: "api/push/native/read-state").appending(queryItems: references.map {
            URLQueryItem(name: "reference", value: $0.uuidString.lowercased())
        })
        let state: NotificationReadState? = await read(url, origin: origin, store: store)
        return state?.readReferences
    }

    private func read<Value: Decodable>(_ url: URL, origin: WorkspaceOrigin, store: WKHTTPCookieStore) async -> Value? {
        guard let cookie = await sessionCookie(origin: origin, store: store), !Task.isCancelled else { return nil }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        guard let (data, response) = try? await session.data(for: request),
              let http = response as? HTTPURLResponse, http.url == url,
              http.statusCode == 200, http.mimeType == "application/json",
              let value = try? JSONDecoder().decode(Value.self, from: data),
              await sessionCookie(origin: origin, store: store) == cookie, !Task.isCancelled else { return nil }
        return value
    }

    private func sessionCookie(origin: WorkspaceOrigin, store: WKHTTPCookieStore) async -> String? {
        guard let host = origin.url.host?.lowercased() else { return nil }
        let secure = origin.url.scheme == "https"
        let name = secure ? "__Secure-eldstad.session_token" : "eldstad.session_token"
        let cookies = await store.allCookies()
        guard let cookie = cookies.first(where: {
            $0.name == name && $0.domain.lowercased() == host && $0.path == "/" && $0.isSecure == secure
                && ($0.expiresDate.map { $0 > Date() } ?? true)
        }) else { return nil }
        return HTTPCookie.requestHeaderFields(with: [cookie])["Cookie"]
    }
}
