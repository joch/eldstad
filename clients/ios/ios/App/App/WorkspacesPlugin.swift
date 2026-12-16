@preconcurrency import Capacitor
import Foundation
import UIKit
import WebKit

private struct WorkspaceSession: Decodable {
    let demo: Bool
    let setupRequired: Bool
    let signedIn: Bool

    private struct User: Decodable {
        let id: String
    }

    enum CodingKeys: String, CodingKey {
        case user, demo, setupRequired
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        if try values.decodeNil(forKey: .user) {
            signedIn = false
        } else {
            let user = try values.decode(User.self, forKey: .user)
            guard !user.id.isEmpty else {
                throw DecodingError.dataCorruptedError(forKey: .user, in: values, debugDescription: "Expected a user ID.")
            }
            signedIn = true
        }
        demo = try values.decode(Bool.self, forKey: .demo)
        setupRequired = try values.decode(Bool.self, forKey: .setupRequired)
    }
}

final class WorkspaceReadRedirectDelegate: NSObject, URLSessionTaskDelegate {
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

private func readWorkspaceSession(_ request: URLRequest, timeout: TimeInterval) async throws -> WorkspaceSession? {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpShouldSetCookies = false
    configuration.httpCookieAcceptPolicy = .never
    configuration.httpCookieStorage = nil
    configuration.urlCredentialStorage = nil
    configuration.timeoutIntervalForRequest = timeout
    configuration.timeoutIntervalForResource = timeout
    configuration.urlCache = nil
    let session = URLSession(configuration: configuration, delegate: WorkspaceReadRedirectDelegate(), delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }

    let (data, response) = try await session.data(for: request)
    guard let response = response as? HTTPURLResponse,
          response.url == request.url,
          response.statusCode == 200,
          response.mimeType == "application/json" else { return nil }
    return try? JSONDecoder().decode(WorkspaceSession.self, from: data)
}

@MainActor private final class WorkspaceSignInProbe: NSObject, WKNavigationDelegate {
    private enum Result { case signedIn, signedOut, unavailable }

    private let origin: WorkspaceOrigin
    private let endpoint: URL
    private let webView: WKWebView
    private var continuation: CheckedContinuation<Result, Never>?
    private var timer: Task<Void, Never>?

    init(origin: WorkspaceOrigin, store: WKWebsiteDataStore) {
        self.origin = origin
        endpoint = origin.url.appending(path: "api/session")
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = store
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        webView.navigationDelegate = self
    }

    func check(timeout: TimeInterval) async -> Bool {
        await checkSession(timeout: timeout) == .signedIn
    }

    func disablePush(timeout: TimeInterval) async throws {
        switch await checkSession(timeout: timeout) {
        case .signedIn:
            try await WorkspacePushSubscription.unsubscribe(in: webView, origin: origin)
        case .signedOut:
            break
        case .unavailable:
            throw WorkspacePushError.connection
        }
    }

    private func checkSession(timeout: TimeInterval) async -> Result {
        // A navigation wakes an inactive store on cold launch and lets WebKit attach its own cookies.
        await withCheckedContinuation { continuation in
            self.continuation = continuation
            timer = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(timeout)) } catch { return }
                self?.finish(.unavailable)
            }
            webView.load(URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData))
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let matches = action.targetFrame?.isMainFrame == true && action.request.url == endpoint
        decisionHandler(matches ? .allow : .cancel)
        if !matches { finish(.unavailable) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigation: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let response = navigation.response as? HTTPURLResponse
        let matches = navigation.isForMainFrame && response?.url == endpoint
            && response?.statusCode == 200 && response?.mimeType == "application/json"
        decisionHandler(matches ? .allow : .cancel)
        if !matches { finish(.unavailable) }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.evaluateJavaScript("document.body.textContent", in: nil, in: .defaultClient) { [weak self] result in
            let text = (try? result.get()) as? String
            let session = text.flatMap { try? JSONDecoder().decode(WorkspaceSession.self, from: Data($0.utf8)) }
            guard let session else { self?.finish(.unavailable); return }
            self?.finish(session.signedIn && !session.setupRequired ? .signedIn : .signedOut)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        finish(.unavailable)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        finish(.unavailable)
    }

    private func finish(_ result: Result) {
        guard let continuation else { return }
        self.continuation = nil
        timer?.cancel()
        webView.stopLoading()
        continuation.resume(returning: result)
    }
}

@objc(WorkspacesPlugin)
final class WorkspacesPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "WorkspacesPlugin"
    let jsName = "Workspaces"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "verify", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "launchTarget", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
    ]

    // Keep stores alive when their WebViews are closed. WebKit writes their data asynchronously.
    @MainActor private var websiteDataStores: [UUID: WKWebsiteDataStore] = [:]
    private static let preferredWorkspaceKey = "eldstad.preferredSignedInWorkspace"

    @objc func verify(_ call: CAPPluginCall) {
        guard let origin = call.getString("url").flatMap(WorkspaceOrigin.init) else {
            call.reject("Enter just the HTTPS address, like https://chat.example.com, without a channel or message link.")
            return
        }

        Task {
            do {
                let request = URLRequest(url: origin.url.appending(path: "api/session"), cachePolicy: .reloadIgnoringLocalCacheData)
                guard let session = try await readWorkspaceSession(request, timeout: 10), !session.signedIn else {
                    call.reject("That address didn’t return an Eldstad workspace. Check the URL and try again.")
                    return
                }
                call.resolve(["origin": origin.url.absoluteString])
            } catch {
                call.reject("Couldn’t reach this workspace. Check the address and your connection.")
            }
        }
    }

    private func workspaceEntries(_ call: CAPPluginCall) -> [WorkspaceEntry] {
        var ids = Set<UUID>()
        return (call.getArray("workspaces", JSObject.self) ?? []).compactMap { entry -> WorkspaceEntry? in
            guard let id = (entry["id"] as? String).flatMap(UUID.init(uuidString:)),
                  let origin = (entry["origin"] as? String).flatMap(WorkspaceOrigin.init),
                  let name = entry["name"] as? String, !name.isEmpty,
                  ids.insert(id).inserted else { return nil }
            let source = entry["nameSource"] as? String
            return WorkspaceEntry(id: id, origin: origin, name: name, allowsServerName: source == "server" || source == "hostname")
        }
    }

    @objc func launchTarget(_ call: CAPPluginCall) {
        let workspaces = workspaceEntries(call)
        Task { @MainActor [weak self] in
            guard let self else { call.resolve(); return }
            let preferredID = UserDefaults.standard.string(forKey: Self.preferredWorkspaceKey).flatMap(UUID.init(uuidString:))
            let preferred = workspaces.first { $0.id == preferredID }
            let candidates = preferred.map { selected in [selected] + workspaces.filter { $0.id != selected.id } } ?? workspaces
            let deadline = ProcessInfo.processInfo.systemUptime + 8

            for workspace in candidates {
                let remaining = deadline - ProcessInfo.processInfo.systemUptime
                guard remaining > 0 else { break }
                let probe = WorkspaceSignInProbe(origin: workspace.origin, store: self.dataStore(for: workspace.id))
                if await probe.check(timeout: min(3, remaining)) {
                    call.resolve(["id": workspace.id.uuidString.lowercased()])
                    return
                }
            }
            call.resolve()
        }
    }

    @objc func open(_ call: CAPPluginCall) {
        let workspaces = workspaceEntries(call)
        guard let id = call.getString("id").flatMap(UUID.init(uuidString:)),
              let workspace = workspaces.first(where: { $0.id == id }) else {
            call.reject("This workspace’s details are invalid.")
            return
        }

        let path = call.getString("path")
        let destination: URL
        if let path {
            guard let message = workspace.origin.notificationURL(path) ?? workspace.origin.invitationURL(path) else {
                call.reject("This workspace link is invalid.")
                return
            }
            destination = message
        } else {
            destination = workspace.origin.url
        }

        DispatchQueue.main.async { [weak self] in
            guard let self, let parent = self.bridge?.viewController else {
                call.reject("Couldn’t open this workspace. Try again.")
                return
            }
            if path != nil, destination.fragment == nil,
               let navigation = parent.presentedViewController as? UINavigationController,
               let browser = navigation.topViewController as? WorkspaceBrowserController,
               browser.show(id, destination: destination) {
                call.resolve()
                return
            }
            guard parent.presentedViewController == nil else {
                call.reject("Return to Workspaces and try opening it again.")
                return
            }
            let browser = WorkspaceBrowserController(
                workspaces: workspaces,
                selectedID: id,
                destination: destination,
                dataStore: self.dataStore(for:),
                onWorkspaceName: { [weak self] id, name in
                    self?.notifyListeners("workspaceName", data: ["id": id.uuidString.lowercased(), "name": name])
                }
            )
            browser.onWorkspaceVisit = { id in
                UserDefaults.standard.set(id.uuidString, forKey: Self.preferredWorkspaceKey)
            }
            let navigation = UINavigationController(rootViewController: browser)
            navigation.setNavigationBarHidden(true, animated: false)
            navigation.modalPresentationStyle = .fullScreen
            parent.present(navigation, animated: true) { call.resolve() }
        }
    }

    @objc func remove(_ call: CAPPluginCall) {
        guard let id = call.getString("id").flatMap(UUID.init(uuidString:)) else {
            call.reject("This workspace’s details are invalid.")
            return
        }
        let origin = call.getString("origin").flatMap(WorkspaceOrigin.init)
        Task { @MainActor [weak self] in
            guard let self else { return }
            if WorkspacePushSubscription.hasPreference(for: id) {
                guard let origin else {
                    call.reject("This workspace’s details are invalid.")
                    return
                }
                do {
                    try WorkspacePushSubscription.removePreviewKeys(for: id, origin: origin)
                    if !WorkspacePushSubscription.usesRelay(for: id) {
                        try await self.disablePush(for: id, origin: origin)
                    }
                } catch {
                    call.reject("Couldn’t turn off this workspace’s notifications. Check your connection and try again.")
                    return
                }
            }
            do { try WorkspacePushRelay.shared.removeWorkspace(id, relayEnabled: WorkspacePushSubscription.usesRelay(for: id)) }
            catch {
                call.reject("Couldn’t turn off this workspace’s notifications. Try again.")
                return
            }
            WorkspacePushSubscription.forget(id)
            self.websiteDataStores.removeValue(forKey: id)
            do {
                try await WKWebsiteDataStore.remove(forIdentifier: id)
            } catch {
                WorkspacePushRelay.shared.restoreWorkspace(id)
                call.reject("Couldn’t clear this workspace’s local data. Try again.")
                return
            }
            WorkspaceRailLogos.remove(for: id)
            let defaults = UserDefaults.standard
            if defaults.string(forKey: Self.preferredWorkspaceKey).flatMap(UUID.init(uuidString:)) == id {
                defaults.removeObject(forKey: Self.preferredWorkspaceKey)
            }
            call.resolve()
        }
    }

    @MainActor private func disablePush(for id: UUID, origin: WorkspaceOrigin) async throws {
        let probe = WorkspaceSignInProbe(origin: origin, store: dataStore(for: id))
        try await probe.disablePush(timeout: 5)
    }

    @MainActor private func dataStore(for id: UUID) -> WKWebsiteDataStore {
        if let store = websiteDataStores[id] { return store }
        let store = WKWebsiteDataStore(forIdentifier: id)
        websiteDataStores[id] = store
        return store
    }
}
