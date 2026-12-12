import Foundation
import WebKit

@MainActor
final class WorkspaceActivityClient {
    private struct Summary: Decodable {
        let unreadCount: Int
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

    func unreadCount(origin: WorkspaceOrigin, store: WKWebsiteDataStore) async -> Int? {
        let cookies = store.httpCookieStore
        var cookieHeader = await sessionCookie(origin: origin, store: cookies)
        if cookieHeader == nil && !Task.isCancelled {
            // WebKit can return an empty cookie list from a saved store that has not been opened yet.
            _ = await store.dataRecords(ofTypes: [WKWebsiteDataTypeCookies])
            cookieHeader = await sessionCookie(origin: origin, store: cookies)
        }
        guard let cookie = cookieHeader, !Task.isCancelled else { return nil }
        let url = origin.url.appending(path: "api/chat/activity/summary")
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        // The same read-only summary drives the workspace Activity view.
        guard let (data, response) = try? await session.data(for: request),
              let http = response as? HTTPURLResponse, http.url == url,
              http.statusCode == 200, http.mimeType == "application/json",
              let summary = try? JSONDecoder().decode(Summary.self, from: data), summary.unreadCount >= 0,
              await sessionCookie(origin: origin, store: cookies) == cookie else { return nil }
        return summary.unreadCount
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
